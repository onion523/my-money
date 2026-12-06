import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, USER1, USER2, type Harness } from './harness';

/** #264 / #265：報銷沖帳真實淨額計入與反向繳回共同基金（雙向沖帳與對稱帳務平衡） */
describe('bidirectional reimbursement & advance return (#264)', () => {
  let h: Harness;
  let u2BankId: string;
  let jointBankId: string;

  beforeAll(async () => {
    h = await createHarness();
    u2BankId = 'acc_bi_u2_bank';
    jointBankId = 'acc_bi_joint_bank';

    await h.db.batch([
      h.db.prepare("INSERT INTO accounts (id, user_id, name, type, balance, is_joint) VALUES (?, ?, 'Bob個人活存', 'bank', 5000, 0)").bind(u2BankId, USER2),
      h.db.prepare("INSERT INTO accounts (id, user_id, name, type, balance, is_joint) VALUES (?, ?, '雙向測試共同基金', 'bank', 10000, 1)").bind(jointBankId, USER1),
    ]);
  });

  afterAll(async () => {
    await h.dispose();
  });

  it('supports returning net shared income surplus to joint fund with owner-only guard, zero fake surplus, and reversible deletion', async () => {
    // Bob (USER2) 代墊公帳支出 1000，並代收公帳理賠收入 25000（個人餘額 5000 - 1000 + 25000 = 29000）
    const expRes = await h.request('/transactions', {
      method: 'POST',
      user: USER2,
      body: { account_id: u2BankId, type: 'expense', category: '餐飲', amount: 1000, note: '代墊支出', date: '2026-06-10', is_shared: 1 },
    });
    const incRes = await h.request('/transactions', {
      method: 'POST',
      user: USER2,
      body: { account_id: u2BankId, type: 'income', category: '其他', amount: 25000, note: '學保理賠', date: '2026-06-11', is_shared: 1 },
    });
    expect(expRes.status).toBe(201);
    expect(incRes.status).toBe(201);
    const expId = expRes.json.data.id as string;
    const incId = incRes.json.data.id as string;

    // 1. Admin (USER1) 不可代為執行反向繳回（嚴守私帳主權）
    const forbiddenRes = await h.request('/households/reimburse', {
      method: 'POST',
      user: USER1,
      body: {
        target_user_id: USER2,
        from_account_id: u2BankId,
        to_account_id: jointBankId,
        amount: 24000,
        date: '2026-06-12',
        note: '管理員企圖動支伴侶私帳',
        advance_ids: [expId, incId],
        direction: 'return',
      },
    });
    expect(forbiddenRes.status).toBe(403);
    expect(forbiddenRes.json.error).toContain('本人操作');

    // 2. 餘額不足攔截（Bob 餘額 29000 < 30000）
    const insufficientRes = await h.request('/households/reimburse', {
      method: 'POST',
      user: USER2,
      body: {
        target_user_id: USER2,
        from_account_id: u2BankId,
        to_account_id: jointBankId,
        amount: 30000,
        date: '2026-06-12',
        advance_ids: [expId, incId],
        direction: 'return',
      },
    });
    expect(insufficientRes.status).toBe(400);
    expect(insufficientRes.json.error).toContain('個人帳戶餘額不足');

    // 3. Bob 本人執行反向繳回 24000 至共同基金
    const returnRes = await h.request('/households/reimburse', {
      method: 'POST',
      user: USER2,
      body: {
        target_user_id: USER2,
        from_account_id: u2BankId,
        to_account_id: jointBankId,
        amount: 24000,
        date: '2026-06-12',
        note: '繳回學保理賠淨額',
        advance_ids: [expId, incId],
        direction: 'return',
      },
    });
    expect(returnRes.status).toBe(200);
    expect(returnRes.json.data.direction).toBe('return');
    expect(returnRes.json.data.from_balance).toBe(5000);
    expect(returnRes.json.data.to_balance).toBe(34000);

    // 4. 驗證 GET /households/advances：兩筆已移出待報銷、溢撥預收為 0、報銷紀錄帶 direction='return'
    const advRes = await h.request('/households/advances', { user: USER2 });
    expect(advRes.status).toBe(200);
    const bobAdv = (advRes.json.data as any[]).find(a => a.user_id === USER2);
    expect(bobAdv.advance_items.some((it: any) => it.id === expId || it.id === incId)).toBe(false);
    expect(bobAdv.unlinked_reimbursed).toBe(0);

    const returnItem = bobAdv.reimbursement_items.find((r: any) => r.direction === 'return' && Number(r.amount) === 24000);
    expect(returnItem).toBeTruthy();
    expect(returnItem.type).toBe('expense');

    // 5. 刪除該筆成對反向繳回紀錄：雙邊帳戶餘額完整回滾，且兩筆明細退回待報銷
    const delRes = await h.request(`/transactions/${returnItem.id}`, {
      method: 'DELETE',
      user: USER2,
    });
    expect(delRes.status).toBe(200);

    const [u2AccAfter, jointAccAfter, advAfterDel] = await Promise.all([
      h.db.prepare('SELECT balance FROM accounts WHERE id = ?').bind(u2BankId).first<{ balance: number }>(),
      h.db.prepare('SELECT balance FROM accounts WHERE id = ?').bind(jointBankId).first<{ balance: number }>(),
      h.request('/households/advances', { user: USER2 }),
    ]);
    expect(u2AccAfter?.balance).toBe(29000);
    expect(jointAccAfter?.balance).toBe(10000);

    const bobAfterDel = (advAfterDel.json.data as any[]).find(a => a.user_id === USER2);
    expect(bobAfterDel.advance_items.some((it: any) => it.id === expId)).toBe(true);
    expect(bobAfterDel.advance_items.some((it: any) => it.id === incId)).toBe(true);
  });
});
