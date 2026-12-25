import { getTaipeiDateString } from '../utils/date';
import { Hono } from 'hono';
import { Env, Household, HouseholdMember } from '../types';
import { authMiddleware, generateId } from '../middleware/jwt';
import { ensureAccountsSchema } from './accounts';

type Vars = { userId: string; userEmail: string; userName: string };
const households = new Hono<{ Bindings: Env; Variables: Vars }>();
households.use('*', authMiddleware);

export async function getUserHousehold(db: D1Database, userId: string): Promise<{ household: Household | null; memberUserIds: string[]; myRole: 'admin' | 'member' | null }> {
  const rows = await db.prepare(`
    SELECT
      hm.user_id,
      hm.role,
      h.id as h_id,
      h.name as h_name,
      h.created_by as h_created_by,
      h.created_at as h_created_at
    FROM household_members hm
    LEFT JOIN households h ON hm.household_id = h.id
    WHERE hm.household_id = (SELECT household_id FROM household_members WHERE user_id = ? LIMIT 1)
  `).bind(userId).all<{
    user_id: string;
    role: 'admin' | 'member';
    h_id: string | null;
    h_name: string | null;
    h_created_by: string | null;
    h_created_at: string | null;
  }>();

  const list = rows.results || [];
  if (list.length === 0) {
    return { household: null, memberUserIds: [userId], myRole: null };
  }

  const memberUserIds = list.map(m => m.user_id);
  if (!memberUserIds.includes(userId)) memberUserIds.push(userId);

  const myRow = list.find(m => m.user_id === userId);
  const first = list[0];
  const household: Household | null = first.h_id
    ? {
        id: first.h_id,
        name: first.h_name || '',
        created_by: first.h_created_by || '',
        created_at: first.h_created_at || '',
      }
    : null;

  return { household, memberUserIds, myRole: myRow?.role || 'member' };
}

// GET /households/current
households.get('/current', async (c) => {
  const userId = c.get('userId');
  const { household, myRole } = await getUserHousehold(c.env.DB, userId);
  if (!household) {
    return c.json({ success: true, data: { household: null, members: [], myRole: null } });
  }

  const [membersResult, invResult] = await c.env.DB.batch([
    c.env.DB.prepare(`
      SELECT hm.id, hm.household_id, hm.user_id, hm.role, hm.joined_at, u.name, u.email
      FROM household_members hm
      JOIN users u ON hm.user_id = u.id
      WHERE hm.household_id = ?
      ORDER BY hm.role DESC, hm.joined_at ASC
    `).bind(household.id),
    c.env.DB.prepare(`
      SELECT code, expires_at FROM household_invitations
      WHERE household_id = ? AND expires_at > datetime('now')
      ORDER BY created_at DESC LIMIT 1
    `).bind(household.id),
  ]);

  const inv = ((invResult.results || [])[0] as { code: string; expires_at: string } | undefined) || null;

  return c.json({
    success: true,
    data: {
      household,
      members: membersResult.results,
      myRole: myRole || 'member',
      activeInvitation: inv,
    }
  });
});

// POST /households (Create household)
households.post('/', async (c) => {
  const userId = c.get('userId');
  const { name } = await c.req.json();
  if (!name || !name.trim()) return c.json({ success: false, error: '請輸入家庭名稱' }, 400);

  // Check if user already in a household
  const existing = await c.env.DB.prepare('SELECT id FROM household_members WHERE user_id = ?').bind(userId).first();
  if (existing) return c.json({ success: false, error: '你已經在一個家庭群組中，請先退出目前家庭' }, 400);

  const householdId = generateId();
  const memberId = generateId();

  await c.env.DB.batch([
    c.env.DB.prepare('INSERT INTO households (id, name, created_by) VALUES (?, ?, ?)')
      .bind(householdId, name.trim(), userId),
    c.env.DB.prepare('INSERT INTO household_members (id, household_id, user_id, role) VALUES (?, ?, ?, ?)')
      .bind(memberId, householdId, userId, 'admin'),
  ]);

  return c.json({
    success: true,
    data: { id: householdId, name: name.trim(), role: 'admin' }
  }, 201);
});

// POST /households/invite (Generate invite code)
households.post('/invite', async (c) => {
  const userId = c.get('userId');
  const { household, myRole } = await getUserHousehold(c.env.DB, userId);
  if (!household) return c.json({ success: false, error: '尚未建立或加入家庭群組' }, 400);
  if (myRole !== 'admin') {
    return c.json({ success: false, error: '權限不足：只有家庭管理員可以生成邀請碼' }, 403);
  }

  // Generate 6-char random alphanumeric code
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = 'FAM-';
  for (let i = 0; i < 4; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }

  const id = generateId();
  // 7 days expiry
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

  await c.env.DB.prepare(`
    INSERT INTO household_invitations (id, household_id, code, inviter_id, expires_at)
    VALUES (?, ?, ?, ?, ?)
  `).bind(id, household.id, code, userId, expiresAt).run();

  return c.json({ success: true, data: { code, expires_at: expiresAt } });
});

// POST /households/join (Join with invite code)
households.post('/join', async (c) => {
  const userId = c.get('userId');
  const { code } = await c.req.json();
  if (!code || !code.trim()) return c.json({ success: false, error: '請輸入邀請碼' }, 400);

  const cleanCode = code.trim().toUpperCase();

  // Check if user already in a household
  const existing = await c.env.DB.prepare('SELECT id FROM household_members WHERE user_id = ?').bind(userId).first();
  if (existing) return c.json({ success: false, error: '你已經加入家庭群組，無法重複加入' }, 400);

  // Validate invitation
  const inv = await c.env.DB.prepare(`
    SELECT * FROM household_invitations
    WHERE UPPER(code) = ? AND expires_at > datetime('now')
  `).bind(cleanCode).first<{ id: string; household_id: string }>();

  if (!inv) return c.json({ success: false, error: '邀請碼無效或已過期' }, 404);

  const household = await c.env.DB.prepare('SELECT * FROM households WHERE id = ?').bind(inv.household_id).first<Household>();
  if (!household) return c.json({ success: false, error: '家庭群組不存在' }, 404);

  const memberId = generateId();
  await c.env.DB.prepare('INSERT INTO household_members (id, household_id, user_id, role) VALUES (?, ?, ?, ?)')
    .bind(memberId, household.id, userId, 'member').run();

  return c.json({ success: true, data: { household, role: 'member' } });
});

export async function handleHouseholdMemberDeparture(
  db: D1Database,
  userId: string
): Promise<{ leftHousehold: boolean }> {
  const member = await db.prepare('SELECT id, household_id, role FROM household_members WHERE user_id = ?')
    .bind(userId)
    .first<{ id: string; household_id: string; role: string }>();

  if (member) {
    const otherMembersRes = await db.prepare(`
      SELECT id, user_id, role
      FROM household_members
      WHERE household_id = ? AND user_id != ?
      ORDER BY CASE WHEN role = 'admin' THEN 0 ELSE 1 END, joined_at ASC
    `).bind(member.household_id, userId).all<{ id: string; user_id: string; role: string }>();

    const otherMembers = otherMembersRes.results || [];
    if (otherMembers.length === 0) {
      await db.batch([
        db.prepare('DELETE FROM household_members WHERE household_id = ?').bind(member.household_id),
        db.prepare('DELETE FROM household_invitations WHERE household_id = ?').bind(member.household_id),
        db.prepare('DELETE FROM households WHERE id = ?').bind(member.household_id),
      ]);
    } else {
      const successor = otherMembers[0];
      const stmts: D1PreparedStatement[] = [
        db.prepare("UPDATE household_members SET role = 'admin' WHERE id = ?").bind(successor.id),
        db.prepare('UPDATE households SET created_by = ? WHERE id = ? AND created_by = ?').bind(successor.user_id, member.household_id, userId),
        db.prepare('UPDATE household_invitations SET inviter_id = ? WHERE household_id = ? AND inviter_id = ?').bind(successor.user_id, member.household_id, userId),
        db.prepare('DELETE FROM household_members WHERE user_id = ?').bind(userId),
      ];
      await db.batch(stmts);
    }
    return { leftHousehold: true };
  }

  // Fallback: 若該使用者先前已離開家庭，但 households.created_by 仍指向該使用者，於刪除帳號前移交給現存成員
  const createdHouseholdsRes = await db.prepare('SELECT id FROM households WHERE created_by = ?')
    .bind(userId)
    .all<{ id: string }>();
  for (const hh of createdHouseholdsRes.results || []) {
    const nextMember = await db.prepare(`
      SELECT id, user_id
      FROM household_members
      WHERE household_id = ? AND user_id != ?
      ORDER BY CASE WHEN role = 'admin' THEN 0 ELSE 1 END, joined_at ASC
      LIMIT 1
    `).bind(hh.id, userId).first<{ id: string; user_id: string }>();
    if (nextMember) {
      await db.batch([
        db.prepare("UPDATE household_members SET role = 'admin' WHERE id = ?").bind(nextMember.id),
        db.prepare('UPDATE households SET created_by = ? WHERE id = ?').bind(nextMember.user_id, hh.id),
        db.prepare('UPDATE household_invitations SET inviter_id = ? WHERE household_id = ? AND inviter_id = ?').bind(nextMember.user_id, hh.id, userId),
      ]);
    } else {
      await db.batch([
        db.prepare('DELETE FROM household_invitations WHERE household_id = ?').bind(hh.id),
        db.prepare('DELETE FROM households WHERE id = ?').bind(hh.id),
      ]);
    }
  }

  return { leftHousehold: false };
}

// DELETE /households/leave
households.delete('/leave', async (c) => {
  const userId = c.get('userId');
  const { leftHousehold } = await handleHouseholdMemberDeparture(c.env.DB, userId);
  if (!leftHousehold) return c.json({ success: false, error: '你未加入任何家庭' }, 400);

  const message = '已離開家庭群組';
  return c.json({ success: true, data: { message }, message });
});

// DELETE /households/members/:targetUserId
households.delete('/members/:targetUserId', async (c) => {
  const userId = c.get('userId');
  const targetUserId = c.req.param('targetUserId');

  const myMember = await c.env.DB.prepare('SELECT * FROM household_members WHERE user_id = ?').bind(userId).first<{ household_id: string; role: string }>();
  if (!myMember || myMember.role !== 'admin') {
    return c.json({ success: false, error: '權限不足：只有家庭管理員可以移除成員' }, 403);
  }

  if (targetUserId === userId) {
    return c.json({ success: false, error: '請使用離開家庭群組功能' }, 400);
  }

  await c.env.DB.prepare('DELETE FROM household_members WHERE household_id = ? AND user_id = ?')
    .bind(myMember.household_id, targetUserId).run();

  const message = '已移除成員';
  return c.json({ success: true, data: { message }, message });
});


// GET /households/advances (家庭代墊款待報銷統計與明細 — 批次查詢聚合 + ADR-0051 已報銷歷史分頁)
households.get('/advances', async (c) => {
  await ensureAccountsSchema(c.env.DB);
  const userId = c.get('userId');
  const { household, memberUserIds } = await getUserHousehold(c.env.DB, userId);
  if (!household) return c.json({ success: true, data: [] });

  const rawLimit = c.req.query('history_limit');
  const rawOffset = c.req.query('history_offset');
  const historyLimit = Math.min(Math.max(parseInt(rawLimit || '50', 10) || 50, 1), 200);
  const historyOffset = Math.max(parseInt(rawOffset || '0', 10) || 0, 0);
  const rnStart = historyOffset + 1;
  const rnEnd = historyOffset + historyLimit;

  const placeholders = memberUserIds.map(() => '?').join(',');

  const [
    membersResult,
    unsettledTxsRes,
    advAggRes,
    reimbAggRes,
    settledPageRes,
    reimbPageRes,
    allReceivingAccounts,
  ] = await c.env.DB.batch([
    c.env.DB.prepare(`
      SELECT hm.user_id, u.name, u.email
      FROM household_members hm
      JOIN users u ON hm.user_id = u.id
      WHERE hm.household_id = ?
    `).bind(household.id),
    // 待報銷明細維持全量回傳以確保即時對帳 100% 精準
    c.env.DB.prepare(`
      SELECT t.id, t.user_id, t.date, t.created_at, t.category, t.note, t.amount, t.type,
             t.is_billed, t.defer_to_next_statement,
             COALESCE(a.name, '個人帳戶') as account_name, COALESCE(a.type, 'other') as account_type
      FROM transactions t
      LEFT JOIN accounts a ON t.account_id = a.id
      WHERE t.user_id IN (${placeholders})
        AND t.is_shared = 1
        AND (a.is_joint = 0 OR a.is_joint IS NULL)
        AND t.category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
        AND (t.reimbursement_id IS NULL OR TRIM(t.reimbursement_id) = '')
      ORDER BY t.date DESC, t.created_at DESC, t.rowid DESC
    `).bind(...memberUserIds),
    // SQL 端精準聚合每位成員之累計墊付總額、共同基金關聯已結清淨額與已結清總筆數
    c.env.DB.prepare(`
      SELECT
        t.user_id,
        COALESCE(SUM(CASE WHEN t.type = 'expense' THEN t.amount ELSE -t.amount END), 0) AS total_advanced,
        COALESCE(SUM(
          CASE
            WHEN t.reimbursement_id IS NOT NULL AND TRIM(t.reimbursement_id) != '' AND t.reimbursement_id != 'EXTERNAL_SETTLED'
            THEN (CASE WHEN t.type = 'expense' THEN t.amount ELSE -t.amount END)
            ELSE 0
          END
        ), 0) AS linked_total,
        COALESCE(SUM(
          CASE WHEN t.reimbursement_id IS NOT NULL AND TRIM(t.reimbursement_id) != '' THEN 1 ELSE 0 END
        ), 0) AS settled_total
      FROM transactions t
      LEFT JOIN accounts a ON t.account_id = a.id
      WHERE t.user_id IN (${placeholders})
        AND t.is_shared = 1
        AND (a.is_joint = 0 OR a.is_joint IS NULL)
        AND t.category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
      GROUP BY t.user_id
    `).bind(...memberUserIds),
    // SQL 端精準聚合每位成員之累計共同基金淨撥款總額與歷史報銷單總筆數
    c.env.DB.prepare(`
      SELECT
        t.user_id,
        COALESCE(SUM(CASE WHEN t.type = 'expense' THEN -t.amount ELSE t.amount END), 0) AS total_reimbursed,
        COUNT(*) AS reimbursement_total
      FROM transactions t
      LEFT JOIN accounts a ON t.account_id = a.id
      WHERE t.user_id IN (${placeholders})
        AND t.category = '公帳代墊報銷'
        AND (a.is_joint = 0 OR a.is_joint IS NULL)
      GROUP BY t.user_id
    `).bind(...memberUserIds),
    // 已結清代墊歷史（分頁，每位成員各取 [rnStart, rnEnd]）
    c.env.DB.prepare(`
      WITH ranked AS (
        SELECT t.id, t.user_id, t.date, t.created_at, t.category, t.note, t.amount, t.type, t.reimbursement_id,
               t.is_billed, t.defer_to_next_statement,
               COALESCE(a.name, '個人帳戶') as account_name, COALESCE(a.type, 'other') as account_type,
               ROW_NUMBER() OVER (PARTITION BY t.user_id ORDER BY t.date DESC, t.created_at DESC, t.rowid DESC) AS rn
        FROM transactions t
        LEFT JOIN accounts a ON t.account_id = a.id
        WHERE t.user_id IN (${placeholders})
          AND t.is_shared = 1
          AND (a.is_joint = 0 OR a.is_joint IS NULL)
          AND t.category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
          AND t.reimbursement_id IS NOT NULL AND TRIM(t.reimbursement_id) != ''
      )
      SELECT id, user_id, date, created_at, category, note, amount, type, reimbursement_id,
             is_billed, defer_to_next_statement, account_name, account_type
      FROM ranked
      WHERE rn >= ? AND rn <= ?
      ORDER BY rn ASC
    `).bind(...memberUserIds, rnStart, rnEnd),
    // 歷史報銷紀錄（分頁，每位成員各取 [rnStart, rnEnd]）
    c.env.DB.prepare(`
      WITH ranked AS (
        SELECT t.id, t.user_id, t.account_id, t.date, t.created_at, t.amount, t.note, t.type,
               COALESCE(a.name, '個人帳戶') as account_name,
               ROW_NUMBER() OVER (PARTITION BY t.user_id ORDER BY t.date DESC, t.created_at DESC, t.rowid DESC) AS rn
        FROM transactions t
        LEFT JOIN accounts a ON t.account_id = a.id
        WHERE t.user_id IN (${placeholders})
          AND t.category = '公帳代墊報銷'
          AND (a.is_joint = 0 OR a.is_joint IS NULL)
      )
      SELECT id, user_id, account_id, date, created_at, amount, note, type, account_name
      FROM ranked
      WHERE rn >= ? AND rn <= ?
      ORDER BY rn ASC
    `).bind(...memberUserIds, rnStart, rnEnd),
    c.env.DB.prepare(`
      SELECT id, user_id, name, type
      FROM accounts
      WHERE user_id IN (${placeholders}) AND is_joint = 0 AND type IN ('bank', 'cash')
      ORDER BY created_at ASC
    `).bind(...memberUserIds),
  ]);

  const members = (membersResult.results as any[]) || [];
  const unsettledRows = (unsettledTxsRes.results as any[]) || [];
  const advAggMap = new Map(((advAggRes.results as any[]) || []).map((r) => [r.user_id, r]));
  const reimbAggMap = new Map(((reimbAggRes.results as any[]) || []).map((r) => [r.user_id, r]));
  const settledRows = (settledPageRes.results as any[]) || [];
  const reimbRows = (reimbPageRes.results as any[]) || [];
  const recvAccRows = (allReceivingAccounts.results as any[]) || [];

  const advances = members.map((m) => {
    const advAgg = advAggMap.get(m.user_id);
    const reimbAgg = reimbAggMap.get(m.user_id);
    const myRecvAccs = recvAccRows
      .filter(r => r.user_id === m.user_id)
      .map(({ id, name, type }) => ({ id, name, type }));

    const totalAdvanced = Number(advAgg?.total_advanced || 0);
    const linkedTotal = Number(advAgg?.linked_total || 0);
    const settledTotal = Number(advAgg?.settled_total || 0);
    const totalReimbursed = Number(reimbAgg?.total_reimbursed || 0);
    const reimbursementTotal = Number(reimbAgg?.reimbursement_total || 0);

    const advanceItems = unsettledRows
      .filter(r => r.user_id === m.user_id)
      .map(({ id, date, created_at, category, note, amount, account_name, account_type, type, is_billed, defer_to_next_statement }) => ({
        id, date, created_at, category, note, amount, account_name, account_type, type,
        is_billed: Number(is_billed || 0),
        defer_to_next_statement: Number(defer_to_next_statement || 0)
      }));

    const settledItems = settledRows
      .filter(r => r.user_id === m.user_id)
      .map(({ id, date, created_at, category, note, amount, account_name, account_type, type, reimbursement_id, is_billed, defer_to_next_statement }) => ({
        id, date, created_at, category, note, amount, account_name, account_type, type, reimbursement_id,
        is_billed: Number(is_billed || 0),
        defer_to_next_statement: Number(defer_to_next_statement || 0)
      }));

    const pendingReimburse = advanceItems.reduce((s, it) => s + (it.type === 'expense' ? Number(it.amount || 0) : -Number(it.amount || 0)), 0);
    const unlinkedReimbursed = Math.max(0, totalReimbursed - linkedTotal);

    const reimbursementItems = reimbRows
      .filter(r => r.user_id === m.user_id)
      .map(({ id, user_id, account_id, date, created_at, amount, note, type, account_name }) => ({
        id,
        user_id,
        account_id,
        date,
        created_at,
        amount,
        note,
        type,
        direction: type === 'expense' ? 'return' : 'disburse',
        account_name,
      }));

    return {
      user_id: m.user_id,
      user_name: m.name,
      email: m.email,
      total_advanced: totalAdvanced,
      total_reimbursed: totalReimbursed,
      linked_reimbursed: linkedTotal,
      unlinked_reimbursed: unlinkedReimbursed,
      pending_reimburse: pendingReimburse,
      advance_items: advanceItems,
      settled_items: settledItems,
      settled_total: settledTotal,
      settled_has_more: historyOffset + settledItems.length < settledTotal,
      reimbursement_items: reimbursementItems,
      reimbursement_total: reimbursementTotal,
      reimbursement_has_more: historyOffset + reimbursementItems.length < reimbursementTotal,
      receiving_accounts: myRecvAccs
    };
  });

  return c.json({ success: true, data: advances });
});

// POST /households/advances/mark-settled (勾選公帳代墊項目直接標記為已額外處理完成，移出待報銷清單且不動支共同基金)
households.post('/advances/mark-settled', async (c) => {
  await ensureAccountsSchema(c.env.DB);
  const userId = c.get('userId');
  const { household, memberUserIds, myRole } = await getUserHousehold(c.env.DB, userId);
  if (!household) return c.json({ success: false, error: '尚未建立或加入家庭群組' }, 400);

  const body = await c.req.json();
  const { target_user_id, advance_ids } = body;

  if (!target_user_id || !Array.isArray(advance_ids) || advance_ids.length === 0) {
    return c.json({ success: false, error: '請至少勾選一筆要標記已額外處理的代墊明細' }, 400);
  }

  if (!memberUserIds.includes(target_user_id)) {
    return c.json({ success: false, error: '目標成員不屬於此家庭群組' }, 404);
  }

  if (myRole !== 'admin' && target_user_id !== userId) {
    return c.json({ success: false, error: '權限不足：一般成員僅能操作本人之代墊明細' }, 403);
  }

  const writeStmts = advance_ids.map((advId: string) =>
    c.env.DB.prepare(
      "UPDATE transactions SET reimbursement_id = 'EXTERNAL_SETTLED' WHERE id = ? AND user_id = ? AND is_shared = 1"
    ).bind(advId, target_user_id)
  );

  await c.env.DB.batch(writeStmts);

  return c.json({
    success: true,
    data: {
      message: `已將 ${advance_ids.length} 筆公帳代墊項目移出待報銷清單（標記為已額外處理完成）！`,
      count: advance_ids.length,
    }
  });
});

// POST /households/advances/:id/unlink (將已結清報銷之代墊明細解除關聯，退回待報銷)
households.post('/advances/:id/unlink', async (c) => {
  await ensureAccountsSchema(c.env.DB);
  const userId = c.get('userId');
  const { household, memberUserIds, myRole } = await getUserHousehold(c.env.DB, userId);
  if (!household) return c.json({ success: false, error: '尚未建立或加入家庭群組' }, 400);

  const id = c.req.param('id');
  const placeholders = memberUserIds.map(() => '?').join(',');

  const existing = await c.env.DB.prepare(
    `SELECT * FROM transactions WHERE id = ? AND user_id IN (${placeholders})`
  ).bind(id, ...memberUserIds).first<any>();

  if (!existing) {
    return c.json({ success: false, error: '找不到該筆收支明細' }, 404);
  }

  if (myRole !== 'admin' && existing.user_id !== userId) {
    return c.json({ success: false, error: '權限不足：僅該筆收支記錄者或家庭管理員可解除報銷' }, 403);
  }

  if (!existing.reimbursement_id) {
    return c.json({ success: false, error: '該筆收支尚未報銷或非已結清項目' }, 400);
  }

  await c.env.DB.prepare(
    'UPDATE transactions SET reimbursement_id = NULL WHERE id = ?'
  ).bind(id).run();

  const message = '已成功解除報銷，該筆明細已退回待報銷清單';
  return c.json({ success: true, data: { message }, message });
});

// POST /households/reimburse (雙向報銷沖帳：disburse 共同基金撥款給成員 / return 成員繳回公帳溢收給共同基金)
households.post('/reimburse', async (c) => {
  await ensureAccountsSchema(c.env.DB);
  const userId = c.get('userId');
  const { household, memberUserIds, myRole } = await getUserHousehold(c.env.DB, userId);
  if (!household) return c.json({ success: false, error: '尚未建立或加入家庭群組' }, 400);

  const body = await c.req.json();
  const {
    target_user_id,
    from_account_id,
    to_account_id,
    amount,
    date = getTaipeiDateString(),
    note = '',
    advance_ids,
  } = body;
  const direction: 'disburse' | 'return' = body.direction === 'return' ? 'return' : 'disburse';
  const amt = Number(amount);

  if (!target_user_id || !from_account_id || !to_account_id || isNaN(amt) || amt <= 0) {
    return c.json({ success: false, error: '請填寫正確沖帳資訊與金額' }, 400);
  }

  const placeholders = memberUserIds.map(() => '?').join(',');
  const targetUser = await c.env.DB.prepare('SELECT name FROM users WHERE id = ?').bind(target_user_id).first<{ name: string }>();
  const targetName = targetUser?.name || '成員';

  if (direction === 'return') {
    // 嚴守私帳主權：反向繳回須從成員個人帳戶扣款，僅限本人操作
    if (target_user_id !== userId) {
      return c.json({ success: false, error: '權限不足：繳回共同基金須由該成員本人操作，無法動支他人個人私帳帳戶' }, 403);
    }

    const personalFromAcc = await c.env.DB.prepare(
      'SELECT * FROM accounts WHERE id = ? AND user_id = ? AND is_joint = 0'
    ).bind(from_account_id, target_user_id).first<any>();

    if (!personalFromAcc || (personalFromAcc.type !== 'bank' && personalFromAcc.type !== 'cash')) {
      return c.json({ success: false, error: '繳回扣款帳戶必須為本人之銀行存款帳戶或現金錢包' }, 400);
    }
    if (personalFromAcc.balance < amt) {
      return c.json({ success: false, error: `個人帳戶餘額不足（目前餘額：NT$ ${personalFromAcc.balance.toLocaleString()}）` }, 400);
    }

    const jointToAcc = await c.env.DB.prepare(
      `SELECT * FROM accounts WHERE id = ? AND user_id IN (${placeholders}) AND is_joint = 1`
    ).bind(to_account_id, ...memberUserIds).first<any>();

    if (!jointToAcc || (jointToAcc.type !== 'bank' && jointToAcc.type !== 'cash')) {
      return c.json({ success: false, error: '收款帳戶必須為家庭共同基金之銀行存款帳戶或現金錢包' }, 400);
    }

    const outTxId = generateId();
    const inTxId = generateId();

    const writeStmts: any[] = [
      c.env.DB.prepare('UPDATE accounts SET balance = balance - ? WHERE id = ?').bind(amt, from_account_id),
      c.env.DB.prepare('UPDATE accounts SET balance = balance + ? WHERE id = ?').bind(amt, to_account_id),
      c.env.DB.prepare(
        'INSERT INTO transactions (id, user_id, account_id, type, category, amount, note, date, is_shared, pair_tx_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind(
        outTxId,
        target_user_id,
        from_account_id,
        'expense',
        '公帳代墊報銷',
        amt,
        note ? `${note} (繳回家庭基金 ${jointToAcc.name})` : `繳回公帳收入／退款至家庭基金 (${jointToAcc.name})`,
        date,
        0,
        inTxId
      ),
      c.env.DB.prepare(
        'INSERT INTO transactions (id, user_id, account_id, type, category, amount, note, date, is_shared, pair_tx_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind(
        inTxId,
        userId,
        to_account_id,
        'income',
        '公帳代墊報銷',
        amt,
        note ? `${note} (來自 ${targetName} ${personalFromAcc.name})` : `收到 ${targetName} 繳回公帳款項 (${personalFromAcc.name})`,
        date,
        1,
        outTxId
      ),
    ];

    if (Array.isArray(advance_ids) && advance_ids.length > 0) {
      for (const advId of advance_ids) {
        writeStmts.push(
          c.env.DB.prepare(
            'UPDATE transactions SET reimbursement_id = ? WHERE id = ? AND user_id = ?'
          ).bind(outTxId, advId, target_user_id)
        );
      }
    }

    await c.env.DB.batch(writeStmts);

    return c.json({
      success: true,
      data: {
        message: `成功將公帳淨溢收 NT$ ${amt.toLocaleString()} 繳回家庭共同基金（${jointToAcc.name}）！`,
        from_balance: personalFromAcc.balance - amt,
        to_balance: jointToAcc.balance + amt,
        direction: 'return',
      }
    });
  }

  // 受限自律報銷防線：一般成員僅能為本人代墊款執行撥款報銷
  if (myRole !== 'admin' && target_user_id !== userId) {
    return c.json({ success: false, error: '權限不足：一般成員僅能為本人代墊款執行撥款報銷，無法動支撥款給其他成員' }, 403);
  }

  const fromAcc = await c.env.DB.prepare(
    `SELECT * FROM accounts WHERE id = ? AND user_id IN (${placeholders}) AND is_joint = 1`
  ).bind(from_account_id, ...memberUserIds).first<any>();

  if (!fromAcc || (fromAcc.type !== 'bank' && fromAcc.type !== 'cash')) {
    return c.json({ success: false, error: '撥款帳戶必須為家庭共同基金之銀行存款帳戶或現金錢包' }, 400);
  }
  if (fromAcc.balance < amt) {
    return c.json({ success: false, error: `家庭共同基金餘額不足（目前餘額：NT$ ${fromAcc.balance.toLocaleString()}）` }, 400);
  }

  const toAcc = await c.env.DB.prepare(
    'SELECT * FROM accounts WHERE id = ? AND user_id = ?'
  ).bind(to_account_id, target_user_id).first<any>();

  if (!toAcc) {
    return c.json({ success: false, error: '找不到收款成員之個人帳戶' }, 404);
  }
  if (toAcc.type !== 'bank' && toAcc.type !== 'cash') {
    return c.json({ success: false, error: '收款帳戶必須為銀行存款帳戶或現金錢包' }, 400);
  }

  const outTxId = generateId();
  const inTxId = generateId();

  const writeStmts: any[] = [
    c.env.DB.prepare('UPDATE accounts SET balance = balance - ? WHERE id = ?').bind(amt, from_account_id),
    c.env.DB.prepare('UPDATE accounts SET balance = balance + ? WHERE id = ?').bind(amt, to_account_id),
    c.env.DB.prepare(
      'INSERT INTO transactions (id, user_id, account_id, type, category, amount, note, date, is_shared, pair_tx_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(outTxId, userId, from_account_id, 'expense', '公帳代墊報銷', amt, note ? `${note} (撥款至 ${targetName} ${toAcc.name})` : `撥款報銷代墊款給 ${targetName} (${toAcc.name})`, date, 1, inTxId),
    c.env.DB.prepare(
      'INSERT INTO transactions (id, user_id, account_id, type, category, amount, note, date, is_shared, pair_tx_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(inTxId, target_user_id, to_account_id, 'income', '公帳代墊報銷', amt, note ? `${note} (來自家庭基金 ${fromAcc.name})` : `收到公帳代墊報銷款 (來自 ${fromAcc.name})`, date, 0, outTxId),
  ];

  // 關聯結清選定之代墊明細
  if (Array.isArray(advance_ids) && advance_ids.length > 0) {
    for (const advId of advance_ids) {
      writeStmts.push(
        c.env.DB.prepare(
          'UPDATE transactions SET reimbursement_id = ? WHERE id = ? AND user_id = ?'
        ).bind(inTxId, advId, target_user_id)
      );
    }
  }

  await c.env.DB.batch(writeStmts);

  return c.json({
    success: true,
    data: {
      message: `成功從共同基金撥款報銷 NT$ ${amt.toLocaleString()} 給 ${targetName}！`,
      from_balance: fromAcc.balance - amt,
      to_balance: toAcc.balance + amt,
      direction: 'disburse',
    }
  });
});

export default households;
