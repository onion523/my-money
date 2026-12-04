import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, USER1, USER2, type Harness } from './harness';

/** #257 / #258：訊息型成功回應統一包含 data.message 與外層 message */
describe('message-only success API envelope (#257)', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
  });

  afterAll(async () => {
    await h.dispose();
  });

  it('POST /households/advances/:id/unlink returns data.message and unlinks advance', async () => {
    const acc = await h.db
      .prepare('SELECT id FROM accounts WHERE user_id = ? AND is_joint = 0 LIMIT 1')
      .bind(USER1)
      .first<{ id: string }>();
    expect(acc?.id).toBeTruthy();

    const txId = 'tx_unlink_envelope_test';
    await h.db
      .prepare(
        `INSERT INTO transactions (id, user_id, account_id, type, category, amount, note, date, is_shared, reimbursement_id)
         VALUES (?, ?, ?, 'expense', '餐飲', 250, '測試退回', '2026-06-10', 1, 'EXTERNAL_SETTLED')`
      )
      .bind(txId, USER1, acc!.id)
      .run();

    const res = await h.request(`/households/advances/${txId}/unlink`, {
      method: 'POST',
      user: USER1,
    });
    expect(res.status).toBe(200);
    expect(res.json.success).toBe(true);
    expect(res.json.data).toEqual({ message: '已成功解除報銷，該筆明細已退回待報銷清單' });
    expect(res.json.message).toBe('已成功解除報銷，該筆明細已退回待報銷清單');

    const row = await h.db
      .prepare('SELECT reimbursement_id FROM transactions WHERE id = ?')
      .bind(txId)
      .first<{ reimbursement_id: string | null }>();
    expect(row?.reimbursement_id).toBeNull();
  });

  it('DELETE /bot/bindings/:id returns data.message and outer message', async () => {
    const res = await h.request('/bot/bindings/nonexistent_binding', {
      method: 'DELETE',
      user: USER1,
    });
    expect(res.status).toBe(200);
    expect(res.json.success).toBe(true);
    expect(res.json.data).toEqual({ message: '已解除綁定' });
    expect(res.json.message).toBe('已解除綁定');
  });

  it('DELETE /households/members/:id and DELETE /households/leave return data.message', async () => {
    const removeRes = await h.request(`/households/members/${USER2}`, {
      method: 'DELETE',
      user: USER1,
    });
    expect(removeRes.status).toBe(200);
    expect(removeRes.json.success).toBe(true);
    expect(removeRes.json.data).toEqual({ message: '已移除成員' });
    expect(removeRes.json.message).toBe('已移除成員');

    const leaveRes = await h.request('/households/leave', {
      method: 'DELETE',
      user: USER1,
    });
    expect(leaveRes.status).toBe(200);
    expect(leaveRes.json.success).toBe(true);
    expect(leaveRes.json.data).toEqual({ message: '已離開家庭群組' });
    expect(leaveRes.json.message).toBe('已離開家庭群組');
  });

  it('DELETE /auth/account returns data.message and outer message', async () => {
    const res = await h.request('/auth/account', {
      method: 'DELETE',
      user: USER2,
    });
    expect(res.status).toBe(200);
    expect(res.json.success).toBe(true);
    expect(res.json.data).toEqual({ message: '帳號及其所有個人資料已全數刪除' });
    expect(res.json.message).toBe('帳號及其所有個人資料已全數刪除');
  });
});
