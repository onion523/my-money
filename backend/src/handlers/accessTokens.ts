import { Hono } from 'hono';
import type { Env } from '../types';
import { authMiddleware, generateId } from '../middleware/jwt';

export const PAT_PREFIX = 'mymoney_pat_';
export const PAT_MIN_DAYS = 1;
export const PAT_MAX_DAYS = 90;
export const PAT_IDLE_TTL_SECONDS = 90 * 24 * 60 * 60;
export const PAT_MAX_ACTIVE_PER_USER = 10;

export const MCP_SCOPES = ['read', 'transactions:write', 'transactions:delete'] as const;
export type McpScope = (typeof MCP_SCOPES)[number];

const BASE62_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

// CRC32 lookup table (IEEE 802.3)
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
}

function bytesToBase62(bytes: Uint8Array): string {
  // Convert arbitrary bytes to base62 via BigInt
  let value = 0n;
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8n) | BigInt(bytes[i]);
  }
  if (value === 0n) return '0'.repeat(43);
  let out = '';
  while (value > 0n) {
    out = BASE62_ALPHABET[Number(value % 62n)] + out;
    value /= 62n;
  }
  return out.padStart(43, '0');
}

export function generatePatToken(): { token: string; last4: string } {
  const randomBytes = new Uint8Array(32);
  crypto.getRandomValues(randomBytes);
  const body = bytesToBase62(randomBytes);
  const checksum = crc32Hex(body);
  const token = `${PAT_PREFIX}${body}${checksum}`;
  return { token, last4: token.slice(-4) };
}

export function verifyPatSyntax(token: string): boolean {
  if (!token.startsWith(PAT_PREFIX)) return false;
  const rest = token.slice(PAT_PREFIX.length);
  if (rest.length < 16) return false;
  const body = rest.slice(0, -8);
  const checksum = rest.slice(-8);
  if (!/^[0-9A-Za-z]+$/.test(body) || !/^[0-9a-f]{8}$/.test(checksum)) {
    return false;
  }
  return crc32Hex(body) === checksum;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function parseAndValidateMcpScopes(raw: unknown, requireRead = true): McpScope[] | null {
  let list: string[];
  if (Array.isArray(raw)) {
    list = raw.map((s) => String(s).trim()).filter(Boolean);
  } else if (typeof raw === 'string') {
    list = raw.split(/\s+/).map((s) => s.trim()).filter(Boolean);
  } else {
    return null;
  }
  if (list.length === 0) return null;
  const unique = Array.from(new Set(list));
  for (const s of unique) {
    if (!(MCP_SCOPES as readonly string[]).includes(s)) {
      return null;
    }
  }
  if (requireRead && !unique.includes('read')) {
    return null;
  }
  return unique as McpScope[];
}

const initializedDbs = new WeakSet<object>();

export async function ensureAccessTokenSchema(db: D1Database): Promise<void> {
  if (initializedDbs.has(db as unknown as object)) return;
  const stmts = [
    `CREATE TABLE IF NOT EXISTS access_tokens (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      last4 TEXT NOT NULL,
      scopes TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      last_used_at INTEGER,
      revoked_at INTEGER,
      created_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_access_tokens_user ON access_tokens(user_id, created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS mcp_audit_logs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      actor_credential TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      target_id TEXT,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_mcp_audit_user ON mcp_audit_logs(user_id, created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS mcp_rate_limits (
      credential_key TEXT PRIMARY KEY,
      window_start INTEGER NOT NULL,
      count INTEGER NOT NULL DEFAULT 0
    )`,
  ];
  for (const sql of stmts) {
    await db.prepare(sql).run();
  }
  initializedDbs.add(db as unknown as object);
}

export async function verifyPatToken(
  db: D1Database,
  rawToken: string,
  opts: { touchLastUsed?: boolean } = {}
): Promise<
  | { ok: true; id: string; userId: string; email: string; name: string; scopes: McpScope[] }
  | { ok: false; error: string }
> {
  if (!verifyPatSyntax(rawToken)) {
    return { ok: false, error: '無效的個人存取權杖格式' };
  }
  await ensureAccessTokenSchema(db);
  const hash = await sha256Hex(rawToken);
  const now = Math.floor(Date.now() / 1000);

  const row = await db
    .prepare(
      `SELECT t.id, t.user_id, t.scopes, t.expires_at, t.last_used_at, t.revoked_at, t.created_at,
              u.email, u.name
       FROM access_tokens t
       JOIN users u ON u.id = t.user_id
       WHERE t.token_hash = ?`
    )
    .bind(hash)
    .first<{
      id: string;
      user_id: string;
      scopes: string;
      expires_at: number;
      last_used_at: number | null;
      revoked_at: number | null;
      created_at: number;
      email: string;
      name: string;
    }>();

  if (!row || row.revoked_at !== null || row.expires_at < now) {
    return { ok: false, error: '個人存取權杖無效或已過期' };
  }
  const lastActivity = row.last_used_at ?? row.created_at;
  if (now - lastActivity > PAT_IDLE_TTL_SECONDS) {
    return { ok: false, error: '個人存取權杖因閒置超過 90 天已失效' };
  }

  let parsedScopes: McpScope[] | null = null;
  try {
    parsedScopes = parseAndValidateMcpScopes(JSON.parse(row.scopes), false);
  } catch {
    parsedScopes = null;
  }
  if (!parsedScopes || parsedScopes.length === 0) {
    return { ok: false, error: '權杖存取範圍無效' };
  }

  if (opts.touchLastUsed !== false) {
    // 減少高頻重複寫入：僅在距離上次更新超過 60 秒時更新 last_used_at
    if (row.last_used_at === null || now - row.last_used_at >= 60) {
      await db
        .prepare('UPDATE access_tokens SET last_used_at = ? WHERE id = ?')
        .bind(now, row.id)
        .run();
    }
  }

  return {
    ok: true,
    id: row.id,
    userId: row.user_id,
    email: row.email,
    name: row.name,
    scopes: parsedScopes,
  };
}

export async function revokeAllUserAccessTokens(
  db: D1Database,
  userId: string,
  now: number
): Promise<number> {
  await ensureAccessTokenSchema(db);
  const res = await db
    .prepare('UPDATE access_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
    .bind(now, userId)
    .run();
  return res.meta.changes ?? 0;
}

const accessTokens = new Hono<{
  Bindings: Env;
  Variables: { userId: string; userEmail: string; userName: string; sessionId?: string };
}>();
accessTokens.use('*', authMiddleware);

// GET /auth/tokens — 列出本人有效之個人存取權杖（不含明文與雜湊）
accessTokens.get('/', async (c) => {
  await ensureAccessTokenSchema(c.env.DB);
  const userId = c.get('userId');
  const now = Math.floor(Date.now() / 1000);

  const { results } = await c.env.DB.prepare(
    `SELECT id, name, last4, scopes, expires_at, last_used_at, created_at
     FROM access_tokens
     WHERE user_id = ? AND revoked_at IS NULL
     ORDER BY created_at DESC`
  )
    .bind(userId)
    .all<{
      id: string;
      name: string;
      last4: string;
      scopes: string;
      expires_at: number;
      last_used_at: number | null;
      created_at: number;
    }>();

  return c.json({
    success: true,
    data: results.map((r) => {
      let scopes: string[] = [];
      try {
        scopes = JSON.parse(r.scopes);
      } catch {
        scopes = [];
      }
      const lastActivity = r.last_used_at ?? r.created_at;
      const expired = r.expires_at < now || now - lastActivity > PAT_IDLE_TTL_SECONDS;
      return {
        id: r.id,
        name: r.name,
        last4: r.last4,
        scopes,
        expires_at: r.expires_at,
        last_used_at: r.last_used_at,
        created_at: r.created_at,
        expired,
      };
    }),
  });
});

// POST /auth/tokens — 建立個人存取權杖（明文僅顯示一次）
accessTokens.post('/', async (c) => {
  await ensureAccessTokenSchema(c.env.DB);
  const userId = c.get('userId');
  const body = (await c.req.json().catch(() => ({}))) as {
    name?: string;
    scopes?: unknown;
    expires_in_days?: number;
  };

  const name = (body.name || '').trim();
  if (!name || name.length > 64) {
    return c.json({ success: false, error: '請填寫權杖名稱（1–64 字元）' }, 400);
  }

  const scopes = parseAndValidateMcpScopes(body.scopes ?? ['read'], true);
  if (!scopes) {
    return c.json({ success: false, error: '無效的存取範圍（須至少包含 read）' }, 400);
  }

  const days = Number(body.expires_in_days ?? 30);
  if (!Number.isInteger(days) || days < PAT_MIN_DAYS || days > PAT_MAX_DAYS) {
    return c.json({ success: false, error: `效期必須介於 ${PAT_MIN_DAYS} 至 ${PAT_MAX_DAYS} 天` }, 400);
  }

  const now = Math.floor(Date.now() / 1000);
  const idleCutoff = now - PAT_IDLE_TTL_SECONDS;

  const activeCountRow = await c.env.DB.prepare(
    `SELECT COUNT(*) as cnt
     FROM access_tokens
     WHERE user_id = ? AND revoked_at IS NULL AND expires_at >= ?
       AND COALESCE(last_used_at, created_at) >= ?`
  )
    .bind(userId, now, idleCutoff)
    .first<{ cnt: number }>();

  if ((activeCountRow?.cnt ?? 0) >= PAT_MAX_ACTIVE_PER_USER) {
    return c.json({ success: false, error: `每人同時有效權杖上限為 ${PAT_MAX_ACTIVE_PER_USER} 張，請先撤銷不再使用的權杖` }, 400);
  }

  const id = generateId();
  const { token, last4 } = generatePatToken();
  const tokenHash = await sha256Hex(token);
  const expiresAt = now + days * 24 * 60 * 60;

  await c.env.DB.prepare(
    `INSERT INTO access_tokens (id, user_id, name, token_hash, last4, scopes, expires_at, last_used_at, revoked_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`
  )
    .bind(id, userId, name, tokenHash, last4, JSON.stringify(scopes), expiresAt, now)
    .run();

  c.header('Cache-Control', 'no-store');
  return c.json(
    {
      success: true,
      data: {
        id,
        name,
        token,
        last4,
        scopes,
        expires_at: expiresAt,
        created_at: now,
      },
    },
    201
  );
});

// DELETE /auth/tokens/:id — 撤銷單張個人存取權杖
accessTokens.delete('/:id', async (c) => {
  await ensureAccessTokenSchema(c.env.DB);
  const userId = c.get('userId');
  const id = c.req.param('id');
  const now = Math.floor(Date.now() / 1000);

  const res = await c.env.DB.prepare(
    'UPDATE access_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL'
  )
    .bind(now, id, userId)
    .run();

  if (!res.meta.changes) {
    return c.json({ success: false, error: '找不到此個人存取權杖' }, 404);
  }
  return c.json({ success: true, data: { id } });
});

export default accessTokens;
