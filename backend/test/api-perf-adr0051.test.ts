import { describe, expect, it } from 'vitest';
import { createHarness, USER1 } from './harness';
import { ensureSchemaReady, SCHEMA_VERSION } from '../src/db/schemaGate';

describe('ADR-0051: API Performance Third Pass (Schema Gate, Bootstrap, Advances Pagination & Server-Timing)', () => {
  it('sets _schema_meta version >= 51, creates the 3 new indexes, and exposes Server-Timing on 200 and 304', async () => {
    const h = await createHarness();
    try {
      const meta = await h.db.prepare('SELECT version FROM _schema_meta WHERE id = 1').first<{ version: number }>();
      expect(Number(meta?.version)).toBeGreaterThanOrEqual(51);

      const idxs = await h.db.prepare(
        `SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (
          'idx_tx_account_timeline',
          'idx_forecast_settled_user',
          'idx_accounts_payment_account'
        )`
      ).all<{ name: string }>();
      expect((idxs.results || []).map(r => r.name).sort()).toEqual([
        'idx_accounts_payment_account',
        'idx_forecast_settled_user',
        'idx_tx_account_timeline',
      ]);

      const res1 = await h.request('/accounts?scope=all', { user: USER1 });
      expect(res1.status).toBe(200);
      expect(res1.headers.get('server-timing')).toMatch(/total;dur=\d+\.\d+/);
      const etag = res1.headers.get('etag');
      expect(etag).toBeTruthy();

      const res2 = await h.request('/accounts?scope=all', {
        user: USER1,
        headers: { 'If-None-Match': etag! },
      });
      expect(res2.status).toBe(304);
      expect(res2.headers.get('server-timing')).toMatch(/total;dur=/);
    } finally {
      await h.dispose();
    }
  });

  it('GET /dashboard/bootstrap matches individual endpoints across all, household, and personal scopes', async () => {
    const h = await createHarness();
    try {
      for (const scope of ['all', 'household', 'personal'] as const) {
        const [boot, bal, accs, txs, monthly, buds, goals, recs, presets] = await Promise.all([
          h.request(`/dashboard/bootstrap?scope=${scope}&month=2026-06&include_static=1`, { user: USER1 }),
          h.request(`/accounts/balance?scope=${scope}`, { user: USER1 }),
          h.request(`/accounts?scope=${scope}`, { user: USER1 }),
          h.request(`/transactions?limit=10&scope=${scope}`, { user: USER1 }),
          h.request(`/transactions/summary/monthly?year=2026&scope=${scope}`, { user: USER1 }),
          h.request(`/budgets?month=2026-06&scope=${scope}`, { user: USER1 }),
          h.request('/goals', { user: USER1 }),
          h.request('/recurring?scope=all', { user: USER1 }),
          h.request('/quick-presets', { user: USER1 }),
        ]);

        expect(boot.status).toBe(200);
        expect(boot.json.success).toBe(true);
        const d = boot.json.data;

        expect(d.accounts).toEqual(accs.json.data);
        expect(d.transactions).toEqual(txs.json.data);
        expect(d.monthly_stats).toEqual(monthly.json.data);
        expect(d.budgets).toEqual(buds.json.data);
        expect(d.goals).toEqual(goals.json.data);
        expect(d.recurring_items).toEqual(recs.json.data);
        expect(d.quick_presets).toEqual(presets.json.data);

        // 驗證 balance 關鍵指標（month=2026-06 與 balance 預設當月若不同只比對非月度預算之帳務欄位，或同月完全比對）
        expect(d.balance.cashTotal).toBe(bal.json.data.cashTotal);
        expect(d.balance.bankTotal).toBe(bal.json.data.bankTotal);
        expect(d.balance.ccBilled).toBe(bal.json.data.ccBilled);
        expect(d.balance.ccUnbilled).toBe(bal.json.data.ccUnbilled);
        expect(d.balance.available).toBe(bal.json.data.available);
        expect(d.balance.monthlyGoals).toBe(bal.json.data.monthlyGoals);

        // 驗證 GET /budgets summary.category_spending 與 GET /transactions/summary/category 一致
        const catSum = await h.request(`/transactions/summary/category?month=2026-06&scope=${scope}`, { user: USER1 });
        expect(buds.json.summary.category_spending).toEqual(catSum.json.data);
      }
    } finally {
      await h.dispose();
    }
  });

  it('GET /households/advances paginates settled history while keeping pending advances and totals exact', async () => {
    const h = await createHarness();
    try {
      // 建立 3 筆已結清公帳代墊與 1 筆待報銷公帳代墊
      await h.db.batch([
        h.db.prepare(
          `INSERT INTO transactions (id, user_id, account_id, type, category, amount, note, date, is_shared, reimbursement_id, created_at)
           VALUES ('adv_s1', ?, 'a_bank1', 'expense', '餐飲', 100, 's1', '2026-06-01', 1, 'EXTERNAL_SETTLED', '2026-06-01 10:00:00')`
        ).bind(USER1),
        h.db.prepare(
          `INSERT INTO transactions (id, user_id, account_id, type, category, amount, note, date, is_shared, reimbursement_id, created_at)
           VALUES ('adv_s2', ?, 'a_bank1', 'expense', '餐飲', 200, 's2', '2026-06-02', 1, 'EXTERNAL_SETTLED', '2026-06-02 10:00:00')`
        ).bind(USER1),
        h.db.prepare(
          `INSERT INTO transactions (id, user_id, account_id, type, category, amount, note, date, is_shared, reimbursement_id, created_at)
           VALUES ('adv_s3', ?, 'a_bank1', 'expense', '餐飲', 300, 's3', '2026-06-03', 1, 'EXTERNAL_SETTLED', '2026-06-03 10:00:00')`
        ).bind(USER1),
        h.db.prepare(
          `INSERT INTO transactions (id, user_id, account_id, type, category, amount, note, date, is_shared, reimbursement_id, created_at)
           VALUES ('adv_p1', ?, 'a_bank1', 'expense', '餐飲', 450, 'p1', '2026-06-04', 1, NULL, '2026-06-04 10:00:00')`
        ).bind(USER1),
      ]);

      const full = await h.request('/households/advances?history_limit=200&history_offset=0', { user: USER1 });
      const page1 = await h.request('/households/advances?history_limit=2&history_offset=0', { user: USER1 });
      const page2 = await h.request('/households/advances?history_limit=2&history_offset=2', { user: USER1 });

      const fullU1 = full.json.data.find((m: any) => m.user_id === USER1);
      const p1U1 = page1.json.data.find((m: any) => m.user_id === USER1);
      const p2U1 = page2.json.data.find((m: any) => m.user_id === USER1);

      expect(p1U1.settled_items.length).toBe(2);
      expect(p1U1.settled_total).toBe(fullU1.settled_items.length);
      expect(p1U1.settled_has_more).toBe(true);
      expect(p1U1.total_advanced).toBe(fullU1.total_advanced);
      expect(p1U1.pending_reimburse).toBe(fullU1.pending_reimburse);
      expect(p1U1.advance_items.length).toBe(fullU1.advance_items.length);

      expect(p2U1.settled_items.length).toBeGreaterThanOrEqual(1);
      const combinedIds = [...p1U1.settled_items, ...p2U1.settled_items].map((i: any) => i.id);
      expect(combinedIds).toContain('adv_s3');
      expect(combinedIds).toContain('adv_s2');
      expect(combinedIds).toContain('adv_s1');
    } finally {
      await h.dispose();
    }
  });

  it('ensureSchemaReady never shares cross-request I/O promises across concurrent calls (Cloudflare Workers safety)', async () => {
    let callCount = 0;
    const sharedDb = {
      prepare() {
        callCount += 1;
        const currentCall = callCount;
        return {
          first: () => {
            if (currentCall === 1) {
              // 模擬首個請求在 Cloudflare Workers 逾時或中止，其 I/O Promise 永不結束
              return new Promise(() => {});
            }
            return Promise.resolve({ version: SCHEMA_VERSION });
          },
        };
      },
    };

    // 第一個請求啟動但卡住
    void ensureSchemaReady(sharedDb);

    // 第二個請求必須在自身請求上下文獨立完成，不可等待第一個請求的 Promise
    const result = await Promise.race([
      ensureSchemaReady(sharedDb).then(() => 'resolved'),
      new Promise<string>((resolve) => setTimeout(() => resolve('hung'), 100)),
    ]);

    expect(result).toBe('resolved');
    expect(callCount).toBe(2);
  });

  it('ensureSchemaReady avoids 25 sequential ALTER TABLE round-trips when upgrading an up-to-date schema', async () => {
    const h = await createHarness();
    try {
      // 模擬正式庫從 v51 升級至當前 SCHEMA_VERSION，且欄位皆已存在
      await h.db.prepare('INSERT OR REPLACE INTO _schema_meta (id, version, updated_at) VALUES (1, 51, CURRENT_TIMESTAMP)').run();

      let dbCalls = 0;
      const countedDb = {
        prepare(sql: string) {
          const stmt = h.db.prepare(sql);
          return {
            bind(...args: unknown[]) {
              const bound = stmt.bind(...args);
              return {
                first: () => { dbCalls += 1; return bound.first(); },
                all: () => { dbCalls += 1; return bound.all(); },
                run: () => { dbCalls += 1; return bound.run(); },
                _raw: bound,
              };
            },
            first: () => { dbCalls += 1; return stmt.first(); },
            all: () => { dbCalls += 1; return stmt.all(); },
            run: () => { dbCalls += 1; return stmt.run(); },
            _raw: stmt,
          };
        },
        batch(stmts: any[]) {
          dbCalls += 1;
          return h.db.batch(stmts.map((s) => s._raw ?? s));
        },
      };

      await ensureSchemaReady(countedDb);

      const meta = await h.db.prepare('SELECT version FROM _schema_meta WHERE id = 1').first<{ version: number }>();
      expect(Number(meta?.version)).toBe(SCHEMA_VERSION);
      // 應在少數幾次 batch/查詢內完成（<= 6 次），而非 25+ 次循序 ALTER TABLE
      expect(dbCalls).toBeLessThanOrEqual(6);
    } finally {
      await h.dispose();
    }
  });
});
