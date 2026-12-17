import { Hono } from 'hono';
import type { Env } from '../types';
import { createJWT, generateId, verifyJWT } from '../middleware/jwt';
import {
  ensureAccessTokenSchema,
  parseAndValidateMcpScopes,
  PAT_PREFIX,
  verifyPatToken,
  type McpScope,
} from './accessTokens';
import { ensureOAuthSchema, getCanonicalMcpResource } from './oauth';

const MCP_PROTOCOL_VERSION = '2025-03-26';
const MCP_SERVER_INFO = { name: 'my-money-mcp', version: '1.0.0' };
const MCP_RATE_LIMIT_MAX_PER_MIN = 60;
const MCP_RATE_LIMIT_WINDOW_SEC = 60;

interface McpAuthContext {
  credentialKey: string;
  userId: string;
  email: string;
  name: string;
  scopes: McpScope[];
}

interface McpToolDef {
  name: string;
  description: string;
  requiredScope: McpScope;
  isMutation?: boolean;
  inputSchema: Record<string, unknown>;
}

const MCP_TOOLS: McpToolDef[] = [
  {
    name: 'get_accounts_and_balance',
    description: '查詢帳戶列表、淨可用餘額與真實可支配現金摘要（支援 scope: all / household / personal）',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['all', 'household', 'personal'], description: '帳本視角，預設 all' },
      },
    },
  },
  {
    name: 'list_transactions',
    description: '查詢收支明細列表（支援日期區間、類型、分類、帳戶、關鍵字與公私帳視角篩選）',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['all', 'household', 'personal'], description: '帳本視角，預設 all' },
        from: { type: 'string', description: '起始日期 YYYY-MM-DD' },
        to: { type: 'string', description: '結束日期 YYYY-MM-DD' },
        type: { type: 'string', enum: ['expense', 'income'], description: '收支類型' },
        category: { type: 'string', description: '標準分類名稱' },
        account_id: { type: 'string', description: '帳戶 ID' },
        q: { type: 'string', description: '備註或分類關鍵字' },
        limit: { type: 'number', description: '回傳筆數上限（預設 30，最大 100）' },
      },
    },
  },
  {
    name: 'get_category_summary',
    description: '查詢指定月份各分類消費支出統計',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        month: { type: 'string', description: '月份 YYYY-MM（未填為當月）' },
        scope: { type: 'string', enum: ['all', 'household', 'personal'], description: '帳本視角，預設 all' },
      },
    },
  },
  {
    name: 'get_monthly_summary',
    description: '查詢指定年度各月份收入與支出趨勢（排除系統內部移轉類別）',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        year: { type: 'string', description: '年份 YYYY（未填為今年）' },
        scope: { type: 'string', enum: ['all', 'household', 'personal'], description: '帳本視角，預設 all' },
      },
    },
  },
  {
    name: 'get_budgets',
    description: '查詢指定月份之分類預算與每月總預算執行進度',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        month: { type: 'string', description: '月份 YYYY-MM（未填為當月）' },
        scope: { type: 'string', enum: ['all', 'household', 'personal'], description: '帳本視角，預設 all' },
      },
    },
  },
  {
    name: 'get_recurring_items',
    description: '查詢週期收支清單、本月預留、不足平攤與一年內準備金池摘要',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['all', 'household', 'personal'], description: '帳本視角，預設 all' },
      },
    },
  },
  {
    name: 'get_cashflow_forecast',
    description: '查詢未來 12 個月現金流預測安全評級、最低餘額點與近期排程事件',
    requiredScope: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['all', 'household', 'personal'], description: '帳本視角，預設 all' },
        include_budget: { type: 'boolean', description: '是否納入每月預算預扣，預設 false' },
      },
    },
  },
  {
    name: 'create_transaction',
    description: '新增一筆收支明細（自動連動帳戶餘額或信用卡未出帳）',
    requiredScope: 'transactions:write',
    isMutation: true,
    inputSchema: {
      type: 'object',
      required: ['account_id', 'type', 'category', 'amount', 'date'],
      properties: {
        account_id: { type: 'string', description: '扣款／入帳帳戶 ID（請先由 get_accounts_and_balance 取得）' },
        type: { type: 'string', enum: ['expense', 'income'], description: '支出或收入' },
        category: { type: 'string', description: '標準分類名稱（如餐飲、交通、居家水電、薪資等）' },
        amount: { type: 'number', description: '金額（正數）' },
        date: { type: 'string', description: '收支日期 YYYY-MM-DD' },
        note: { type: 'string', description: '備註說明' },
        is_shared: { type: 'number', enum: [0, 1], description: '0=個人私帳，1=家庭公帳（預設 0）' },
      },
    },
  },
  {
    name: 'update_transaction',
    description: '編輯一筆既有收支明細（自動雙向同步帳戶餘額）',
    requiredScope: 'transactions:write',
    isMutation: true,
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: '收支明細 ID' },
        account_id: { type: 'string', description: '帳戶 ID' },
        type: { type: 'string', enum: ['expense', 'income'], description: '支出或收入' },
        category: { type: 'string', description: '標準分類名稱' },
        amount: { type: 'number', description: '金額（正數）' },
        date: { type: 'string', description: '收支日期 YYYY-MM-DD' },
        note: { type: 'string', description: '備註說明' },
        is_shared: { type: 'number', enum: [0, 1], description: '0=個人私帳，1=家庭公帳' },
      },
    },
  },
  {
    name: 'delete_transaction',
    description: '刪除一筆收支明細並自動回滾帳戶餘額（需具備 transactions:delete 權限）',
    requiredScope: 'transactions:delete',
    isMutation: true,
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: '欲刪除之收支明細 ID' },
      },
    },
  },
];

async function authenticateMcpRequest(
  db: D1Database,
  env: Env,
  reqUrl: string,
  authHeader: string | undefined,
  opts: { isPing?: boolean } = {}
): Promise<{ ok: true; auth: McpAuthContext } | { ok: false; error: string }> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return { ok: false, error: '缺少 Bearer 憑證' };
  }
  const token = authHeader.slice(7).trim();
  if (!token) {
    return { ok: false, error: '缺少 Bearer 憑證' };
  }

  // 1. 個人存取權杖 (PAT)
  if (token.startsWith(PAT_PREFIX)) {
    const res = await verifyPatToken(db, token, { touchLastUsed: !opts.isPing });
    if (!res.ok) return { ok: false, error: res.error };
    return {
      ok: true,
      auth: {
        credentialKey: `pat:${res.id}`,
        userId: res.userId,
        email: res.email,
        name: res.name,
        scopes: res.scopes,
      },
    };
  }

  // 2. MCP OAuth Access Token（必須具備 aud = <origin>/mcp、sid 與有效 MCP scope，嚴禁第一方 web/ios 或 Legacy token）
  const payload = await verifyJWT(token, env.JWT_SECRET || 'dev-secret-key');
  if (!payload) {
    return { ok: false, error: 'Token 無效或已過期' };
  }
  const canonicalResource = getCanonicalMcpResource(reqUrl);
  if (!payload.sid || !payload.aud || payload.aud !== canonicalResource) {
    return { ok: false, error: '此憑證不適用於 /mcp 端點' };
  }
  if (!payload.scope || payload.scope === 'full') {
    return { ok: false, error: '第一方完整權限憑證禁止存取 /mcp 端點' };
  }
  const scopes = parseAndValidateMcpScopes(payload.scope, false);
  if (!scopes || scopes.length === 0) {
    return { ok: false, error: '憑證存取範圍無效' };
  }

  // 驗證對應 OAuth Session 尚未被撤銷或過期
  await ensureOAuthSchema(db);
  const now = Math.floor(Date.now() / 1000);
  const session = await db
    .prepare('SELECT id, revoked_at, expires_at FROM sessions WHERE id = ? AND user_id = ?')
    .bind(payload.sid, payload.sub)
    .first<{ id: string; revoked_at: number | null; expires_at: number }>();
  if (!session || session.revoked_at !== null || session.expires_at < now) {
    return { ok: false, error: '此應用程式授權已撤銷或過期' };
  }

  return {
    ok: true,
    auth: {
      credentialKey: `mcp:${payload.sid}`,
      userId: payload.sub,
      email: payload.email,
      name: payload.name,
      scopes,
    },
  };
}

async function checkAndConsumeRateLimit(db: D1Database, credentialKey: string): Promise<boolean> {
  await ensureAccessTokenSchema(db);
  const now = Math.floor(Date.now() / 1000);
  const row = await db
    .prepare('SELECT window_start, count FROM mcp_rate_limits WHERE credential_key = ?')
    .bind(credentialKey)
    .first<{ window_start: number; count: number }>();

  if (!row || now - row.window_start >= MCP_RATE_LIMIT_WINDOW_SEC) {
    await db
      .prepare(
        `INSERT INTO mcp_rate_limits (credential_key, window_start, count)
         VALUES (?, ?, 1)
         ON CONFLICT(credential_key) DO UPDATE SET window_start = excluded.window_start, count = 1`
      )
      .bind(credentialKey, now)
      .run();
    return true;
  }

  if (row.count >= MCP_RATE_LIMIT_MAX_PER_MIN) {
    return false;
  }

  await db
    .prepare('UPDATE mcp_rate_limits SET count = count + 1 WHERE credential_key = ?')
    .bind(credentialKey)
    .run();
  return true;
}

async function writeAuditLog(
  db: D1Database,
  params: { userId: string; actorCredential: string; toolName: string; targetId?: string | null; status: 'ok' | 'error' }
): Promise<void> {
  await ensureAccessTokenSchema(db);
  const now = Math.floor(Date.now() / 1000);
  await db
    .prepare(
      `INSERT INTO mcp_audit_logs (id, user_id, actor_credential, tool_name, target_id, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(generateId(), params.userId, params.actorCredential, params.toolName, params.targetId ?? null, params.status, now)
    .run();
}

export function createMcpRouter(rootApp: { fetch: (req: Request, env: Env, ctx?: ExecutionContext) => Response | Promise<Response> }) {
  const mcp = new Hono<{ Bindings: Env }>();

  async function callInternalRest(
    env: Env,
    origin: string,
    auth: McpAuthContext,
    method: string,
    path: string,
    body?: Record<string, unknown>
  ): Promise<{ ok: boolean; status: number; json: any }> {
    // 簽發極短效（30 秒）內部 JWT，不帶 sid 以免觸發 DPoP 強制規則，純供 Worker 內部轉呼叫既有 REST 路由
    const internalToken = await createJWT(
      { sub: auth.userId, email: auth.email, name: auth.name },
      env.JWT_SECRET || 'dev-secret-key',
      30
    );
    const headers: Record<string, string> = {
      Authorization: `Bearer ${internalToken}`,
    };
    let bodyStr: string | undefined;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      bodyStr = JSON.stringify(body);
    }
    // 確保內部呼叫不因 LEGACY_AUTH_ENABLED=false 被擋
    const internalEnv: Env = { ...env, LEGACY_AUTH_ENABLED: 'true', DPOP_REQUIRED: 'false' };
    const res = await rootApp.fetch(
      new Request(`${origin}${path}`, { method, headers, body: bodyStr }),
      internalEnv
    );
    const json: any = await res.json().catch(() => null);
    return { ok: res.ok && json?.success !== false, status: res.status, json };
  }

  async function executeTool(
    env: Env,
    origin: string,
    auth: McpAuthContext,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean; targetId?: string | null }> {
    const scope = typeof args.scope === 'string' && ['all', 'household', 'personal'].includes(args.scope) ? args.scope : 'all';

    switch (toolName) {
      case 'get_accounts_and_balance': {
        const [accs, bal] = await Promise.all([
          callInternalRest(env, origin, auth, 'GET', `/accounts?scope=${scope}`),
          callInternalRest(env, origin, auth, 'GET', `/accounts/balance?scope=${scope}`),
        ]);
        if (!accs.ok || !bal.ok) {
          return { content: [{ type: 'text', text: accs.json?.error || bal.json?.error || '查詢帳戶失敗' }], isError: true };
        }
        return {
          content: [{ type: 'text', text: JSON.stringify({ scope, balance: bal.json.data, accounts: accs.json.data }, null, 2) }],
        };
      }

      case 'list_transactions': {
        const qs = new URLSearchParams({ scope });
        const limit = Math.min(100, Math.max(1, Number(args.limit) || 30));
        qs.set('limit', String(limit));
        for (const key of ['from', 'to', 'type', 'category', 'account_id', 'q'] as const) {
          if (typeof args[key] === 'string' && args[key].trim()) {
            qs.set(key, args[key].trim());
          }
        }
        const res = await callInternalRest(env, origin, auth, 'GET', `/transactions?${qs.toString()}`);
        if (!res.ok) {
          return { content: [{ type: 'text', text: res.json?.error || '查詢收支明細失敗' }], isError: true };
        }
        return {
          content: [{ type: 'text', text: JSON.stringify({ scope, count: res.json.data?.length ?? 0, transactions: res.json.data }, null, 2) }],
        };
      }

      case 'get_category_summary': {
        const qs = new URLSearchParams({ scope });
        if (typeof args.month === 'string' && args.month.trim()) qs.set('month', args.month.trim());
        const res = await callInternalRest(env, origin, auth, 'GET', `/transactions/summary/category?${qs.toString()}`);
        if (!res.ok) {
          return { content: [{ type: 'text', text: res.json?.error || '查詢分類統計失敗' }], isError: true };
        }
        return { content: [{ type: 'text', text: JSON.stringify(res.json.data, null, 2) }] };
      }

      case 'get_monthly_summary': {
        const qs = new URLSearchParams({ scope, exclude_system: '1' });
        if (typeof args.year === 'string' && args.year.trim()) qs.set('year', args.year.trim());
        const res = await callInternalRest(env, origin, auth, 'GET', `/transactions/summary/monthly?${qs.toString()}`);
        if (!res.ok) {
          return { content: [{ type: 'text', text: res.json?.error || '查詢月度趨勢失敗' }], isError: true };
        }
        return { content: [{ type: 'text', text: JSON.stringify(res.json.data, null, 2) }] };
      }

      case 'get_budgets': {
        const qs = new URLSearchParams({ scope });
        if (typeof args.month === 'string' && args.month.trim()) qs.set('month', args.month.trim());
        const res = await callInternalRest(env, origin, auth, 'GET', `/budgets?${qs.toString()}`);
        if (!res.ok) {
          return { content: [{ type: 'text', text: res.json?.error || '查詢預算失敗' }], isError: true };
        }
        return { content: [{ type: 'text', text: JSON.stringify(res.json.data, null, 2) }] };
      }

      case 'get_recurring_items': {
        const res = await callInternalRest(env, origin, auth, 'GET', `/recurring/amortize?scope=${scope}`);
        if (!res.ok) {
          return { content: [{ type: 'text', text: res.json?.error || '查詢週期收支失敗' }], isError: true };
        }
        return { content: [{ type: 'text', text: JSON.stringify(res.json.data, null, 2) }] };
      }

      case 'get_cashflow_forecast': {
        const qs = new URLSearchParams({ scope });
        if (args.include_budget) qs.set('include_budget', '1');
        const res = await callInternalRest(env, origin, auth, 'GET', `/forecast?${qs.toString()}`);
        if (!res.ok) {
          return { content: [{ type: 'text', text: res.json?.error || '查詢現金流預測失敗' }], isError: true };
        }
        const data = res.json.data || {};
        // 精簡回傳避免超出 AI context 視窗：保留核心安全指標與前 30 筆事件
        const compact = {
          scope,
          starting_balance: data.starting_balance,
          min_balance: data.min_balance,
          min_balance_date: data.min_balance_date,
          safety_level: data.safety_level,
          upcoming_events_count: Array.isArray(data.events) ? data.events.length : 0,
          upcoming_events: Array.isArray(data.events) ? data.events.slice(0, 30) : [],
        };
        return { content: [{ type: 'text', text: JSON.stringify(compact, null, 2) }] };
      }

      case 'create_transaction': {
        const res = await callInternalRest(env, origin, auth, 'POST', '/transactions', {
          account_id: args.account_id,
          type: args.type,
          category: args.category,
          amount: args.amount,
          date: args.date,
          note: typeof args.note === 'string' ? args.note : '',
          is_shared: args.is_shared === 1 ? 1 : 0,
        });
        if (!res.ok) {
          return { content: [{ type: 'text', text: res.json?.error || '新增收支明細失敗' }], isError: true };
        }
        const createdId = res.json.data?.id ?? null;
        return {
          content: [{ type: 'text', text: JSON.stringify(res.json.data, null, 2) }],
          targetId: createdId,
        };
      }

      case 'update_transaction': {
        const id = typeof args.id === 'string' ? args.id.trim() : '';
        if (!id) {
          return { content: [{ type: 'text', text: '請提供欲編輯之收支明細 id' }], isError: true };
        }
        const payload: Record<string, unknown> = {};
        for (const k of ['account_id', 'type', 'category', 'amount', 'date', 'note', 'is_shared'] as const) {
          if (args[k] !== undefined) payload[k] = args[k];
        }
        const res = await callInternalRest(env, origin, auth, 'PUT', `/transactions/${encodeURIComponent(id)}`, payload);
        if (!res.ok) {
          return { content: [{ type: 'text', text: res.json?.error || '編輯收支明細失敗' }], isError: true, targetId: id };
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(res.json.data, null, 2) }],
          targetId: id,
        };
      }

      case 'delete_transaction': {
        const id = typeof args.id === 'string' ? args.id.trim() : '';
        if (!id) {
          return { content: [{ type: 'text', text: '請提供欲刪除之收支明細 id' }], isError: true };
        }
        const res = await callInternalRest(env, origin, auth, 'DELETE', `/transactions/${encodeURIComponent(id)}`);
        if (!res.ok) {
          return { content: [{ type: 'text', text: res.json?.error || '刪除收支明細失敗' }], isError: true, targetId: id };
        }
        return {
          content: [{ type: 'text', text: JSON.stringify({ deleted: true, id }) }],
          targetId: id,
        };
      }

      default:
        return { content: [{ type: 'text', text: `未知的工具：${toolName}` }], isError: true };
    }
  }

  mcp.get('/', (c) => {
    c.header('Allow', 'POST, DELETE');
    return c.json({ error: 'Method Not Allowed. Use POST for stateless Streamable HTTP MCP requests.' }, 405);
  });

  mcp.delete('/', (c) => c.json({ ok: true }, 200));

  mcp.post('/', async (c) => {
    const origin = new URL(c.req.url).origin;
    const resourceMetadataUrl = `${origin}/.well-known/oauth-protected-resource`;

    let rpc: { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
    try {
      rpc = await c.req.json();
    } catch {
      return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }, 400);
    }

    const method = rpc?.method || '';
    const isPing = method === 'ping' || method === 'notifications/initialized';

    const authResult = await authenticateMcpRequest(c.env.DB, c.env, c.req.url, c.req.header('Authorization'), {
      isPing,
    });
    if (!authResult.ok) {
      c.header('WWW-Authenticate', `Bearer resource_metadata="${resourceMetadataUrl}", error="invalid_token"`);
      c.header('Cache-Control', 'no-store');
      return c.json(
        {
          jsonrpc: '2.0',
          id: rpc?.id ?? null,
          error: { code: -32001, message: authResult.error },
        },
        401
      );
    }

    const auth = authResult.auth;

    // ping 與 notifications/initialized 快速回應且免計限流（保護 Workers Free 10ms CPU 與 MuseBot 10s ping）
    if (method === 'ping') {
      return c.json({ jsonrpc: '2.0', id: rpc.id ?? null, result: {} });
    }
    if (method === 'notifications/initialized') {
      return c.body(null, 202);
    }

    // 憑證級別限流（每張憑證 60 次 / 分鐘，不以共用 IP 計次）
    const allowed = await checkAndConsumeRateLimit(c.env.DB, auth.credentialKey);
    if (!allowed) {
      return c.json(
        {
          jsonrpc: '2.0',
          id: rpc.id ?? null,
          error: { code: -32029, message: '請求過於頻繁，每張憑證每分鐘上限 60 次，請稍後再試' },
        },
        429
      );
    }

    if (method === 'initialize') {
      return c.json({
        jsonrpc: '2.0',
        id: rpc.id ?? null,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: MCP_SERVER_INFO,
        },
      });
    }

    if (method === 'tools/list') {
      const allowedTools = MCP_TOOLS.filter((t) => auth.scopes.includes(t.requiredScope)).map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      }));
      return c.json({
        jsonrpc: '2.0',
        id: rpc.id ?? null,
        result: { tools: allowedTools },
      });
    }

    if (method === 'tools/call') {
      const params = (rpc.params || {}) as { name?: string; arguments?: Record<string, unknown> };
      const toolName = params.name || '';
      const toolDef = MCP_TOOLS.find((t) => t.name === toolName);
      if (!toolDef) {
        return c.json({
          jsonrpc: '2.0',
          id: rpc.id ?? null,
          error: { code: -32601, message: `找不到工具：${toolName}` },
        });
      }
      if (!auth.scopes.includes(toolDef.requiredScope)) {
        return c.json(
          {
            jsonrpc: '2.0',
            id: rpc.id ?? null,
            error: {
              code: -32003,
              message: `權限不足：工具 ${toolName} 需要 ${toolDef.requiredScope} 存取範圍`,
            },
          },
          403
        );
      }

      const result = await executeTool(c.env, origin, auth, toolName, params.arguments || {});
      if (toolDef.isMutation) {
        await writeAuditLog(c.env.DB, {
          userId: auth.userId,
          actorCredential: auth.credentialKey,
          toolName,
          targetId: result.targetId ?? null,
          status: result.isError ? 'error' : 'ok',
        });
      }
      return c.json({
        jsonrpc: '2.0',
        id: rpc.id ?? null,
        result: {
          content: result.content,
          ...(result.isError ? { isError: true } : {}),
        },
      });
    }

    return c.json({
      jsonrpc: '2.0',
      id: rpc.id ?? null,
      error: { code: -32601, message: `不支援的 MCP 方法：${method}` },
    });
  });

  return mcp;
}
