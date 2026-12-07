import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, USER1, USER2, type Harness } from './harness';

describe('Quick Entry Presets API (ADR-0049, #266, #267)', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
  });

  afterAll(async () => {
    await h.dispose();
  });

  it('supports CRUD, optional amount/account, reorder, per-user private isolation, and account deletion fallback', async () => {
    // Seed a personal account for USER1 and a personal account for USER2
    const acc1Res = await h.request('/accounts', {
      method: 'POST',
      user: USER1,
      body: { name: 'USER1 現金錢包', type: 'cash', balance: 5000, is_joint: 0 },
    });
    expect(acc1Res.status).toBe(201);
    const acc1Id = acc1Res.json.data.id as string;

    const acc2Res = await h.request('/accounts', {
      method: 'POST',
      user: USER2,
      body: { name: 'USER2 私密銀行', type: 'bank', balance: 8000, is_joint: 0 },
    });
    expect(acc2Res.status).toBe(201);
    const acc2Id = acc2Res.json.data.id as string;

    // 1. Create preset with fixed amount and bound account (is_shared = 1)
    const create1 = await h.request('/quick-presets', {
      method: 'POST',
      user: USER1,
      body: {
        name: '早餐咖啡',
        type: 'expense',
        category: '餐飲',
        amount: 65,
        note: '超商美式',
        is_shared: 1,
        account_id: acc1Id,
      },
    });
    expect(create1.status).toBe(201);
    expect(create1.json.data.name).toBe('早餐咖啡');
    expect(create1.json.data.amount).toBe(65);
    expect(create1.json.data.account_id).toBe(acc1Id);
    expect(create1.json.data.account_name).toBe('USER1 現金錢包');
    expect(create1.json.data.is_shared).toBe(1);
    const preset1Id = create1.json.data.id as string;

    // 2. Create preset with optional amount = null and account_id = null
    const create2 = await h.request('/quick-presets', {
      method: 'POST',
      user: USER1,
      body: {
        name: '超市採買',
        type: 'expense',
        category: '日用品',
        amount: null,
        note: '',
        is_shared: 1,
        account_id: null,
      },
    });
    expect(create2.status).toBe(201);
    expect(create2.json.data.amount).toBeNull();
    expect(create2.json.data.account_id).toBeNull();
    expect(create2.json.data.account_name).toBeNull();
    const preset2Id = create2.json.data.id as string;

    // 3. Validation: cannot bind partner's private account, cannot use invalid amount or empty name
    const badAcc = await h.request('/quick-presets', {
      method: 'POST',
      user: USER1,
      body: {
        name: '偷綁伴侶帳戶',
        type: 'expense',
        category: '餐飲',
        is_shared: 0,
        account_id: acc2Id,
      },
    });
    expect(badAcc.status).toBe(400);

    const badAmount = await h.request('/quick-presets', {
      method: 'POST',
      user: USER1,
      body: {
        name: '無效金額',
        type: 'expense',
        category: '餐飲',
        amount: -10,
        is_shared: 0,
      },
    });
    expect(badAmount.status).toBe(400);

    // 4. Strict per-user private isolation: USER2 sees 0 presets even though USER1 has is_shared = 1 presets
    const user2List = await h.request('/quick-presets', { user: USER2 });
    expect(user2List.status).toBe(200);
    expect(user2List.json.data).toHaveLength(0);

    const user2Edit = await h.request(`/quick-presets/${preset1Id}`, {
      method: 'PUT',
      user: USER2,
      body: { name: '篡改' },
    });
    expect(user2Edit.status).toBe(404);

    const user2Delete = await h.request(`/quick-presets/${preset1Id}`, {
      method: 'DELETE',
      user: USER2,
    });
    expect(user2Delete.status).toBe(404);

    // 5. Reorder presets for USER1
    const reorder = await h.request('/quick-presets/reorder', {
      method: 'PUT',
      user: USER1,
      body: { ids: [preset2Id, preset1Id] },
    });
    expect(reorder.status).toBe(200);

    const listAfterReorder = await h.request('/quick-presets', { user: USER1 });
    expect(listAfterReorder.status).toBe(200);
    expect(listAfterReorder.json.data.map((p: any) => p.id)).toEqual([preset2Id, preset1Id]);

    // 6. Edit preset: switch to income, set amount
    const update2 = await h.request(`/quick-presets/${preset2Id}`, {
      method: 'PUT',
      user: USER1,
      body: {
        name: '發票中獎',
        type: 'income',
        category: '其他收入',
        amount: 200,
        is_shared: 0,
      },
    });
    expect(update2.status).toBe(200);
    expect(update2.json.data.type).toBe('income');
    expect(update2.json.data.amount).toBe(200);
    expect(update2.json.data.is_shared).toBe(0);

    // 7. Deleting bound account cleanly degrades account_id / account_name to null
    const delAcc1 = await h.request(`/accounts/${acc1Id}`, {
      method: 'DELETE',
      user: USER1,
    });
    expect(delAcc1.status).toBe(200);

    const listAfterAccDel = await h.request('/quick-presets', { user: USER1 });
    expect(listAfterAccDel.status).toBe(200);
    const p1After = listAfterAccDel.json.data.find((p: any) => p.id === preset1Id);
    expect(p1After).toBeDefined();
    expect(p1After.account_id).toBeNull();
    expect(p1After.account_name).toBeNull();

    // 8. Delete preset
    const delPreset = await h.request(`/quick-presets/${preset1Id}`, {
      method: 'DELETE',
      user: USER1,
    });
    expect(delPreset.status).toBe(200);

    const listFinal = await h.request('/quick-presets', { user: USER1 });
    expect(listFinal.json.data.map((p: any) => p.id)).toEqual([preset2Id]);
  });
});
