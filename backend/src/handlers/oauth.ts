import { Hono, type Context } from 'hono';
import type { Env } from '../types';
import {
  base64urlDecode,
  base64urlEncode,
  constantTimeEqual,
  createJWT,
  generateId,
  generateSalt,
  hashPasswordPBKDF2,
  signHmac,
  verifyPassword,
} from '../middleware/jwt';
import { renderOAuthErrorPage, renderOAuthLoginPage, type OAuthLoginMode, loginDisplayParams, parseLoginDisplay, type LoginDisplay } from './oauthLoginPage';
import { claimDpopJti, ensureDpopSchema, verifyDpopProof } from '../middleware/dpop';
import { verifyPasskeyAssertion } from './passkey';
import { requestPasswordResetOtp, verifyAndResetPassword } from './passwordReset';
import { MCP_SCOPES, parseAndValidateMcpScopes } from './accessTokens';

export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60; // 15 分鐘
export const SESSION_IDLE_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 天
export const AUTH_CODE_TTL_SECONDS = 60; // 1 分鐘
export const REFRESH_GRACE_SECONDS = 30; // 30 秒輪替冪等緩衝
export const RATE_LIMIT_WINDOW_SECONDS = 15 * 60; // 15 分鐘
export const EMAIL_MAX_FAILURES = 5;
export const IP_MAX_FAILURES = 20;
const TX_TTL_SECONDS = 15 * 60; // 15 分鐘
const TX_COOKIE_TTL_SECONDS = 10 * 60; // 10 分鐘

const initializedDbs = new WeakSet<object>();

export async function ensureOAuthSchema(db: D1Database): Promise<void> {
  if (initializedDbs.has(db as unknown as object)) return;
  const stmts = [
    `CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      client_id TEXT NOT NULL,
      device_name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER,
      dpop_jkt TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS oauth_codes (
      code_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      client_id TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      scope TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER
    )`,
    `CREATE TABLE IF NOT EXISTS refresh_tokens (
      token_hash TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      rotated_at INTEGER,
      replaced_by TEXT,
      grace_token_encrypted TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS login_attempts (
      attempt_key TEXT PRIMARY KEY,
      failures INTEGER NOT NULL DEFAULT 0,
      window_start INTEGER NOT NULL,
      locked_until INTEGER
    )`,
    `CREATE TABLE IF NOT EXISTS oauth_tx (
      tx_hash TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      state TEXT NOT NULL,
      scope TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER
    )`,
    `CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_refresh_session ON refresh_tokens(session_id)`,
    `CREATE TABLE IF NOT EXISTS password_reset_otps (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      code_hash TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      used_at INTEGER,
      created_at INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_reset_otp_user ON password_reset_otps(user_id, created_at)`,
  ];
  for (const sql of stmts) {
    await db.prepare(sql).run();
  }
  const alterStmts = [
    'ALTER TABLE users ADD COLUMN legacy_token_valid_after INTEGER',
    "ALTER TABLE sessions ADD COLUMN scope TEXT NOT NULL DEFAULT 'full'",
    'ALTER TABLE sessions ADD COLUMN resource TEXT',
    'ALTER TABLE sessions ADD COLUMN client_name TEXT',
    'ALTER TABLE oauth_codes ADD COLUMN resource TEXT',
    'ALTER TABLE oauth_codes ADD COLUMN client_name TEXT',
    'ALTER TABLE oauth_tx ADD COLUMN resource TEXT',
    'ALTER TABLE oauth_tx ADD COLUMN client_name TEXT',
  ];
  for (const sql of alterStmts) {
    try {
      await db.prepare(sql).run();
    } catch {
      // 欄位已存在時忽略
    }
  }
  initializedDbs.add(db as unknown as object);
}

export function isFirstPartyClientId(clientId: string): boolean {
  return clientId === 'web' || clientId === 'ios';
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h === '::1' || h === '[::1]' || h.endsWith('.local') || h.endsWith('.internal')) {
    return true;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
    const parts = h.split('.').map(Number);
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  }
  return false;
}

export function isCimdClientId(clientId: string): boolean {
  if (!clientId.startsWith('https://')) return false;
  try {
    const u = new URL(clientId);
    if (u.protocol !== 'https:' || !u.hostname || !u.pathname || u.pathname === '/') return false;
    if (u.username || u.password || u.hash) return false;
    if (isPrivateOrLocalHostname(u.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

type CimdFetcher = (url: string) => Promise<Response>;
let customCimdFetcher: CimdFetcher | null = null;
export function setCimdFetcherForTest(fn: CimdFetcher | null): void {
  customCimdFetcher = fn;
}

export interface ResolvedClientInfo {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  isFirstParty: boolean;
}

export async function resolveClientInfo(
  clientId: string,
  env: Env
): Promise<ResolvedClientInfo | null> {
  const firstPartyUris = getAllowedRedirectUris(clientId, env);
  if (firstPartyUris) {
    return {
      clientId,
      clientName: getClientDisplayName(clientId),
      redirectUris: firstPartyUris,
      isFirstParty: true,
    };
  }
  if (!isCimdClientId(clientId)) {
    return null;
  }
  try {
    const fetcher = customCimdFetcher ?? ((url: string) => fetch(url, { headers: { Accept: 'application/json' } }));
    const res = await fetcher(clientId);
    if (!res.ok) return null;
    const doc = (await res.json()) as {
      client_id?: unknown;
      client_name?: unknown;
      redirect_uris?: unknown;
    };
    if (doc.client_id !== clientId) return null;
    if (!Array.isArray(doc.redirect_uris) || doc.redirect_uris.length === 0) return null;
    const uris = doc.redirect_uris.filter((u): u is string => typeof u === 'string' && u.length > 0);
    if (uris.length === 0) return null;
    const clientName =
      typeof doc.client_name === 'string' && doc.client_name.trim()
        ? doc.client_name.trim().slice(0, 80)
        : new URL(clientId).hostname;
    return {
      clientId,
      clientName,
      redirectUris: uris,
      isFirstParty: false,
    };
  } catch {
    return null;
  }
}

export function getCanonicalMcpResource(reqUrl: string): string {
  return `${new URL(reqUrl).origin}/mcp`;
}

export function getAllowedRedirectUris(clientId: string, env: Env): string[] | null {
  if (clientId === 'ios') {
    return ['com.raychiu.mymoney:/oauth/callback'];
  }
  if (clientId === 'web') {
    const uris = new Set<string>();
    if (env.OAUTH_WEB_REDIRECT_URIS) {
      for (const raw of env.OAUTH_WEB_REDIRECT_URIS.split(',')) {
        const trimmed = raw.trim();
        if (trimmed) uris.add(trimmed);
      }
    }
    if (env.WEB_URL) {
      uris.add(`${env.WEB_URL.replace(/\/+$/, '')}/oauth/callback`);
    }
    if (env.ENVIRONMENT !== 'production') {
      uris.add('http://localhost:5173/oauth/callback');
      uris.add('http://127.0.0.1:5173/oauth/callback');
    }
    return Array.from(uris);
  }
  return null;
}

export function getClientDisplayName(clientId: string): string {
  if (clientId === 'web') return 'My Money Web';
  if (clientId === 'ios') return 'My Money iOS';
  return clientId;
}

export function parseDeviceName(ua?: string | null): string {
  if (!ua) return '未知裝置';
  if (ua.includes('MyMoney-iOS') || ua.includes('CFNetwork') || ua.includes('Darwin')) {
    if (ua.includes('iPad')) return 'iPad · My Money App';
    return 'iPhone · My Money App';
  }
  let browser = '瀏覽器';
  if (ua.includes('Edg/')) browser = 'Edge';
  else if (ua.includes('Chrome/') && !ua.includes('Edg/')) browser = 'Chrome';
  else if (ua.includes('Firefox/')) browser = 'Firefox';
  else if (ua.includes('Safari/') && !ua.includes('Chrome/')) browser = 'Safari';

  let os = '';
  if (ua.includes('iPhone')) os = 'iPhone';
  else if (ua.includes('iPad')) os = 'iPad';
  else if (ua.includes('Android')) os = 'Android';
  else if (ua.includes('Windows')) os = 'Windows';
  else if (ua.includes('Macintosh') || ua.includes('Mac OS X')) os = 'macOS';
  else if (ua.includes('Linux')) os = 'Linux';

  return os ? `${browser} · ${os}` : browser;
}

export function randomToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64urlEncode(bytes);
}

export async function sha256Base64url(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return base64urlEncode(new Uint8Array(digest));
}

function getSecret(env: Env): string {
  return env.JWT_SECRET || 'dev-secret-key';
}

export function getClientIp(c: Context): string | null {
  return c.req.header('CF-Connecting-IP') || null;
}

export async function rehashPasswordIfNeeded(db: D1Database, userId: string, password: string): Promise<void> {
  const newSalt = generateSalt();
  const newHash = await hashPasswordPBKDF2(password, newSalt);
  await db.prepare('UPDATE users SET password_hash = ?, salt = ? WHERE id = ?')
    .bind(newHash, newSalt, userId)
    .run();
}

export async function isRateLimited(db: D1Database, keys: string[], now: number): Promise<boolean> {
  for (const key of keys) {
    const row = await db
      .prepare('SELECT locked_until FROM login_attempts WHERE attempt_key = ?')
      .bind(key)
      .first<{ locked_until: number | null }>();
    if (row?.locked_until && row.locked_until > now) {
      return true;
    }
  }
  return false;
}

async function recordSingleFailure(db: D1Database, key: string, maxFailures: number, now: number): Promise<void> {
  const existing = await db
    .prepare('SELECT failures, window_start FROM login_attempts WHERE attempt_key = ?')
    .bind(key)
    .first<{ failures: number; window_start: number }>();

  if (!existing || existing.window_start + RATE_LIMIT_WINDOW_SECONDS <= now) {
    const lockedUntil = 1 >= maxFailures ? now + RATE_LIMIT_WINDOW_SECONDS : null;
    await db
      .prepare(
        `INSERT INTO login_attempts (attempt_key, failures, window_start, locked_until)
         VALUES (?, 1, ?, ?)
         ON CONFLICT(attempt_key) DO UPDATE SET failures = 1, window_start = excluded.window_start, locked_until = excluded.locked_until`
      )
      .bind(key, now, lockedUntil)
      .run();
    return;
  }

  const nextFailures = existing.failures + 1;
  const lockedUntil = nextFailures >= maxFailures ? now + RATE_LIMIT_WINDOW_SECONDS : null;
  await db
    .prepare('UPDATE login_attempts SET failures = ?, locked_until = ? WHERE attempt_key = ?')
    .bind(nextFailures, lockedUntil, key)
    .run();
}

export async function recordAuthFailure(db: D1Database, emailKey: string, ip: string | null, now: number): Promise<void> {
  await recordSingleFailure(db, emailKey, EMAIL_MAX_FAILURES, now);
  if (ip) {
    await recordSingleFailure(db, `ip:${ip}`, IP_MAX_FAILURES, now);
  }
}

export async function clearAuthFailures(db: D1Database, emailKey: string): Promise<void> {
  await db.prepare('DELETE FROM login_attempts WHERE attempt_key = ?').bind(emailKey).run();
}

async function deriveAesKey(secret: string): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`grace:${secret}`));
  return crypto.subtle.importKey('raw', keyMaterial, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

function base64urlToBytes(str: string): Uint8Array {
  let b64 = str.replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function encryptGraceToken(token: string, secret: string): Promise<string> {
  const key = await deriveAesKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(token)
  );
  return `${base64urlEncode(iv)}.${base64urlEncode(new Uint8Array(ct))}`;
}

async function decryptGraceToken(encrypted: string, secret: string): Promise<string | null> {
  try {
    const [ivStr, ctStr] = encrypted.split('.');
    if (!ivStr || !ctStr) return null;
    const key = await deriveAesKey(secret);
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: base64urlToBytes(ivStr) },
      key,
      base64urlToBytes(ctStr)
    );
    return new TextDecoder().decode(pt);
  } catch {
    return null;
  }
}

interface TxCookiePayload {
  csrf: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  state: string;
  scope: string;
  exp: number;
}

async function encodeTxCookie(payload: TxCookiePayload, secret: string): Promise<string> {
  const encoded = base64urlEncode(JSON.stringify(payload));
  const sig = await signHmac(encoded, secret);
  return `${encoded}.${sig}`;
}

async function decodeTxCookie(raw: string | undefined, secret: string): Promise<TxCookiePayload | null> {
  if (!raw) return null;
  const parts = raw.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expected = await signHmac(encoded, secret);
  if (!constantTimeEqual(sig, expected)) return null;
  try {
    const parsed = JSON.parse(base64urlDecode(encoded)) as TxCookiePayload;
    if (!parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function readCookie(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) return part.slice(idx + 1).trim();
  }
  return undefined;
}

function buildCookieString(name: string, value: string, maxAge: number, reqUrl: string): string {
  const isHttps = reqUrl.startsWith('https://');
  return [
    `${name}=${value}`,
    'Path=/oauth/authorize',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
    ...(isHttps ? ['Secure'] : []),
  ].join('; ');
}

function applySecurityHeaders(c: Context, scriptNonce?: string) {
  const scriptDirective = scriptNonce ? ` script-src 'nonce-${scriptNonce}';` : '';
  // 不設 form-action 'self'：Chromium 會以 form-action 檢查 POST 後的 302 重導目標，導致跨來源 OAuth callback 被阻擋
  c.header(
    'Content-Security-Policy',
    `default-src 'none'; style-src 'unsafe-inline';${scriptDirective} frame-ancestors 'none'; base-uri 'none'`
  );
  c.header('X-Frame-Options', 'DENY');
  c.header('Cache-Control', 'no-store');
}

function redirectWithError(c: Context, redirectUri: string, error: string, description: string, state?: string) {
  const url = new URL(redirectUri);
  url.searchParams.set('error', error);
  url.searchParams.set('error_description', description);
  if (state) url.searchParams.set('state', state);
  return c.redirect(url.toString(), 302);
}

function buildSwitchUrlBase(tx: Omit<TxCookiePayload, 'csrf' | 'exp'>, display?: LoginDisplay): string {
  const p = new URLSearchParams({
    response_type: 'code',
    client_id: tx.client_id,
    redirect_uri: tx.redirect_uri,
    code_challenge: tx.code_challenge,
    code_challenge_method: 'S256',
    scope: tx.scope,
  });
  if (tx.state) p.set('state', tx.state);
  if (display) for (const [k, v] of Object.entries(loginDisplayParams(display))) p.set(k, v);
  return `/oauth/authorize?${p.toString()}`;
}

function oauthError(c: Context, error: string, errorDescription: string, status: 400 | 401 = 400) {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
  return c.json({ error, error_description: errorDescription }, status);
}

const oauth = new Hono<{ Bindings: Env }>();

// GET /oauth/authorize
oauth.get('/authorize', async (c) => {
  await ensureOAuthSchema(c.env.DB);
  applySecurityHeaders(c);

  const clientId = c.req.query('client_id') || '';
  const redirectUri = c.req.query('redirect_uri') || '';
  const responseType = c.req.query('response_type') || '';
  const codeChallenge = c.req.query('code_challenge') || '';
  const codeChallengeMethod = c.req.query('code_challenge_method') || '';
  const state = c.req.query('state') || '';
  const rawScope = c.req.query('scope') || '';
  const rawResource = c.req.query('resource') || '';

  const clientInfo = await resolveClientInfo(clientId, c.env);
  if (!clientInfo || !redirectUri || !clientInfo.redirectUris.includes(redirectUri)) {
    return c.html(
      renderOAuthErrorPage('無效的授權請求', 'client_id 或 redirect_uri 未經允許，無法進行重導。'),
      400
    );
  }

  if (responseType !== 'code') {
    return redirectWithError(c, redirectUri, 'unsupported_response_type', '僅支援 response_type=code', state);
  }
  if (!codeChallenge || codeChallengeMethod !== 'S256') {
    return redirectWithError(c, redirectUri, 'invalid_request', '必須提供 PKCE code_challenge 與 S256', state);
  }

  let normalizedScope = 'full';
  let boundResource: string | null = null;
  let requestedMcpScopes: string[] | undefined;

  if (clientInfo.isFirstParty) {
    normalizedScope = rawScope || 'full';
    if (normalizedScope !== 'full') {
      return redirectWithError(c, redirectUri, 'invalid_scope', '不支援的 scope', state);
    }
  } else {
    const canonicalResource = getCanonicalMcpResource(c.req.url);
    if (rawResource && rawResource !== canonicalResource) {
      return redirectWithError(c, redirectUri, 'invalid_target', '不支援的 resource 目標，僅允許公開 /mcp 端點', state);
    }
    boundResource = canonicalResource;
    const parsedScopes = parseAndValidateMcpScopes(rawScope || 'read', false);
    if (!parsedScopes) {
      return redirectWithError(c, redirectUri, 'invalid_scope', '不支援的 scope（僅允許 read、transactions:write、transactions:delete）', state);
    }
    // 確保至少包含 read
    const withRead = parsedScopes.includes('read') ? parsedScopes : ['read', ...parsedScopes];
    requestedMcpScopes = withRead;
    normalizedScope = withRead.join(' ');
  }

  const now = Math.floor(Date.now() / 1000);
  const txToken = randomToken(24);
  const txHash = await sha256Base64url(txToken);
  await c.env.DB.prepare(
    `INSERT INTO oauth_tx (tx_hash, client_id, redirect_uri, code_challenge, state, scope, expires_at, resource, client_name)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(txHash, clientId, redirectUri, codeChallenge, state, normalizedScope, now + TX_TTL_SECONDS, boundResource, clientInfo.clientName)
    .run();

  const scriptNonce = randomToken(16);
  applySecurityHeaders(c, scriptNonce);
  const rawMode = c.req.query('mode');
  const mode: OAuthLoginMode =
    !clientInfo.isFirstParty
      ? (rawMode === 'forgot' || rawMode === 'reset' ? rawMode : 'login')
      : (rawMode === 'register' || rawMode === 'forgot' || rawMode === 'reset' ? rawMode : 'login');
  const display = parseLoginDisplay(c.req.query('biometry'), c.req.query('font_scale'));
  const html = renderOAuthLoginPage({
    csrfToken: txToken,
    mode,
    clientLabel: clientInfo.clientName,
    switchUrlBase: buildSwitchUrlBase(
      {
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: codeChallenge,
        state,
        scope: normalizedScope,
      },
      display
    ),
    scriptNonce,
    display,
    ...(requestedMcpScopes ? { consent: { clientName: clientInfo.clientName, requestedScopes: requestedMcpScopes } } : {}),
  });
  return c.html(html, 200);
});

// POST /oauth/authorize
oauth.post('/authorize', async (c) => {
  await ensureOAuthSchema(c.env.DB);
  applySecurityHeaders(c);

  const now = Math.floor(Date.now() / 1000);
  const backUrl = c.env.WEB_URL ? `${c.env.WEB_URL.replace(/\/+$/, '')}/login` : undefined;
  const body = new URLSearchParams(await c.req.text());
  const txToken = body.get('csrf_token') || '';
  if (!txToken) {
    return c.html(renderOAuthErrorPage('登入階段已逾時', '請回到應用程式重新發起登入。', backUrl), 403);
  }

  const txHash = await sha256Base64url(txToken);
  const tx = await c.env.DB.prepare(
    `SELECT client_id, redirect_uri, code_challenge, state, scope, expires_at, used_at, resource, client_name
     FROM oauth_tx WHERE tx_hash = ?`
  )
    .bind(txHash)
    .first<{
      client_id: string;
      redirect_uri: string;
      code_challenge: string;
      state: string;
      scope: string;
      expires_at: number;
      used_at: number | null;
      resource: string | null;
      client_name: string | null;
    }>();

  if (!tx || tx.used_at !== null || tx.expires_at < now) {
    const isThirdPartyExpired = tx ? !isFirstPartyClientId(tx.client_id) : false;
    return c.html(
      renderOAuthErrorPage(
        '授權請求已失效',
        '請回到應用程式重新連結。',
        isThirdPartyExpired ? undefined : backUrl,
        'OAUTH_REQUEST_GONE'
      ),
      410
    );
  }

  const isThirdParty = !isFirstPartyClientId(tx.client_id);
  const txClientLabel = tx.client_name || getClientDisplayName(tx.client_id);
  const txRequestedScopes = isThirdParty ? tx.scope.split(/\s+/).filter(Boolean) : undefined;

  const rawMode = body.get('mode');
  const mode: OAuthLoginMode =
    isThirdParty
      ? (rawMode === 'forgot' || rawMode === 'reset' ? rawMode : 'login')
      : (rawMode === 'register' || rawMode === 'forgot' || rawMode === 'reset' ? rawMode : 'login');
  const email = (body.get('email') || '').trim().toLowerCase();
  const password = body.get('password') || '';
  const name = (body.get('name') || '').trim();
  const codeInput = (body.get('code') || '').trim();
  const display = parseLoginDisplay(body.get('biometry'), body.get('font_scale'));
  const switchUrlBase = buildSwitchUrlBase(tx, display);

  const renderModeView = (
    targetMode: OAuthLoginMode,
    viewOpts: { error?: string; notice?: string; status: 200 | 400 | 401 | 409 | 429 }
  ) => {
    const scriptNonce = randomToken(16);
    applySecurityHeaders(c, scriptNonce);
    return c.html(
      renderOAuthLoginPage({
        csrfToken: txToken,
        mode: targetMode,
        email,
        name,
        error: viewOpts.error,
        notice: viewOpts.notice,
        clientLabel: txClientLabel,
        switchUrlBase,
        scriptNonce,
        display,
        ...(txRequestedScopes ? { consent: { clientName: txClientLabel, requestedScopes: txRequestedScopes } } : {}),
      }),
      viewOpts.status
    );
  };

  const renderFormError = (errorMsg: string, status: 400 | 401 | 409 | 429) =>
    renderModeView(mode, { error: errorMsg, status });

  if (mode === 'forgot') {
    if (!email) {
      return renderFormError('請填寫 Email', 400);
    }
    const result = await requestPasswordResetOtp(c.env.DB, c.env, email, getClientIp(c), now);
    if (result.status === 'rate_limited') {
      return renderFormError('請求過於頻繁，請稍後再試', 429);
    }
    return renderModeView('reset', {
      notice: '若該 Email 已註冊且有綁定 LINE 或 Telegram 機器人，驗證碼已發送至您的機器人（10 分鐘內有效）',
      status: 200,
    });
  }

  if (mode === 'reset') {
    if (!email || !codeInput || !password) {
      return renderFormError('請填寫 Email、驗證碼與新密碼', 400);
    }
    const result = await verifyAndResetPassword(c.env.DB, email, codeInput, password, now);
    if (!result.ok) {
      return renderFormError(result.error, result.status);
    }
    return renderModeView('login', {
      notice: '密碼已重設，請使用新密碼登入',
      status: 200,
    });
  }

  let authenticatedUserId: string;

  if (mode === 'register') {
    if (!email || !password || !name) {
      return renderFormError('請填寫所有欄位', 400);
    }
    if (password.length < 6) {
      return renderFormError('密碼至少 6 個字元', 400);
    }
    const existing = await c.env.DB.prepare('SELECT id FROM users WHERE email = ?')
      .bind(email)
      .first<{ id: string }>();
    if (existing) {
      return renderFormError('此 Email 已被使用', 409);
    }
    const id = generateId();
    const salt = generateSalt();
    const hash = await hashPasswordPBKDF2(password, salt);
    await c.env.DB.prepare(
      'INSERT INTO users (id, email, name, password_hash, salt) VALUES (?, ?, ?, ?, ?)'
    )
      .bind(id, email, name, hash, salt)
      .run();
    authenticatedUserId = id;
  } else {
    if (!email || !password) {
      return renderFormError('請填寫 Email 和密碼', 400);
    }

    const ip = getClientIp(c);
    const emailKey = `email:${email}`;
    const limitKeys = ip ? [emailKey, `ip:${ip}`] : [emailKey];
    if (await isRateLimited(c.env.DB, limitKeys, now)) {
      return renderFormError('嘗試次數過多，請於 15 分鐘後再試', 429);
    }

    const user = await c.env.DB.prepare(
      'SELECT id, email, name, password_hash, salt FROM users WHERE email = ?'
    )
      .bind(email)
      .first<{ id: string; email: string; name: string; password_hash: string; salt: string }>();

    if (!user) {
      await recordAuthFailure(c.env.DB, emailKey, ip, now);
      return renderFormError('Email 或密碼錯誤', 401);
    }

    const { valid, needsRehash } = await verifyPassword(password, user.password_hash, user.salt);
    if (!valid) {
      await recordAuthFailure(c.env.DB, emailKey, ip, now);
      return renderFormError('Email 或密碼錯誤', 401);
    }

    await clearAuthFailures(c.env.DB, emailKey);

    if (needsRehash) {
      await rehashPasswordIfNeeded(c.env.DB, user.id, password);
    }
    authenticatedUserId = user.id;
  }

  const claimTx = await c.env.DB.prepare(
    'UPDATE oauth_tx SET used_at = ? WHERE tx_hash = ? AND used_at IS NULL'
  )
    .bind(now, txHash)
    .run();
  if (!claimTx.meta.changes) {
    return c.html(
      renderOAuthErrorPage('授權請求已失效', '請回到應用程式重新連結。', isThirdParty ? undefined : backUrl, 'OAUTH_REQUEST_GONE'),
      410
    );
  }

  let finalScope = tx.scope;
  if (isThirdParty) {
    const submittedScopes = body.getAll('granted_scope').map((s) => s.trim()).filter(Boolean);
    const allowedSet = new Set(txRequestedScopes ?? ['read']);
    const granted = submittedScopes.filter((s) => allowedSet.has(s));
    if (!granted.includes('read')) granted.unshift('read');
    finalScope = Array.from(new Set(granted)).join(' ');
  }

  const code = randomToken(32);
  const codeHash = await sha256Base64url(code);
  await c.env.DB.prepare(
    `INSERT INTO oauth_codes (code_hash, user_id, client_id, redirect_uri, code_challenge, scope, expires_at, resource, client_name)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(codeHash, authenticatedUserId, tx.client_id, tx.redirect_uri, tx.code_challenge, finalScope, now + AUTH_CODE_TTL_SECONDS, tx.resource, tx.client_name)
    .run();

  const redirectUrl = new URL(tx.redirect_uri);
  redirectUrl.searchParams.set('code', code);
  if (tx.state) redirectUrl.searchParams.set('state', tx.state);
  // RFC 9207：附上授權伺服器 issuer 防止 mix-up 攻擊
  redirectUrl.searchParams.set('iss', new URL(c.req.url).origin);
  // 按「用 Face ID 登入」送出的:App 據此在登入後綁定生物辨識(#354)。
  if (mode === 'login' && body.get('biometric') === '1') redirectUrl.searchParams.set('biometric', '1');
  return c.redirect(redirectUrl.toString(), 302);
});

// POST /oauth/passkey/authorize (前端以 Passkey assertion + PKCE 參數換取 OAuth 授權碼)
oauth.post('/passkey/authorize', async (c) => {
  await ensureOAuthSchema(c.env.DB);
  const body = (await c.req.json().catch(() => ({}))) as {
    response?: Parameters<typeof verifyPasskeyAssertion>[2];
    client_id?: string;
    redirect_uri?: string;
    code_challenge?: string;
    code_challenge_method?: string;
    state?: string;
    scope?: string;
  };

  const clientId = body.client_id || '';
  const redirectUri = body.redirect_uri || '';
  const codeChallenge = body.code_challenge || '';
  const codeChallengeMethod = body.code_challenge_method || '';
  const state = body.state || '';
  const scope = body.scope || 'full';

  const allowedUris = getAllowedRedirectUris(clientId, c.env);
  if (!allowedUris || !redirectUri || !allowedUris.includes(redirectUri)) {
    return c.json({ success: false, error: 'client_id 或 redirect_uri 未經允許' }, 400);
  }
  if (!codeChallenge || codeChallengeMethod !== 'S256') {
    return c.json({ success: false, error: '必須提供 PKCE code_challenge 與 S256' }, 400);
  }
  if (scope !== 'full') {
    return c.json({ success: false, error: '不支援的 scope' }, 400);
  }

  const verified = await verifyPasskeyAssertion(c.env.DB, c.env, body.response);
  if (!verified.ok) {
    return c.json({ success: false, error: verified.error }, 401);
  }

  const now = Math.floor(Date.now() / 1000);
  const code = randomToken(32);
  const codeHash = await sha256Base64url(code);
  await c.env.DB.prepare(
    `INSERT INTO oauth_codes (code_hash, user_id, client_id, redirect_uri, code_challenge, scope, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(codeHash, verified.user.id, clientId, redirectUri, codeChallenge, scope, now + AUTH_CODE_TTL_SECONDS)
    .run();

  c.header('Cache-Control', 'no-store');
  return c.json({ success: true, data: { code, state } });
});

// POST /oauth/token
oauth.post('/token', async (c) => {
  await ensureOAuthSchema(c.env.DB);
  await ensureDpopSchema(c.env.DB);
  const body = new URLSearchParams(await c.req.text());
  const grantType = body.get('grant_type') || '';

  const dpopError = (description: string) => {
    c.header('Date', new Date().toUTCString());
    return oauthError(c, 'invalid_dpop_proof', description);
  };

  const reqClientId = body.get('client_id') || '';
  const isFirstPartyTokenReq = isFirstPartyClientId(reqClientId);

  // DPoP proof：先於授權碼 / Refresh Token 消費前驗證，時鐘誤差時 client 可用同一授權碼重試
  // 第三方 MCP OAuth client（非 web/ios）不強制要求 DPoP（ADR-0050）
  let dpopJkt: string | null = null;
  const dpopHeader = c.req.header('DPoP');
  if (dpopHeader) {
    const verified = await verifyDpopProof({ proof: dpopHeader, method: 'POST', url: c.req.url });
    if (!verified.ok) return dpopError(verified.error);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!(await claimDpopJti(c.env.DB, verified.jti, nowSec))) {
      return dpopError('DPoP proof 已被使用');
    }
    dpopJkt = verified.jkt;
  } else if (c.env.DPOP_REQUIRED === 'true' && grantType === 'authorization_code' && isFirstPartyTokenReq) {
    return dpopError('必須提供 DPoP proof');
  }

  if (grantType === 'authorization_code') {
    const code = body.get('code') || '';
    const redirectUri = body.get('redirect_uri') || '';
    const clientId = body.get('client_id') || '';
    const codeVerifier = body.get('code_verifier') || '';
    const requestedResource = body.get('resource') || '';

    if (!code || !redirectUri || !clientId || !codeVerifier) {
      return oauthError(c, 'invalid_request', '缺少必要參數');
    }

    if (!isFirstPartyClientId(clientId) && !isCimdClientId(clientId)) {
      return oauthError(c, 'invalid_client', '無效的 client_id', 401);
    }

    const now = Math.floor(Date.now() / 1000);
    const codeHash = await sha256Base64url(code);

    const claimResult = await c.env.DB.prepare(
      'UPDATE oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL'
    )
      .bind(now, codeHash)
      .run();

    if (!claimResult.meta.changes) {
      return oauthError(c, 'invalid_grant', '授權碼無效或已被使用');
    }

    const codeRow = await c.env.DB.prepare(
      'SELECT user_id, client_id, redirect_uri, code_challenge, scope, expires_at, resource, client_name FROM oauth_codes WHERE code_hash = ?'
    )
      .bind(codeHash)
      .first<{
        user_id: string;
        client_id: string;
        redirect_uri: string;
        code_challenge: string;
        scope: string;
        expires_at: number;
        resource: string | null;
        client_name: string | null;
      }>();

    if (
      !codeRow ||
      codeRow.expires_at < now ||
      codeRow.client_id !== clientId ||
      codeRow.redirect_uri !== redirectUri
    ) {
      return oauthError(c, 'invalid_grant', '授權碼無效或已過期');
    }

    if (codeRow.resource && requestedResource && requestedResource !== codeRow.resource) {
      return oauthError(c, 'invalid_target', 'resource 與授權請求不符');
    }

    const computedChallenge = await sha256Base64url(codeVerifier);
    if (!constantTimeEqual(computedChallenge, codeRow.code_challenge)) {
      return oauthError(c, 'invalid_grant', 'PKCE 驗證失敗');
    }

    const user = await c.env.DB.prepare('SELECT id, email, name FROM users WHERE id = ?')
      .bind(codeRow.user_id)
      .first<{ id: string; email: string; name: string }>();
    if (!user) {
      return oauthError(c, 'invalid_grant', '使用者不存在');
    }

    const sessionId = generateId();
    const deviceName = codeRow.client_name && !isFirstPartyClientId(clientId)
      ? codeRow.client_name
      : parseDeviceName(c.req.header('User-Agent'));
    const refreshToken = randomToken(32);
    const refreshHash = await sha256Base64url(refreshToken);

    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO sessions (id, user_id, client_id, device_name, created_at, last_used_at, expires_at, dpop_jkt, scope, resource, client_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(sessionId, user.id, clientId, deviceName, now, now, now + SESSION_IDLE_TTL_SECONDS, dpopJkt, codeRow.scope, codeRow.resource, codeRow.client_name),
      c.env.DB.prepare(
        `INSERT INTO refresh_tokens (token_hash, session_id, created_at)
         VALUES (?, ?, ?)`
      ).bind(refreshHash, sessionId, now),
    ]);

    const accessToken = await createJWT(
      {
        sub: user.id,
        email: user.email,
        name: user.name,
        sid: sessionId,
        client_id: clientId,
        scope: codeRow.scope,
        ...(codeRow.resource ? { aud: codeRow.resource } : {}),
        ...(dpopJkt ? { cnf: { jkt: dpopJkt } } : {}),
      },
      getSecret(c.env),
      ACCESS_TOKEN_TTL_SECONDS
    );

    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');
    return c.json({
      access_token: accessToken,
      token_type: dpopJkt ? 'DPoP' : 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refreshToken,
      scope: codeRow.scope,
    });
  }

  if (grantType === 'refresh_token') {
    const refreshToken = body.get('refresh_token') || '';
    const clientId = body.get('client_id') || '';

    if (!refreshToken || !clientId) {
      return oauthError(c, 'invalid_request', '缺少必要參數');
    }
    if (!isFirstPartyClientId(clientId) && !isCimdClientId(clientId)) {
      return oauthError(c, 'invalid_client', '無效的 client_id', 401);
    }

    const now = Math.floor(Date.now() / 1000);
    const tokenHash = await sha256Base64url(refreshToken);

    const row = await c.env.DB.prepare(
      `SELECT rt.token_hash, rt.session_id, rt.rotated_at, rt.grace_token_encrypted,
              s.user_id, s.client_id, s.expires_at, s.revoked_at, s.dpop_jkt,
              COALESCE(s.scope, 'full') as scope, s.resource,
              u.email, u.name
       FROM refresh_tokens rt
       JOIN sessions s ON s.id = rt.session_id
       JOIN users u ON u.id = s.user_id
       WHERE rt.token_hash = ?`
    )
      .bind(tokenHash)
      .first<{
        token_hash: string;
        session_id: string;
        rotated_at: number | null;
        grace_token_encrypted: string | null;
        user_id: string;
        client_id: string;
        expires_at: number;
        revoked_at: number | null;
        dpop_jkt: string | null;
        scope: string;
        resource: string | null;
        email: string;
        name: string;
      }>();

    if (!row || row.client_id !== clientId || row.revoked_at !== null || row.expires_at < now) {
      return oauthError(c, 'invalid_grant', 'Refresh Token 無效或已過期');
    }

    if (row.dpop_jkt) {
      // 綁定 Session：refresh 必須用同一把金鑰簽 proof，不允許換金鑰
      if (!dpopJkt || dpopJkt !== row.dpop_jkt) {
        return dpopError('此工作階段已綁定金鑰，必須使用相同金鑰的 DPoP proof');
      }
    } else if (c.env.DPOP_REQUIRED === 'true' && isFirstPartyClientId(clientId)) {
      return oauthError(c, 'invalid_grant', '此工作階段未綁定金鑰，請重新登入');
    }

    const secret = getSecret(c.env);
    let nextRefreshToken: string | null = null;

    if (row.rotated_at === null) {
      const candidateToken = randomToken(32);
      const candidateHash = await sha256Base64url(candidateToken);
      const encryptedGrace = await encryptGraceToken(candidateToken, secret);

      const claim = await c.env.DB.prepare(
        `UPDATE refresh_tokens
         SET rotated_at = ?, replaced_by = ?, grace_token_encrypted = ?
         WHERE token_hash = ? AND rotated_at IS NULL`
      )
        .bind(now, candidateHash, encryptedGrace, tokenHash)
        .run();

      if (claim.meta.changes === 1) {
        await c.env.DB.batch([
          c.env.DB.prepare(
            'INSERT INTO refresh_tokens (token_hash, session_id, created_at) VALUES (?, ?, ?)'
          ).bind(candidateHash, row.session_id, now),
          c.env.DB.prepare(
            'UPDATE sessions SET last_used_at = ?, expires_at = ? WHERE id = ?'
          ).bind(now, now + SESSION_IDLE_TTL_SECONDS, row.session_id),
        ]);
        nextRefreshToken = candidateToken;
      } else {
        // 併發請求搶先輪替，改讀已寫入的緩衝資料
        const latest = await c.env.DB.prepare(
          'SELECT rotated_at, grace_token_encrypted FROM refresh_tokens WHERE token_hash = ?'
        )
          .bind(tokenHash)
          .first<{ rotated_at: number | null; grace_token_encrypted: string | null }>();
        if (latest?.rotated_at !== null && latest?.rotated_at !== undefined && now - latest.rotated_at <= REFRESH_GRACE_SECONDS && latest.grace_token_encrypted) {
          nextRefreshToken = await decryptGraceToken(latest.grace_token_encrypted, secret);
        }
      }
    } else if (now - row.rotated_at <= REFRESH_GRACE_SECONDS && row.grace_token_encrypted) {
      nextRefreshToken = await decryptGraceToken(row.grace_token_encrypted, secret);
    } else {
      // 超過緩衝期的舊 token 重用：撤銷整個 Session
      await c.env.DB.prepare(
        'UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL'
      )
        .bind(now, row.session_id)
        .run();
      return oauthError(c, 'invalid_grant', 'Refresh Token 已被重複使用，工作階段已撤銷');
    }

    if (!nextRefreshToken) {
      return oauthError(c, 'invalid_grant', 'Refresh Token 無法更新');
    }

    const resolvedScope = row.scope || 'full';
    const accessToken = await createJWT(
      {
        sub: row.user_id,
        email: row.email,
        name: row.name,
        sid: row.session_id,
        client_id: clientId,
        scope: resolvedScope,
        ...(row.resource ? { aud: row.resource } : {}),
        ...(row.dpop_jkt ? { cnf: { jkt: row.dpop_jkt } } : {}),
      },
      secret,
      ACCESS_TOKEN_TTL_SECONDS
    );

    c.header('Cache-Control', 'no-store');
    c.header('Pragma', 'no-cache');
    return c.json({
      access_token: accessToken,
      token_type: row.dpop_jkt ? 'DPoP' : 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: nextRefreshToken,
      scope: resolvedScope,
    });
  }

  return oauthError(c, 'unsupported_grant_type', '不支援的 grant_type');
});

// POST /oauth/revoke (RFC 7009)
oauth.post('/revoke', async (c) => {
  await ensureOAuthSchema(c.env.DB);
  const body = new URLSearchParams(await c.req.text());
  const token = body.get('token') || '';
  if (token) {
    const tokenHash = await sha256Base64url(token);
    const rt = await c.env.DB.prepare('SELECT session_id FROM refresh_tokens WHERE token_hash = ?')
      .bind(tokenHash)
      .first<{ session_id: string }>();
    if (rt) {
      const now = Math.floor(Date.now() / 1000);
      await c.env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
        .bind(now, rt.session_id)
        .run();
    }
  }
  c.header('Cache-Control', 'no-store');
  return c.json({ success: true }, 200);
});

export function buildOAuthMetadata(reqUrl: string) {
  const issuer = new URL(reqUrl).origin;
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: ['full', ...MCP_SCOPES],
    token_endpoint_auth_methods_supported: ['none'],
    dpop_signing_alg_values_supported: ['ES256'],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };
}

// RFC 9728 OAuth 2.0 Protected Resource Metadata
export function buildProtectedResourceMetadata(reqUrl: string) {
  const origin = new URL(reqUrl).origin;
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: [...MCP_SCOPES],
    bearer_methods_supported: ['header'],
  };
}

export default oauth;
