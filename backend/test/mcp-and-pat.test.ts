import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import app from '../src/index';
import { createHarness, USER1, type Harness } from './harness';
import { setCimdFetcherForTest, sha256Base64url } from '../src/handlers/oauth';
import { verifyPatSyntax } from '../src/handlers/accessTokens';

describe('Third-Party Personal Access Tokens & MCP OAuth (#269, ADR-0050)', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
  });

  afterAll(async () => {
    setCimdFetcherForTest(null);
    await h.dispose();
  });

  async function rawFetch(path: string, init: RequestInit = {}, envOverrides: Record<string, string> = {}) {
    const req = new Request(`http://localhost${path}`, init);
    return app.fetch(req, { ...h.env, ...envOverrides });
  }

  it('exposes RFC 9728 Protected Resource Metadata and CIMD capabilities in OAuth discovery', async () => {
    const asRes = await rawFetch('/.well-known/oauth-authorization-server');
    expect(asRes.status).toBe(200);
    const asMeta = (await asRes.json()) as any;
    expect(asMeta.client_id_metadata_document_supported).toBe(true);
    expect(asMeta.token_endpoint_auth_methods_supported).toContain('none');
    expect(asMeta.scopes_supported).toContain('read');
    expect(asMeta.scopes_supported).toContain('transactions:write');
    expect(asMeta.scopes_supported).toContain('transactions:delete');

    const prRes = await rawFetch('/.well-known/oauth-protected-resource');
    expect(prRes.status).toBe(200);
    const prMeta = (await prRes.json()) as any;
    expect(prMeta.resource).toBe('http://localhost/mcp');
    expect(prMeta.authorization_servers).toEqual(['http://localhost']);
    expect(prMeta.scopes_supported).toEqual(['read', 'transactions:write', 'transactions:delete']);

    // Unauthenticated /mcp returns 401 with WWW-Authenticate resource_metadata
    const unauth = await rawFetch('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('WWW-Authenticate')).toContain('resource_metadata="http://localhost/.well-known/oauth-protected-resource"');
  });

  it('supports PAT lifecycle, CRC32 validation, strict /mcp vs REST isolation, scope enforcement, and audit logging', async () => {
    // 1. Create read-only PAT
    const createReadRes = await h.request('/auth/tokens', {
      method: 'POST',
      user: USER1,
      body: { name: 'MuseBot 唯讀', scopes: ['read'], expires_in_days: 30 },
    });
    expect(createReadRes.status).toBe(201);
    const readPat = createReadRes.json.data;
    expect(readPat.token).toMatch(/^mymoney_pat_/);
    expect(verifyPatSyntax(readPat.token)).toBe(true);
    // Corrupt last char -> CRC32 fails immediately
    const corrupted = readPat.token.slice(0, -1) + (readPat.token.endsWith('0') ? '1' : '0');
    expect(verifyPatSyntax(corrupted)).toBe(false);

    // 2. PAT cannot call REST API (strict route isolation)
    const patOnRest = await rawFetch('/accounts', {
      headers: { Authorization: `Bearer ${readPat.token}` },
    });
    expect(patOnRest.status).toBe(401);

    // 3. First-party token cannot call /mcp (no passthrough)
    const firstPartyOnMcp = await h.request('/mcp', {
      method: 'POST',
      user: USER1,
      body: { jsonrpc: '2.0', id: 1, method: 'ping' },
    });
    expect(firstPartyOnMcp.status).toBe(401);

    // 4. Read-only PAT works on /mcp: ping, initialize, tools/list (only read tools), get_accounts_and_balance
    const pingRes = await rawFetch('/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${readPat.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(pingRes.status).toBe(200);

    const listRes = await rawFetch('/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${readPat.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as any;
    const readToolNames = listJson.result.tools.map((t: any) => t.name);
    expect(readToolNames).toContain('get_accounts_and_balance');
    expect(readToolNames).not.toContain('create_transaction');
    expect(readToolNames).not.toContain('delete_transaction');

    // Calling write tool with read-only PAT returns 403
    const deniedWrite = await rawFetch('/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${readPat.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'create_transaction',
          arguments: { account_id: 'a_bank1', type: 'expense', category: '餐飲', amount: 120, date: '2026-06-15', note: '測試' },
        },
      }),
    });
    expect(deniedWrite.status).toBe(403);

    // 5. Create PAT with write + delete scopes -> create & delete transaction and verify audit log
    const createFullPatRes = await h.request('/auth/tokens', {
      method: 'POST',
      user: USER1,
      body: { name: 'AI 記帳助手', scopes: ['read', 'transactions:write', 'transactions:delete'], expires_in_days: 15 },
    });
    expect(createFullPatRes.status).toBe(201);
    const fullPat = createFullPatRes.json.data;

    const createTxCall = await rawFetch('/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fullPat.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'create_transaction',
          arguments: {
            account_id: 'a_bank1',
            type: 'expense',
            category: '餐飲',
            amount: 120,
            date: '2026-06-15',
            note: 'MCP 午餐測試',
            is_shared: 0,
          },
        },
      }),
    });
    expect(createTxCall.status).toBe(200);
    const createdTxPayload = JSON.parse(((await createTxCall.json()) as any).result.content[0].text);
    expect(createdTxPayload.id).toBeTruthy();

    // Verify audit log recorded pat:<id>
    const auditRow = await h.db
      .prepare('SELECT actor_credential, tool_name, target_id, status FROM mcp_audit_logs WHERE target_id = ?')
      .bind(createdTxPayload.id)
      .first<{ actor_credential: string; tool_name: string; target_id: string; status: string }>();
    expect(auditRow).toEqual({
      actor_credential: `pat:${fullPat.id}`,
      tool_name: 'create_transaction',
      target_id: createdTxPayload.id,
      status: 'ok',
    });

    // Clean up transaction via MCP delete_transaction
    const delTxCall = await rawFetch('/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fullPat.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'delete_transaction', arguments: { id: createdTxPayload.id } },
      }),
    });
    expect(delTxCall.status).toBe(200);

    // 6. Revoke PAT -> immediately rejected on /mcp
    const revokeRes = await h.request(`/auth/tokens/${readPat.id}`, { method: 'DELETE', user: USER1 });
    expect(revokeRes.status).toBe(200);
    const afterRevoke = await rawFetch('/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${readPat.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'ping' }),
    });
    expect(afterRevoke.status).toBe(401);

    await h.request(`/auth/tokens/${fullPat.id}`, { method: 'DELETE', user: USER1 });
  });

  it('completes MCP OAuth 2.1 + CIMD consent flow with scope narrowing, RFC 9207 iss, 410 OAUTH_REQUEST_GONE, and session revocation', async () => {
    const clientId = 'https://claude.ai/oauth/client-metadata.json';
    const redirectUri = 'https://claude.ai/api/mcp/auth_callback';
    setCimdFetcherForTest(async (url) => {
      if (url === clientId) {
        return new Response(
          JSON.stringify({
            client_id: clientId,
            client_name: 'Claude',
            redirect_uris: [redirectUri],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('Not found', { status: 404 });
    });

    // Ensure Alice has a known password for login form test
    const codeVerifier = 'mcp-pkce-verifier-0123456789abcdefghijklmnopqrstuvwxyz';
    const codeChallenge = await sha256Base64url(codeVerifier);

    // Register a fresh test user for OAuth consent flow
    const regRes = await rawFetch('/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'mcp-oauth@example.com', password: 'password123', name: 'MCP User' }),
    });
    expect(regRes.status).toBe(201);
    const { token: userJwt } = ((await regRes.json()) as any).data;

    // 1. GET /oauth/authorize with CIMD client requesting all 3 scopes
    const authGet = await rawFetch(
      `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=S256&scope=${encodeURIComponent('read transactions:write transactions:delete')}&resource=${encodeURIComponent('http://localhost/mcp')}&state=st123`
    );
    expect(authGet.status).toBe(200);
    const html = await authGet.text();
    expect(html).toContain('Claude');
    expect(html).toContain('granted_scope');
    const csrfMatch = html.match(/name="csrf_token" value="([^"]+)"/);
    expect(csrfMatch).toBeTruthy();
    const csrfToken = csrfMatch![1];

    // 2. POST /oauth/authorize — user narrows scope by omitting transactions:delete
    const formBody = new URLSearchParams();
    formBody.set('csrf_token', csrfToken);
    formBody.set('mode', 'login');
    formBody.set('email', 'mcp-oauth@example.com');
    formBody.set('password', 'password123');
    formBody.append('granted_scope', 'read');
    formBody.append('granted_scope', 'transactions:write');

    const authPost = await rawFetch('/oauth/authorize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formBody.toString(),
    });
    expect(authPost.status).toBe(302);
    const loc = new URL(authPost.headers.get('location')!);
    expect(loc.searchParams.get('state')).toBe('st123');
    expect(loc.searchParams.get('iss')).toBe('http://localhost');
    const code = loc.searchParams.get('code')!;
    expect(code).toBeTruthy();

    // 3. Replaying used csrf_token returns 410 OAUTH_REQUEST_GONE
    const replay = await rawFetch('/oauth/authorize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formBody.toString(),
    });
    expect(replay.status).toBe(410);
    expect(await replay.text()).toContain('OAUTH_REQUEST_GONE');

    // 4. Exchange code at /oauth/token (must succeed even with DPOP_REQUIRED=true)
    const tokenRes = await rawFetch(
      '/oauth/token',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          client_id: clientId,
          code_verifier: codeVerifier,
          resource: 'http://localhost/mcp',
        }).toString(),
      },
      { DPOP_REQUIRED: 'true' }
    );
    expect(tokenRes.status).toBe(200);
    const tok = (await tokenRes.json()) as any;
    expect(tok.scope).toBe('read transactions:write');

    // 5. MCP OAuth token is rejected on REST API, works on /mcp with narrowed scope
    const restDenied = await rawFetch('/accounts', {
      headers: { Authorization: `Bearer ${tok.access_token}` },
    });
    expect(restDenied.status).toBe(401);

    const mcpToolsRes = await rawFetch('/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(mcpToolsRes.status).toBe(200);
    const toolNames = ((await mcpToolsRes.json()) as any).result.tools.map((t: any) => t.name);
    expect(toolNames).toContain('create_transaction');
    expect(toolNames).not.toContain('delete_transaction');

    // 6. Appears in GET /auth/sessions as third-party app and revocation immediately blocks /mcp
    const sessionsRes = await rawFetch('/auth/sessions', {
      headers: { Authorization: `Bearer ${userJwt}` },
    });
    expect(sessionsRes.status).toBe(200);
    const sessions = ((await sessionsRes.json()) as any).data as any[];
    const claudeSession = sessions.find((s) => s.client_id === clientId);
    expect(claudeSession).toBeTruthy();
    expect(claudeSession.is_third_party).toBe(true);
    expect(claudeSession.client_name).toBe('Claude');
    expect(claudeSession.scope).toBe('read transactions:write');

    const revokeSessionRes = await rawFetch(`/auth/sessions/${claudeSession.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${userJwt}` },
    });
    expect(revokeSessionRes.status).toBe(200);

    const mcpAfterRevoke = await rawFetch('/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    });
    expect(mcpAfterRevoke.status).toBe(401);
  });
});
