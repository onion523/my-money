import { describe, expect, it } from 'vitest';
import { createHarness, USER1, USER2 } from './harness';

describe('Credit Card Cycle Statement Modal: include_prior_deferred (#279, #280)', () => {
  it('includes unbilled prior-cycle deferred items for current cycle and excludes non-deferred old items', async () => {
    const h = await createHarness();
    try {
      await h.db.batch([
        // 上期延入（date < 2026-06-06, is_billed = 0, defer_to_next_statement = 1）-> 應納入
        h.db.prepare(
          `INSERT INTO transactions (id, user_id, account_id, type, category, amount, note, date, is_shared, is_billed, defer_to_next_statement, created_at)
           VALUES ('cc_prior_def', ?, 'a_card1', 'expense', '餐飲', 880, '上期延入消費', '2026-05-20', 0, 0, 1, '2026-05-20 12:00:00')`
        ).bind(USER1),
        // 上期未延期舊帳（is_billed = 0, defer = 0）-> 不應納入
        h.db.prepare(
          `INSERT INTO transactions (id, user_id, account_id, type, category, amount, note, date, is_shared, is_billed, defer_to_next_statement, created_at)
           VALUES ('cc_prior_nondef', ?, 'a_card1', 'expense', '餐飲', 333, '舊未延入', '2026-05-18', 0, 0, 0, '2026-05-18 12:00:00')`
        ).bind(USER1),
        // 本期正常消費（2026-06-06 ~ 2026-07-05）-> 應納入
        h.db.prepare(
          `INSERT INTO transactions (id, user_id, account_id, type, category, amount, note, date, is_shared, is_billed, defer_to_next_statement, created_at)
           VALUES ('cc_curr_norm', ?, 'a_card1', 'expense', '購物', 1200, '本期消費', '2026-06-10', 0, 0, 0, '2026-06-10 12:00:00')`
        ).bind(USER1),
      ]);

      const res = await h.request(
        '/transactions?scope=all&account_id=a_card1&from=2026-06-06&to=2026-07-05&include_prior_deferred=1&limit=200',
        { user: USER1 }
      );
      expect(res.status).toBe(200);
      const ids = (res.json.data || []).map((t: any) => t.id);
      expect(ids).toContain('cc_prior_def');
      expect(ids).toContain('cc_curr_norm');
      expect(ids).not.toContain('cc_prior_nondef');

      // summary/range 也同步納入上期延入
      const sumWith = await h.request(
        '/transactions/summary/range?scope=all&account_id=a_card1&from=2026-06-06&to=2026-07-05&include_prior_deferred=1',
        { user: USER1 }
      );
      const sumWithout = await h.request(
        '/transactions/summary/range?scope=all&account_id=a_card1&from=2026-06-06&to=2026-07-05',
        { user: USER1 }
      );
      expect(sumWith.status).toBe(200);
      expect(sumWith.json.data.count).toBeGreaterThan(sumWithout.json.data.count);
      expect(sumWith.json.data.total_expense).toBeGreaterThanOrEqual(sumWithout.json.data.total_expense + 880);
    } finally {
      await h.dispose();
    }
  });

  it('includes historically billed prior-cycle deferred items via cycle_statement_date and masks partner private card entries', async () => {
    const h = await createHarness();
    try {
      await h.db.batch([
        // 歷史前期（2026-05-06 ~ 2026-06-05）之延入款（date = 2026-04-28, billed_statement_date = 2026-06-05）
        h.db.prepare(
          `INSERT INTO transactions (id, user_id, account_id, type, category, amount, note, date, is_shared, is_billed, defer_to_next_statement, billed_statement_date, created_at)
           VALUES ('cc_hist_prior', ?, 'a_card1', 'expense', '交通', 500, '歷史延入', '2026-04-28', 0, 1, 0, '2026-06-05', '2026-04-28 12:00:00')`
        ).bind(USER1),
        // Bob 個人私卡（a_card2）的個人私帳上期延入 -> Alice 查詢時絕對不可見
        h.db.prepare(
          `INSERT INTO transactions (id, user_id, account_id, type, category, amount, note, date, is_shared, is_billed, defer_to_next_statement, created_at)
           VALUES ('bob_priv_def', ?, 'a_card2', 'expense', '娛樂', 9999, 'Bob私密延入', '2026-05-01', 0, 0, 1, '2026-05-01 12:00:00')`
        ).bind(USER2),
        // Bob 個人私卡的家庭公帳代墊上期延入 -> Alice 查詢時可見
        h.db.prepare(
          `INSERT INTO transactions (id, user_id, account_id, type, category, amount, note, date, is_shared, is_billed, defer_to_next_statement, created_at)
           VALUES ('bob_shared_def', ?, 'a_card2', 'expense', '日用品', 666, 'Bob公帳延入', '2026-05-02', 1, 0, 1, '2026-05-02 12:00:00')`
        ).bind(USER2),
      ]);

      const histRes = await h.request(
        '/transactions?scope=all&account_id=a_card1&from=2026-05-06&to=2026-06-05&include_prior_deferred=1&cycle_statement_date=2026-06-05&limit=200',
        { user: USER1 }
      );
      expect(histRes.status).toBe(200);
      expect((histRes.json.data || []).map((t: any) => t.id)).toContain('cc_hist_prior');

      const partnerRes = await h.request(
        '/transactions?scope=all&account_id=a_card2&from=2026-06-11&to=2026-07-10&include_prior_deferred=1&limit=200',
        { user: USER1 }
      );
      expect(partnerRes.status).toBe(200);
      const partnerIds = (partnerRes.json.data || []).map((t: any) => t.id);
      expect(partnerIds).toContain('bob_shared_def');
      expect(partnerIds).not.toContain('bob_priv_def');
    } finally {
      await h.dispose();
    }
  });
});
