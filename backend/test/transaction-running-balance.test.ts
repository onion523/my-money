import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, USER1, USER2, type Harness } from './harness';

/** #262 / #263：收支明細當下帳戶餘額（即時動態反推、篩選／分頁一致、信用卡與伴侶私帳脫敏） */
describe('transaction running balance (#262)', () => {
  let h: Harness;
  let u1BankId: string;
  let u1CardId: string;
  let u2CashId: string;
  let jointBankId: string;

  beforeAll(async () => {
    h = await createHarness();
    // 建立乾淨獨立帳戶以便驗證精準數字
    u1BankId = 'acc_rb_u1_bank';
    u1CardId = 'acc_rb_u1_card';
    u2CashId = 'acc_rb_u2_cash';
    jointBankId = 'acc_rb_joint_bank';

    await h.db.batch([
      h.db.prepare("INSERT INTO accounts (id, user_id, name, type, balance, is_joint) VALUES (?, ?, 'RB測試活存', 'bank', 1000, 0)").bind(u1BankId, USER1),
      h.db.prepare("INSERT INTO accounts (id, user_id, name, type, balance, unbilled, is_joint) VALUES (?, ?, 'RB測試卡', 'credit_card', 0, 0, 0)").bind(u1CardId, USER1),
      h.db.prepare("INSERT INTO accounts (id, user_id, name, type, balance, is_joint) VALUES (?, ?, 'Bob私帳現金', 'cash', 5000, 0)").bind(u2CashId, USER2),
      h.db.prepare("INSERT INTO accounts (id, user_id, name, type, balance, is_joint) VALUES (?, ?, 'RB共同基金', 'bank', 2000, 1)").bind(jointBankId, USER1),
    ]);
  });

  afterAll(async () => {
    await h.dispose();
  });

  it('back-calculates exact running balance across timeline, category filter, and cursor pagination', async () => {
    // 期初 1000 -> 06-01 支出 100 (900) -> 06-02 收入 500 (1400) -> 06-03 支出 200 (1200)
    const r1 = await h.request('/transactions', {
      method: 'POST',
      user: USER1,
      body: { account_id: u1BankId, type: 'expense', category: '餐飲', amount: 100, note: 't1', date: '2026-06-01', is_shared: 0 },
    });
    const r2 = await h.request('/transactions', {
      method: 'POST',
      user: USER1,
      body: { account_id: u1BankId, type: 'income', category: '薪資', amount: 500, note: 't2', date: '2026-06-02', is_shared: 0 },
    });
    const r3 = await h.request('/transactions', {
      method: 'POST',
      user: USER1,
      body: { account_id: u1BankId, type: 'expense', category: '餐飲', amount: 200, note: 't3', date: '2026-06-03', is_shared: 0 },
    });
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect(r3.status).toBe(201);

    const listRes = await h.request(`/transactions?account_id=${u1BankId}&scope=personal`, { user: USER1 });
    expect(listRes.status).toBe(200);
    const items = listRes.json.data as any[];
    expect(items.map(i => ({ note: i.note, bal: i.account_balance_after }))).toEqual([
      { note: 't3', bal: 1200 },
      { note: 't2', bal: 1400 },
      { note: 't1', bal: 900 },
    ]);

    // 篩選分類「餐飲」時，t2 不在回傳清單內，但 t1 的當下餘額仍須精準等於 900（不可失真成 1000）
    const filteredRes = await h.request(`/transactions?account_id=${u1BankId}&scope=personal&category=${encodeURIComponent('餐飲')}`, { user: USER1 });
    expect(filteredRes.status).toBe(200);
    const filtered = filteredRes.json.data as any[];
    expect(filtered.map(i => ({ note: i.note, bal: i.account_balance_after }))).toEqual([
      { note: 't3', bal: 1200 },
      { note: 't1', bal: 900 },
    ]);

    // Cursor 分頁（limit=2）第二頁的 t1 仍須為 900
    const page1 = await h.request(`/transactions?account_id=${u1BankId}&scope=personal&limit=2`, { user: USER1 });
    expect(page1.json.next_cursor).toBeTruthy();
    const page2 = await h.request(`/transactions?account_id=${u1BankId}&scope=personal&limit=2&cursor=${page1.json.next_cursor}`, { user: USER1 });
    expect((page2.json.data as any[]).map(i => ({ note: i.note, bal: i.account_balance_after }))).toEqual([
      { note: 't1', bal: 900 },
    ]);
  });

  it('returns null for credit card transactions', async () => {
    const cr = await h.request('/transactions', {
      method: 'POST',
      user: USER1,
      body: { account_id: u1CardId, type: 'expense', category: '購物', amount: 300, note: 'card1', date: '2026-06-05', is_shared: 0 },
    });
    expect(cr.status).toBe(201);

    const listRes = await h.request(`/transactions?account_id=${u1CardId}&scope=personal`, { user: USER1 });
    expect(listRes.status).toBe(200);
    expect(listRes.json.data[0].account_balance_after).toBeNull();
  });

  it('masks partner personal account balance on shared advances while showing joint account balance to both members', async () => {
    // Bob (USER2) 用個人現金代墊公帳 400（餘額 5000 -> 4600）
    const advRes = await h.request('/transactions', {
      method: 'POST',
      user: USER2,
      body: { account_id: u2CashId, type: 'expense', category: '餐飲', amount: 400, note: 'bob_adv', date: '2026-06-06', is_shared: 1 },
    });
    expect(advRes.status).toBe(201);

    // Alice (USER1) 用共同基金支出公帳 350（餘額 2000 -> 1650）
    const jointRes = await h.request('/transactions', {
      method: 'POST',
      user: USER1,
      body: { account_id: jointBankId, type: 'expense', category: '生活', amount: 350, note: 'joint_exp', date: '2026-06-07', is_shared: 1 },
    });
    expect(jointRes.status).toBe(201);

    // Alice 看公帳：看不到 Bob 私帳現金餘額 (null)，但看得到共同基金餘額 (1650)
    const aliceView = await h.request('/transactions?scope=household&from=2026-06-06&to=2026-06-07', { user: USER1 });
    const aliceBobAdv = (aliceView.json.data as any[]).find(x => x.note === 'bob_adv');
    const aliceJoint = (aliceView.json.data as any[]).find(x => x.note === 'joint_exp');
    expect(aliceBobAdv.account_balance_after).toBeNull();
    expect(aliceBobAdv._account_current_balance).toBeUndefined();
    expect(aliceJoint.account_balance_after).toBe(1650);

    // Bob 看公帳：看得到自己私帳現金餘額 (4600)，也看得到共同基金餘額 (1650)
    const bobView = await h.request('/transactions?scope=household&from=2026-06-06&to=2026-06-07', { user: USER2 });
    const bobOwnAdv = (bobView.json.data as any[]).find(x => x.note === 'bob_adv');
    const bobJoint = (bobView.json.data as any[]).find(x => x.note === 'joint_exp');
    expect(bobOwnAdv.account_balance_after).toBe(4600);
    expect(bobJoint.account_balance_after).toBe(1650);
  });
});
