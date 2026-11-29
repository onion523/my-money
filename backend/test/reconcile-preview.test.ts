import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHarness, USER1, USER2, type Harness } from './harness';

describe('Credit card reconcile preview API (GET /accounts/:id/reconcile-preview)', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
    vi.useFakeTimers({ toFake: ['Date'] });
  });

  afterAll(async () => {
    vi.useRealTimers();
    await h.dispose();
  });

  it('previews unbilled list, ADR-0029 breakdown, and ADR-0043 prior non-deferred items without mutating DB, matching POST /reconcile 100%', async () => {
    // 固定台灣時間為 2026-10-20（結帳日 15 號 -> 本期 2026-09-16 ~ 2026-10-15，prevStatementDate = 2026-09-15）
    vi.setSystemTime(new Date('2026-10-20T04:00:00Z'));

    const cardRes = await h.request('/accounts', {
      method: 'POST',
      user: USER1,
      body: {
        name: '校準預覽測試卡',
        type: 'credit_card',
        balance: 0,
        unbilled: 0,
        credit_limit: 100000,
        statement_day: 15,
        payment_due_day: 28,
        is_joint: 0,
      },
    });
    expect(cardRes.status).toBe(201);
    const cardId = cardRes.json.data.id as string;

    // 1. 歷史未結且未勾選延期（date <= 2026-09-15）-> 校準時會自動歸入已出帳
    const txPriorRes = await h.request('/transactions', {
      method: 'POST',
      user: USER1,
      body: {
        account_id: cardId,
        type: 'expense',
        category: '餐飲',
        amount: 500,
        note: '歷史未結早餐',
        date: '2026-09-10',
        is_shared: 0,
        defer_to_next_statement: 0,
      },
    });
    expect(txPriorRes.status).toBe(201);

    // 2. 上期延至下期（date <= 2026-09-15, defer = 1）-> 維持未出帳
    const txDeferredRes = await h.request('/transactions', {
      method: 'POST',
      user: USER1,
      body: {
        account_id: cardId,
        type: 'expense',
        category: '購物',
        amount: 1200,
        note: '延至下期網購',
        date: '2026-09-12',
        is_shared: 0,
        defer_to_next_statement: 1,
      },
    });
    expect(txDeferredRes.status).toBe(201);

    // 3. 當期公帳待報銷
    const txSharedRes = await h.request('/transactions', {
      method: 'POST',
      user: USER1,
      body: {
        account_id: cardId,
        type: 'expense',
        category: '日用',
        amount: 800,
        note: '家庭採買',
        date: '2026-10-16',
        is_shared: 1,
      },
    });
    expect(txSharedRes.status).toBe(201);

    // 4. 當期公帳已報銷（模擬已填寫 reimbursement_id）-> ADR-0029 轉列個人私帳
    const txReimbursedRes = await h.request('/transactions', {
      method: 'POST',
      user: USER1,
      body: {
        account_id: cardId,
        type: 'expense',
        category: '餐飲',
        amount: 300,
        note: '已報銷聚餐',
        date: '2026-10-17',
        is_shared: 1,
      },
    });
    expect(txReimbursedRes.status).toBe(201);
    const txReimbursedId = txReimbursedRes.json.data.id as string;
    await h.db.prepare(`UPDATE transactions SET reimbursement_id = 'reimb_test_1' WHERE id = ?`).bind(txReimbursedId).run();

    // 5. 當期公帳刷退 -> 折抵公帳待報銷
    const txRefundRes = await h.request('/transactions', {
      method: 'POST',
      user: USER1,
      body: {
        account_id: cardId,
        type: 'income',
        category: '日用',
        amount: 200,
        note: '採買部分刷退',
        date: '2026-10-18',
        is_shared: 1,
      },
    });
    expect(txRefundRes.status).toBe(201);

    // 故意製造帳面漂移（accounts.unbilled 與實際不同）
    await h.db.prepare(`UPDATE accounts SET unbilled = 9999 WHERE id = ?`).bind(cardId).run();

    // 呼叫唯讀預覽 API
    const previewRes = await h.request(`/accounts/${cardId}/reconcile-preview`, {
      method: 'GET',
      user: USER1,
    });
    expect(previewRes.status).toBe(200);
    const p = previewRes.json.data;

    expect(p.hasStatementDay).toBe(true);
    expect(p.prevStatementDate).toBe('2026-09-15');
    expect(p.currentUnbilled).toBe(9999);
    // 校準後維持未出帳：1200 (延至下期私帳) + 800 (公帳待報銷) + 300 (公帳已報銷) - 200 (公帳刷退) = 2100
    expect(p.projectedUnbilled).toBe(2100);
    expect(p.unbilledDiff).toBe(2100 - 9999);
    expect(p.totalExpense).toBe(2300);
    expect(p.totalRefund).toBe(200);
    expect(p.expenseCount).toBe(3);
    expect(p.refundCount).toBe(1);
    expect(p.deferredCount).toBe(1);
    // ADR-0029：公帳待報銷 800 - 公帳刷退 200 = 600；個人私帳 = 2100 - 600 = 1500（含 1 筆已報銷公帳）
    expect(p.unbilledSharedDebt).toBe(600);
    expect(p.unbilledPersonalDebt).toBe(1500);
    expect(p.reimbursedSharedCount).toBe(1);
    // ADR-0043：歷史未結 500 將於校準時歸入已出帳
    expect(p.priorSettleCount).toBe(1);
    expect(p.priorSettleNet).toBe(500);
    expect(p.priorToSettleTransactions).toHaveLength(1);
    expect(p.priorToSettleTransactions[0].note).toBe('歷史未結早餐');
    expect(p.unbilledTransactions).toHaveLength(4);
    expect(p.currentBalance).toBe(0);
    expect(p.projectedBalance).toBe(500);
    expect(p.balanceDiff).toBe(500);
    expect(p.hasChanges).toBe(true);

    // 確認預覽 API 為純唯讀（資料庫完全未被修改）
    const cardBefore = await h.db.prepare('SELECT balance, unbilled FROM accounts WHERE id = ?').bind(cardId).first<{ balance: number; unbilled: number }>();
    expect(cardBefore?.unbilled).toBe(9999);
    expect(cardBefore?.balance).toBe(0);

    // 正式執行 POST /reconcile
    const reconcileRes = await h.request(`/accounts/${cardId}/reconcile`, {
      method: 'POST',
      user: USER1,
    });
    expect(reconcileRes.status).toBe(200);
    expect(reconcileRes.json.data.unbilled).toBe(p.projectedUnbilled);
    expect(reconcileRes.json.data.balance).toBe(p.projectedBalance);

    // 再次呼叫預覽 API 應顯示帳目一致、無差額
    const previewAfterRes = await h.request(`/accounts/${cardId}/reconcile-preview`, {
      method: 'GET',
      user: USER1,
    });
    expect(previewAfterRes.status).toBe(200);
    const pAfter = previewAfterRes.json.data;
    expect(pAfter.hasChanges).toBe(false);
    expect(pAfter.unbilledDiff).toBe(0);
    expect(pAfter.balanceDiff).toBe(0);
    expect(pAfter.priorSettleCount).toBe(0);
    expect(pAfter.unbilledTransactions).toHaveLength(4);
  });

  it('supports cards without statement_day and blocks other household members on personal cards (403)', async () => {
    vi.setSystemTime(new Date('2026-10-20T04:00:00Z'));

    const cardRes = await h.request('/accounts', {
      method: 'POST',
      user: USER1,
      body: {
        name: '無結帳日私卡',
        type: 'credit_card',
        balance: 0,
        unbilled: 0,
        credit_limit: 50000,
        statement_day: null,
        payment_due_day: null,
        is_joint: 0,
      },
    });
    expect(cardRes.status).toBe(201);
    const cardId = cardRes.json.data.id as string;

    const txRes = await h.request('/transactions', {
      method: 'POST',
      user: USER1,
      body: {
        account_id: cardId,
        type: 'expense',
        category: '交通',
        amount: 350,
        note: '高鐵票',
        date: '2026-08-01',
        is_shared: 0,
      },
    });
    expect(txRes.status).toBe(201);

    // 持卡人本人查詢應成功，不顯示結帳週期條，也不歸類為歷史待歸入
    const previewRes = await h.request(`/accounts/${cardId}/reconcile-preview`, {
      method: 'GET',
      user: USER1,
    });
    expect(previewRes.status).toBe(200);
    const p = previewRes.json.data;
    expect(p.hasStatementDay).toBe(false);
    expect(p.prevStatementDate).toBeNull();
    expect(p.priorSettleCount).toBe(0);
    expect(p.priorToSettleTransactions).toHaveLength(0);
    expect(p.unbilledTransactions).toHaveLength(1);
    expect(p.projectedUnbilled).toBe(350);

    // 他人嘗試存取個人私卡應回傳 403
    const forbiddenRes = await h.request(`/accounts/${cardId}/reconcile-preview`, {
      method: 'GET',
      user: USER2,
    });
    expect(forbiddenRes.status).toBe(403);
  });
});
