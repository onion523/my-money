import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, USER1, USER2, type Harness } from './harness';

/** #260 / #261：家庭公用帳戶禁止記錄私帳防線（API + Bot 雙層防呆） */
describe('joint account personal-expense guard (#260)', () => {
  let h: Harness;
  let jointBankId: string;
  let personalBankId: string;

  beforeAll(async () => {
    h = await createHarness();
    const jointAcc = await h.db
      .prepare("SELECT id FROM accounts WHERE is_joint = 1 AND type = 'bank' LIMIT 1")
      .first<{ id: string }>();
    const personalAcc = await h.db
      .prepare("SELECT id FROM accounts WHERE user_id = ? AND is_joint = 0 AND type = 'bank' LIMIT 1")
      .bind(USER1)
      .first<{ id: string }>();
    expect(jointAcc?.id).toBeTruthy();
    expect(personalAcc?.id).toBeTruthy();
    jointBankId = jointAcc!.id;
    personalBankId = personalAcc!.id;
  });

  afterAll(async () => {
    await h.dispose();
  });

  it('POST /transactions rejects is_shared = 0 on joint account (HTTP 400)', async () => {
    const before = await h.db.prepare('SELECT balance FROM accounts WHERE id = ?').bind(jointBankId).first<{ balance: number }>();

    const res = await h.request('/transactions', {
      method: 'POST',
      user: USER2,
      body: {
        account_id: jointBankId,
        type: 'expense',
        category: '餐飲',
        amount: 44,
        note: '誤記私帳在共同基金',
        date: '2026-06-12',
        is_shared: 0,
      },
    });

    expect(res.status).toBe(400);
    expect(res.json.success).toBe(false);
    expect(res.json.error).toContain('家庭公用帳戶禁止記錄為私帳');

    const after = await h.db.prepare('SELECT balance FROM accounts WHERE id = ?').bind(jointBankId).first<{ balance: number }>();
    expect(after?.balance).toBe(before?.balance);
  });

  it('PUT /transactions/:id rejects switching joint-account tx to personal or moving personal tx to joint account', async () => {
    const createShared = await h.request('/transactions', {
      method: 'POST',
      user: USER1,
      body: {
        account_id: jointBankId,
        type: 'expense',
        category: '餐飲',
        amount: 120,
        note: '正常公帳',
        date: '2026-06-12',
        is_shared: 1,
      },
    });
    expect(createShared.status).toBe(201);
    const sharedTxId = createShared.json.data.id as string;

    const switchToPersonal = await h.request(`/transactions/${sharedTxId}`, {
      method: 'PUT',
      user: USER1,
      body: {
        account_id: jointBankId,
        type: 'expense',
        category: '餐飲',
        amount: 120,
        note: '改私帳',
        date: '2026-06-12',
        is_shared: 0,
      },
    });
    expect(switchToPersonal.status).toBe(400);
    expect(switchToPersonal.json.error).toContain('家庭公用帳戶禁止記錄為私帳');

    const createPersonal = await h.request('/transactions', {
      method: 'POST',
      user: USER1,
      body: {
        account_id: personalBankId,
        type: 'expense',
        category: '餐飲',
        amount: 88,
        note: '正常私帳',
        date: '2026-06-12',
        is_shared: 0,
      },
    });
    expect(createPersonal.status).toBe(201);
    const personalTxId = createPersonal.json.data.id as string;

    const moveToJoint = await h.request(`/transactions/${personalTxId}`, {
      method: 'PUT',
      user: USER1,
      body: {
        account_id: jointBankId,
        type: 'expense',
        category: '餐飲',
        amount: 88,
        note: '移至公用帳戶',
        date: '2026-06-12',
        is_shared: 0,
      },
    });
    expect(moveToJoint.status).toBe(400);
    expect(moveToJoint.json.error).toContain('家庭公用帳戶禁止記錄為私帳');
  });

  it('POST /recurring and PUT /recurring/:id reject is_shared = 0 on joint account', async () => {
    const createRes = await h.request('/recurring', {
      method: 'POST',
      user: USER1,
      body: {
        name: '私帳週期誤選共同基金',
        type: 'expense',
        amount: 500,
        cycle: 'monthly',
        day_of_cycle: 10,
        account_id: jointBankId,
        is_shared: 0,
      },
    });
    expect(createRes.status).toBe(400);
    expect(createRes.json.error).toContain('家庭公用帳戶禁止設定為私帳週期項目');

    const okRes = await h.request('/recurring', {
      method: 'POST',
      user: USER1,
      body: {
        name: '公帳週期正常',
        type: 'expense',
        amount: 500,
        cycle: 'monthly',
        day_of_cycle: 10,
        account_id: jointBankId,
        is_shared: 1,
      },
    });
    expect(okRes.status).toBe(201);
    const recId = okRes.json.data.id as string;

    const putRes = await h.request(`/recurring/${recId}`, {
      method: 'PUT',
      user: USER1,
      body: {
        name: '公帳週期改私帳',
        type: 'expense',
        amount: 500,
        cycle: 'monthly',
        day_of_cycle: 10,
        account_id: jointBankId,
        is_shared: 0,
      },
    });
    expect(putRes.status).toBe(400);
    expect(putRes.json.error).toContain('家庭公用帳戶禁止設定為私帳週期項目');
  });

  it('Bot rejects personal expense explicitly targeting a joint account without deducting joint balance', async () => {
    const jointAcc = await h.db
      .prepare('SELECT id, name, balance FROM accounts WHERE id = ?')
      .bind(jointBankId)
      .first<{ id: string; name: string; balance: number }>();

    const res = await h.request('/bot/test-simulate', {
      method: 'POST',
      user: USER1,
      body: {
        text: `私帳 早餐 44 ${jointAcc!.name}`,
        platform: 'line',
      },
    });

    expect(res.status).toBe(200);
    expect(res.json.data.reply).toContain('禁止記錄為私帳');

    const after = await h.db.prepare('SELECT balance FROM accounts WHERE id = ?').bind(jointBankId).first<{ balance: number }>();
    expect(after?.balance).toBe(jointAcc?.balance);
  });
});
