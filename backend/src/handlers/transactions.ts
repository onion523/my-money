import { Hono } from 'hono';
import { Env } from '../types';
import { authMiddleware, generateId } from '../middleware/jwt';
import { getUserHousehold } from './households';
import { ensureAccountsSchema, reconcileCreditCardUnbilled, recalculateCardBalances } from './accounts';

export const PAIRED_CATEGORIES = ['信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷'];

export async function findPairedTransaction(
  db: any,
  existing: any,
  memberUserIds: string[]
): Promise<any | null> {
  if (!PAIRED_CATEGORIES.includes(existing.category)) {
    return null;
  }

  // 1. Direct match by pair_tx_id
  if (existing.pair_tx_id) {
    const partner = await db.prepare(
      'SELECT * FROM transactions WHERE id = ?'
    ).bind(existing.pair_tx_id).first();
    if (partner) return partner;
  }

  // 2. Reverse lookup where pair_tx_id = existing.id
  const reversePartner = await db.prepare(
    'SELECT * FROM transactions WHERE pair_tx_id = ?'
  ).bind(existing.id).first();
  if (reversePartner) {
    await db.prepare('UPDATE transactions SET pair_tx_id = ? WHERE id = ?').bind(reversePartner.id, existing.id).run();
    return reversePartner;
  }

  // 3. Fallback: match legacy paired transactions within household
  const placeholders = memberUserIds.map(() => '?').join(',');
  const counterpartType = existing.type === 'expense' ? 'income' : 'expense';

  let candidates: any[] = [];
  if (existing.created_at) {
    const res = await db.prepare(`
      SELECT * FROM transactions
      WHERE user_id IN (${placeholders})
        AND id != ?
        AND category = ?
        AND type = ?
        AND amount = ?
        AND date = ?
        AND abs(strftime('%s', created_at) - strftime('%s', ?)) <= 10
    `).bind(...memberUserIds, existing.id, existing.category, counterpartType, existing.amount, existing.date, existing.created_at).all();
    candidates = res.results || [];
  } else {
    const res = await db.prepare(`
      SELECT * FROM transactions
      WHERE user_id IN (${placeholders})
        AND id != ?
        AND category = ?
        AND type = ?
        AND amount = ?
        AND date = ?
    `).bind(...memberUserIds, existing.id, existing.category, counterpartType, existing.amount, existing.date).all();
    candidates = res.results || [];
  }

  // 唯一匹配時自動補齊 pair_tx_id 進行自癒
  if (candidates.length === 1) {
    const partner = candidates[0];
    await db.batch([
      db.prepare('UPDATE transactions SET pair_tx_id = ? WHERE id = ?').bind(partner.id, existing.id),
      db.prepare('UPDATE transactions SET pair_tx_id = ? WHERE id = ?').bind(existing.id, partner.id)
    ]);
    return partner;
  }

  return null;
}

type Vars = { userId: string; userEmail: string; userName: string };
const transactions = new Hono<{ Bindings: Env; Variables: Vars }>();
transactions.use('*', authMiddleware);

function buildScopeCondition(userId: string, memberUserIds: string[], scope?: string): { condition: string; params: string[] } {
  const placeholders = memberUserIds.map(() => '?').join(',');
  if (scope === 'personal') {
    return { condition: 't.user_id = ? AND t.is_shared = 0', params: [userId] };
  } else if (scope === 'household') {
    return { condition: `t.user_id IN (${placeholders}) AND t.is_shared = 1`, params: [...memberUserIds] };
  } else if (memberUserIds.length === 1 && memberUserIds[0] === userId) {
    return { condition: 't.user_id = ?', params: [userId] };
  } else {
    // 'all': my own (shared + private) + other household members' shared
    return { condition: `(t.user_id = ? OR (t.user_id IN (${placeholders}) AND t.is_shared = 1))`, params: [userId, ...memberUserIds] };
  }
}

function buildTransactionFilter(
  userId: string,
  memberUserIds: string[],
  query: {
    scope?: string;
    category?: string;
    account_id?: string;
    from?: string;
    to?: string;
    type?: string;
    q?: string;
    include_prior_deferred?: string;
    cycle_statement_date?: string;
  }
): { whereSql: string; params: (string | number)[] } {
  const { scope = 'all', category, account_id, from, to, type, q, include_prior_deferred, cycle_statement_date } = query;
  const { condition, params: scopeParams } = buildScopeCondition(userId, memberUserIds, scope);
  let whereSql = condition;
  const params: (string | number)[] = [...scopeParams];

  if (category) { whereSql += ' AND t.category = ?'; params.push(category); }
  if (account_id) { whereSql += ' AND t.account_id = ?'; params.push(account_id); }
  if (type === 'income' || type === 'expense') { whereSql += ' AND t.type = ?'; params.push(type); }

  const wantPriorDeferred =
    (include_prior_deferred === '1' || include_prior_deferred === 'true') &&
    Boolean(account_id) &&
    Boolean(from);

  if (wantPriorDeferred && from) {
    const stmtDate = cycle_statement_date?.trim();
    const rangeParts = ['t.date >= ?'];
    const rangeParams: (string | number)[] = [from];
    if (to) {
      rangeParts.push('t.date <= ?');
      rangeParams.push(to);
    }
    if (stmtDate) {
      whereSql += ` AND ((${rangeParts.join(' AND ')}) OR (t.date < ? AND TRIM(COALESCE(t.billed_statement_date, '')) = ?))`;
      params.push(...rangeParams, from, stmtDate);
    } else {
      whereSql += ` AND ((${rangeParts.join(' AND ')}) OR (t.date < ? AND t.is_billed = 0 AND t.defer_to_next_statement = 1))`;
      params.push(...rangeParams, from);
    }
  } else {
    if (from) { whereSql += ' AND t.date >= ?'; params.push(from); }
    if (to) { whereSql += ' AND t.date <= ?'; params.push(to); }
  }

  if (q && q.trim()) {
    const kw = `%${q.trim().toLowerCase()}%`;
    whereSql += " AND (LOWER(COALESCE(t.note, '')) LIKE ? OR LOWER(COALESCE(t.category, '')) LIKE ? OR LOWER(COALESCE(a.name, '')) LIKE ? OR LOWER(COALESCE(u.name, '')) LIKE ?)";
    params.push(kw, kw, kw, kw);
  }

  return { whereSql, params };
}

// GET /transactions
transactions.get('/', async (c) => {
  const userId = c.get('userId');
  const [, { memberUserIds }] = await Promise.all([
    ensureAccountsSchema(c.env.DB),
    getUserHousehold(c.env.DB, userId),
  ]);
  const { category, from, to, scope = 'all', limit = '50', offset, account_id, cursor, type, q, include_prior_deferred, cycle_statement_date } = c.req.query();

  const { whereSql, params } = buildTransactionFilter(userId, memberUserIds, {
    scope,
    category,
    account_id,
    from,
    to,
    type,
    q,
    include_prior_deferred,
    cycle_statement_date,
  });

  let sql = `SELECT t.*, a.name as account_name, a.is_joint as account_is_joint, a.type as account_type, a.user_id as _account_user_id, a.balance as _account_current_balance, u.name as user_name FROM transactions t LEFT JOIN accounts a ON t.account_id = a.id LEFT JOIN users u ON t.user_id = u.id WHERE ${whereSql}`;

  const limitNum = Math.min(Math.max(parseInt(limit) || 50, 1), 200);
  const offsetNum = offset !== undefined ? Math.max(parseInt(offset) || 0, 0) : 0;

  if (cursor) {
    try {
      const decoded = decodeURIComponent(cursor);
      const parts = decoded.split('|');
      if (parts.length >= 3) {
        const [cDate, cCreatedAt, cId] = parts;
        sql += ' AND (t.date < ? OR (t.date = ? AND (t.created_at < ? OR (t.created_at = ? AND t.id < ?))))';
        params.push(cDate, cDate, cCreatedAt || '', cCreatedAt || '', cId);
      }
    } catch (_) {}
  }

  if (!cursor && offsetNum > 0) {
    sql += ' ORDER BY t.date DESC, t.created_at DESC, t.id DESC LIMIT ? OFFSET ?';
    params.push(limitNum, offsetNum);
  } else {
    sql += ' ORDER BY t.date DESC, t.created_at DESC, t.id DESC LIMIT ?';
    params.push(limitNum);
  }

  const rows = await c.env.DB.prepare(sql).bind(...params).all();
  const results = (rows.results || []) as any[];

  // 動態反推當下帳戶餘額（#262, ADR-0051）：僅針對銀行存款與現金錢包，且嚴格脫敏隱藏伴侶個人私帳帳戶餘額
  // ADR-0051：以 SQL 範圍聚合計算「本頁最新日期之後」之淨變動基準值，僅拉取本頁日期區間明細，嚴禁靜態餘額快照
  const eligibleAccountBalances = new Map<string, number>();
  let minEligibleDate: string | null = null;
  let maxEligibleDate: string | null = null;
  for (const r of results) {
    const isEligibleType = r.account_type === 'bank' || r.account_type === 'cash';
    const isEligibleOwner = Number(r.account_is_joint) === 1 || r._account_user_id === userId;
    if (r.account_id && isEligibleType && isEligibleOwner) {
      if (!eligibleAccountBalances.has(r.account_id)) {
        eligibleAccountBalances.set(r.account_id, Number(r._account_current_balance || 0));
      }
      if (r.date) {
        if (!minEligibleDate || r.date < minEligibleDate) minEligibleDate = r.date;
        if (!maxEligibleDate || r.date > maxEligibleDate) maxEligibleDate = r.date;
      }
    }
  }

  const balanceAfterByTxId = new Map<string, number>();
  if (eligibleAccountBalances.size > 0 && minEligibleDate && maxEligibleDate) {
    const accIds = Array.from(eligibleAccountBalances.keys());
    const accPlaceholders = accIds.map(() => '?').join(',');
    const [afterAggRes, windowRes] = await c.env.DB.batch([
      c.env.DB.prepare(
        `SELECT account_id,
                COALESCE(SUM(CASE WHEN type = 'income' THEN amount ELSE -amount END), 0) AS net_after
         FROM transactions
         WHERE account_id IN (${accPlaceholders}) AND date > ?
         GROUP BY account_id`
      ).bind(...accIds, maxEligibleDate),
      c.env.DB.prepare(
        `SELECT id, account_id, type, amount FROM transactions
         WHERE account_id IN (${accPlaceholders}) AND date >= ? AND date <= ?
         ORDER BY account_id ASC, date DESC, created_at DESC, id DESC`
      ).bind(...accIds, minEligibleDate, maxEligibleDate),
    ]);

    const runningByAccount = new Map<string, number>(eligibleAccountBalances);
    for (const agg of (afterAggRes.results || []) as Array<{ account_id: string; net_after: number }>) {
      const cur = runningByAccount.get(agg.account_id);
      if (cur !== undefined) {
        runningByAccount.set(agg.account_id, cur - Number(agg.net_after || 0));
      }
    }

    for (const tr of (windowRes.results || []) as any[]) {
      const cur = runningByAccount.get(tr.account_id);
      if (cur === undefined) continue;
      const normalized = Math.round(cur * 100) / 100;
      balanceAfterByTxId.set(tr.id, normalized === 0 ? 0 : normalized);
      const signed = tr.type === 'income' ? Number(tr.amount || 0) : -Number(tr.amount || 0);
      runningByAccount.set(tr.account_id, cur - signed);
    }
  }

  const enrichedResults = results.map((r) => {
    const { _account_user_id, _account_current_balance, ...clean } = r;
    const isEligible =
      Boolean(r.account_id) &&
      (r.account_type === 'bank' || r.account_type === 'cash') &&
      (Number(r.account_is_joint) === 1 || _account_user_id === userId);
    return {
      ...clean,
      account_balance_after: isEligible && balanceAfterByTxId.has(r.id)
        ? balanceAfterByTxId.get(r.id)!
        : null,
    };
  });

  let nextCursor: string | null = null;
  if (results.length === limitNum) {
    const last: any = results[results.length - 1];
    if (last && last.date && last.id) {
      nextCursor = encodeURIComponent(`${last.date}|${last.created_at || ''}|${last.id}`);
    }
  }

  return c.json({ success: true, data: enrichedResults, next_cursor: nextCursor });
});

// GET /transactions/summary/range — 支援與 GET /transactions 相同篩選條件之區間統計與每日小計 (ADR 0035, #184)
transactions.get('/summary/range', async (c) => {
  const userId = c.get('userId');
  const [, { memberUserIds }] = await Promise.all([
    ensureAccountsSchema(c.env.DB),
    getUserHousehold(c.env.DB, userId),
  ]);
  const { category, from, to, scope = 'all', account_id, type, q, include_prior_deferred, cycle_statement_date } = c.req.query();

  const { whereSql, params } = buildTransactionFilter(userId, memberUserIds, {
    scope,
    category,
    account_id,
    from,
    to,
    type,
    q,
    include_prior_deferred,
    cycle_statement_date,
  });

  const baseFrom = `FROM transactions t LEFT JOIN accounts a ON t.account_id = a.id LEFT JOIN users u ON t.user_id = u.id WHERE ${whereSql}`;

  const [totalsRes, byDayRes] = await c.env.DB.batch([
    c.env.DB.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN t.type = 'income' THEN t.amount ELSE 0 END), 0) as total_income,
        COALESCE(SUM(CASE WHEN t.type = 'expense' THEN t.amount ELSE 0 END), 0) as total_expense,
        COUNT(*) as count
      ${baseFrom}
    `).bind(...params),
    c.env.DB.prepare(`
      SELECT
        t.date as date,
        COALESCE(SUM(CASE WHEN t.type = 'income' THEN t.amount ELSE 0 END), 0) as income,
        COALESCE(SUM(CASE WHEN t.type = 'expense' THEN t.amount ELSE 0 END), 0) as expense
      ${baseFrom}
      GROUP BY t.date
      ORDER BY t.date DESC
    `).bind(...params),
  ]);

  const totalsRow = (totalsRes.results?.[0] || {}) as { total_income?: number; total_expense?: number; count?: number };
  const byDayRows = ((byDayRes.results || []) as Array<{ date: string; income: number; expense: number }>).map(r => ({
    date: r.date,
    income: Math.round(Number(r.income || 0) * 100) / 100,
    expense: Math.round(Number(r.expense || 0) * 100) / 100,
  }));

  return c.json({
    success: true,
    data: {
      total_income: Math.round(Number(totalsRow.total_income || 0) * 100) / 100,
      total_expense: Math.round(Number(totalsRow.total_expense || 0) * 100) / 100,
      count: Number(totalsRow.count || 0),
      by_day: byDayRows,
    },
  });
});

// POST /transactions

// 帳戶餘額與未出帳連動輔助函數 (支援雙層溢出回退與 D1 原子事務 Batch)
async function getSyncAccountStatements(db: any, accountId: string, type: string, amount: number, isRevert: boolean = false) {
  const acc = (await db.prepare('SELECT id, type, balance, unbilled FROM accounts WHERE id = ?').bind(accountId).first()) as { id: string; type: string; balance: number; unbilled: number } | null;
  if (!acc) return [];
  const amt = Number(amount);

  if (acc.type === 'bank' || acc.type === 'cash') {
    const factor = isRevert ? -1 : 1;
    const delta = (type === 'income' ? amt : -amt) * factor;
    return [db.prepare('UPDATE accounts SET balance = balance + ? WHERE id = ?').bind(delta, accountId)];
  } else if (acc.type === 'credit_card') {
    if (isRevert) {
      if (type === 'expense') {
        // 雙層負債溢出回退：優先扣減未出帳，未出帳歸零後溢出扣減已出帳待繳款
        let newUnbilled = acc.unbilled || 0;
        let newBalance = acc.balance || 0;
        if (newUnbilled >= amt) {
          newUnbilled -= amt;
        } else {
          const remainder = amt - newUnbilled;
          newUnbilled = 0;
          newBalance = Math.max(0, newBalance - remainder);
        }
        return [db.prepare('UPDATE accounts SET unbilled = ?, balance = ? WHERE id = ?').bind(newUnbilled, newBalance, accountId)];
      } else {
        return [db.prepare('UPDATE accounts SET unbilled = unbilled + ? WHERE id = ?').bind(amt, accountId)];
      }
    } else {
      if (type === 'expense') {
        return [db.prepare('UPDATE accounts SET unbilled = unbilled + ? WHERE id = ?').bind(amt, accountId)];
      } else {
        let newUnbilled = acc.unbilled || 0;
        let newBalance = acc.balance || 0;
        if (newUnbilled >= amt) {
          newUnbilled -= amt;
        } else {
          const remainder = amt - newUnbilled;
          newUnbilled = 0;
          newBalance = Math.max(0, newBalance - remainder);
        }
        return [db.prepare('UPDATE accounts SET unbilled = ?, balance = ? WHERE id = ?').bind(newUnbilled, newBalance, accountId)];
      }
    }
  }
  return [];
}

transactions.post('/', async (c) => {
  await ensureAccountsSchema(c.env.DB);
  const userId = c.get('userId');
  const { memberUserIds } = await getUserHousehold(c.env.DB, userId);
  const placeholders = memberUserIds.map(() => '?').join(',');

  const body = await c.req.json();
  const { account_id, type, category, amount, note = '', date } = body;
  const is_shared = body.is_shared !== undefined ? (Number(body.is_shared) ? 1 : 0) : 1;
  const defer_to_next_statement = body.defer_to_next_statement !== undefined ? (Number(body.defer_to_next_statement) ? 1 : 0) : 0;

  if (!account_id || !type || !category || !amount || !date) {
    return c.json({ success: false, error: '請填寫必填欄位' }, 400);
  }
  
  const acc = await c.env.DB.prepare(
    `SELECT id, type, is_joint FROM accounts WHERE id = ? AND user_id IN (${placeholders})`
  ).bind(account_id, ...memberUserIds).first<{ id: string; type: string; is_joint: number }>();

  if (!acc) return c.json({ success: false, error: '帳戶不存在' }, 404);
  if (is_shared === 0 && Number(acc.is_joint) === 1) {
    return c.json({ success: false, error: '家庭公用帳戶禁止記錄為私帳，請改選個人私帳帳戶或切換為公帳' }, 400);
  }

  const id = generateId();
  await c.env.DB.prepare(
    'INSERT INTO transactions (id, user_id, account_id, type, category, amount, note, date, is_shared, is_billed, defer_to_next_statement) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)'
  ).bind(id, userId, account_id, type, category, amount, note, date, is_shared, defer_to_next_statement).run();

  if (acc.type === 'credit_card') {
    await reconcileCreditCardUnbilled(c.env.DB, account_id);
  } else {
    const stmts = await getSyncAccountStatements(c.env.DB, account_id, type, amount, false);
    if (stmts.length > 0) await c.env.DB.batch(stmts);
  }

  const row = await c.env.DB.prepare(`
    SELECT t.*, a.name as account_name, u.name as user_name
    FROM transactions t
    LEFT JOIN accounts a ON t.account_id = a.id
    LEFT JOIN users u ON t.user_id = u.id
    WHERE t.id = ?
  `).bind(id).first();
  return c.json({ success: true, data: row }, 201);
});

// PUT /transactions/:id
transactions.put('/:id', async (c) => {
  await ensureAccountsSchema(c.env.DB);
  const userId = c.get('userId');
  const { memberUserIds, myRole } = await getUserHousehold(c.env.DB, userId);
  const placeholders = memberUserIds.map(() => '?').join(',');

  const id = c.req.param('id');
  const body = await c.req.json();
  const { account_id, type, category, amount, note = '', date } = body;
  const is_shared = body.is_shared !== undefined ? (Number(body.is_shared) ? 1 : 0) : 1;

  if (!account_id || !type || !category || !amount || !date) {
    return c.json({ success: false, error: '請填寫必填欄位' }, 400);
  }

  const existing = await c.env.DB.prepare(
    `SELECT * FROM transactions WHERE id = ? AND user_id IN (${placeholders})`
  ).bind(id, ...memberUserIds).first<any>();

  if (!existing) return c.json({ success: false, error: '收支紀錄不存在' }, 404);

  // 成對系統交易（轉帳／提款／報銷／還款）雙向連動編輯
  if (PAIRED_CATEGORIES.includes(existing.category as string)) {
    const partner = await findPairedTransaction(c.env.DB, existing, memberUserIds);
    if (!partner) {
      return c.json({
        success: false,
        error: `此「${existing.category}」紀錄為系統歷史單邊或無法唯一配對之內部平帳紀錄，受系統保護禁止修改。`,
      }, 400);
    }

    // 權限檢查：
    if (existing.category === '公帳代墊報銷') {
      const isParticipant = userId === existing.user_id || userId === partner.user_id;
      if (!isParticipant && myRole !== 'admin') {
        return c.json({ success: false, error: '權限不足：公帳代墊報銷紀錄僅限家庭管理員或被報銷成員修改' }, 403);
      }
    } else {
      if (existing.user_id !== userId && partner.user_id !== userId && myRole !== 'admin') {
        return c.json({ success: false, error: '權限不足：他人記錄之內部轉帳／提款／還款僅限記錄者本人或家庭管理員修改' }, 403);
      }
    }

    // 限制修改欄位：帳戶、類別、收支方向不可更改
    if (account_id !== existing.account_id || category !== existing.category || type !== existing.type) {
      return c.json({ success: false, error: '成對移轉紀錄不支援直接變更帳戶或收支方向。若帳戶選擇錯誤，請刪除該紀錄後重新記帳。' }, 400);
    }

    const newAmt = Number(amount);
    if (isNaN(newAmt) || newAmt <= 0) {
      return c.json({ success: false, error: '請輸入大於 0 的有效金額' }, 400);
    }
    const oldAmt = Number(existing.amount);

    if (existing.category === '公帳代墊報銷') {
      // 檢查是否小於目前已結清代墊明細總額
      const linkedRes = await c.env.DB.prepare(`
        SELECT COALESCE(SUM(CASE WHEN type = 'expense' THEN amount ELSE -amount END), 0) as total
        FROM transactions
        WHERE reimbursement_id IN (?, ?)
      `).bind(existing.id, partner.id).first<{ total: number }>();
      const linkedTotal = Number(linkedRes?.total || 0);

      if (newAmt < linkedTotal) {
        return c.json({
          success: false,
          error: `修改後報銷金額 (NT$ ${newAmt.toLocaleString()}) 不得低於目前已結清代墊明細合計 (NT$ ${linkedTotal.toLocaleString()})。請先至「已結清明細」解除部分項目報銷。`,
        }, 400);
      }

      const delta = newAmt - oldAmt;
      const outTx = existing.type === 'expense' ? existing : partner;
      const inTx = existing.type === 'income' ? existing : partner;

      await c.env.DB.batch([
        // 轉出端帳戶 (共同基金)：balance = balance - delta
        c.env.DB.prepare('UPDATE accounts SET balance = balance - ? WHERE id = ?').bind(delta, outTx.account_id),
        // 轉入端帳戶 (個人存款)：balance = balance + delta
        c.env.DB.prepare('UPDATE accounts SET balance = balance + ? WHERE id = ?').bind(delta, inTx.account_id),
        // 更新當前紀錄
        c.env.DB.prepare("UPDATE transactions SET amount = ?, date = ?, note = ?, updated_at = datetime('now') WHERE id = ?").bind(newAmt, date, note, existing.id),
        // 更新對應端紀錄 (同步金額與日期)
        c.env.DB.prepare("UPDATE transactions SET amount = ?, date = ?, updated_at = datetime('now') WHERE id = ?").bind(newAmt, date, partner.id),
      ]);
    } else if (existing.category === '信用卡還款') {
      const bankTx = existing.type === 'expense' ? existing : partner;
      const cardTx = existing.type === 'income' ? existing : partner;

      // 檢查信用卡目前已出帳未繳餘額 (排除本筆 cardTx)
      const [billedExpRes, billedRefRes, otherRepayRes] = await c.env.DB.batch([
        c.env.DB.prepare(`
          SELECT COALESCE(SUM(amount), 0) as total
          FROM transactions
          WHERE account_id = ? AND type = 'expense' AND is_billed = 1
            AND category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
        `).bind(cardTx.account_id),
        c.env.DB.prepare(`
          SELECT COALESCE(SUM(amount), 0) as total
          FROM transactions
          WHERE account_id = ? AND type = 'income' AND is_billed = 1
            AND category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
        `).bind(cardTx.account_id),
        c.env.DB.prepare(`
          SELECT COALESCE(SUM(amount - COALESCE(unbilled_offset, 0)), 0) as total
          FROM transactions
          WHERE account_id = ? AND type = 'income' AND category = '信用卡還款' AND id != ?
        `).bind(cardTx.account_id, cardTx.id),
      ]);

      const billedExp = Number((billedExpRes.results?.[0] as any)?.total || 0);
      const billedRef = Number((billedRefRes.results?.[0] as any)?.total || 0);
      const otherRepay = Number((otherRepayRes.results?.[0] as any)?.total || 0);
      const unpaidBilled = Math.max(0, billedExp - billedRef - otherRepay);

      let newUnbilledOffset = 0;
      if (newAmt > unpaidBilled) {
        newUnbilledOffset = newAmt - unpaidBilled;
      }

      const delta = newAmt - oldAmt;

      await c.env.DB.batch([
        // 銀行帳戶支出更新：扣除額增加 delta (balance = balance - delta)
        c.env.DB.prepare('UPDATE accounts SET balance = balance - ? WHERE id = ?').bind(delta, bankTx.account_id),
        // 更新銀行端紀錄
        c.env.DB.prepare("UPDATE transactions SET amount = ?, date = ?, note = ?, updated_at = datetime('now') WHERE id = ?").bind(newAmt, date, existing.id === bankTx.id ? note : bankTx.note, bankTx.id),
        // 更新信用卡端紀錄
        c.env.DB.prepare("UPDATE transactions SET amount = ?, date = ?, note = ?, unbilled_offset = ?, updated_at = datetime('now') WHERE id = ?").bind(newAmt, date, existing.id === cardTx.id ? note : cardTx.note, newUnbilledOffset, cardTx.id),
      ]);

      // 冪等重算信用卡已出帳與未出帳
      await recalculateCardBalances(c.env.DB, cardTx.account_id as string);
      await reconcileCreditCardUnbilled(c.env.DB, cardTx.account_id as string);
    } else {
      // 內部轉帳 / ATM提款
      const delta = newAmt - oldAmt;
      const outTx = existing.type === 'expense' ? existing : partner;
      const inTx = existing.type === 'income' ? existing : partner;

      await c.env.DB.batch([
        // 轉出端帳戶：balance = balance - delta
        c.env.DB.prepare('UPDATE accounts SET balance = balance - ? WHERE id = ?').bind(delta, outTx.account_id),
        // 轉入端帳戶：balance = balance + delta
        c.env.DB.prepare('UPDATE accounts SET balance = balance + ? WHERE id = ?').bind(delta, inTx.account_id),
        // 更新當前紀錄
        c.env.DB.prepare("UPDATE transactions SET amount = ?, date = ?, note = ?, updated_at = datetime('now') WHERE id = ?").bind(newAmt, date, note, existing.id),
        // 更新對應端紀錄 (同步金額與日期)
        c.env.DB.prepare("UPDATE transactions SET amount = ?, date = ?, updated_at = datetime('now') WHERE id = ?").bind(newAmt, date, partner.id),
      ]);
    }

    const row = await c.env.DB.prepare(`
      SELECT t.*, a.name as account_name, u.name as user_name
      FROM transactions t
      LEFT JOIN accounts a ON t.account_id = a.id
      LEFT JOIN users u ON t.user_id = u.id
      WHERE t.id = ?
    `).bind(id).first();
    return c.json({ success: true, data: row });
  }

  // 權限檢查（一般非成對交易）：
  // 1. 個人私帳收支 (is_shared = 0)：嚴格僅限記錄者本人修改
  if (existing.is_shared === 0 && existing.user_id !== userId) {
    return c.json({ success: false, error: '權限不足：個人私帳收支僅限記錄者本人修改' }, 403);
  }
  // 2. 家庭公帳收支 (is_shared = 1)：採「記錄者本人」或「家庭管理員」共治
  if (existing.is_shared === 1 && existing.user_id !== userId && myRole !== 'admin') {
    return c.json({ success: false, error: '權限不足：他人記錄之家庭公帳收支僅限該記錄者或家庭管理員修改' }, 403);
  }

  // 驗證新帳戶權限
  const newAcc = await c.env.DB.prepare(
    `SELECT id, type, is_joint FROM accounts WHERE id = ? AND user_id IN (${placeholders})`
  ).bind(account_id, ...memberUserIds).first<{ id: string; type: string; is_joint: number }>();
  if (!newAcc) return c.json({ success: false, error: '目標帳戶不存在或無權限' }, 404);
  if (is_shared === 0 && Number(newAcc.is_joint) === 1) {
    return c.json({ success: false, error: '家庭公用帳戶禁止記錄為私帳，請改選個人私帳帳戶或切換為公帳' }, 400);
  }

  const oldAcc = existing.account_id === account_id
    ? newAcc
    : await c.env.DB.prepare('SELECT id, type FROM accounts WHERE id = ?').bind(existing.account_id).first<{ id: string; type: string }>();

  // 單卡單一淨差額運算 (Single Net Delta) 或跨帳戶原子同步
  let accountStmts: any[] = [];
  const oldAmt = Number(existing.amount);
  const newAmt = Number(amount);

  if (existing.account_id === account_id) {
    if (newAcc.type === 'bank' || newAcc.type === 'cash') {
      const oldSigned = (existing.type === 'income' ? 1 : -1) * oldAmt;
      const newSigned = (type === 'income' ? 1 : -1) * newAmt;
      const netDelta = newSigned - oldSigned;
      if (netDelta !== 0) {
        accountStmts.push(c.env.DB.prepare('UPDATE accounts SET balance = balance + ? WHERE id = ?').bind(netDelta, account_id));
      }
    }
  } else {
    // 跨帳戶變更：針對銀行/現金帳戶回滾舊帳戶或認列新帳戶餘額
    if (oldAcc && (oldAcc.type === 'bank' || oldAcc.type === 'cash')) {
      const oldStmts = await getSyncAccountStatements(c.env.DB, existing.account_id as string, existing.type as string, oldAmt, true);
      accountStmts.push(...oldStmts);
    }
    if (newAcc.type === 'bank' || newAcc.type === 'cash') {
      const newStmts = await getSyncAccountStatements(c.env.DB, account_id, type, newAmt, false);
      accountStmts.push(...newStmts);
    }
  }

  const defer_to_next_statement = body.defer_to_next_statement !== undefined
    ? (Number(body.defer_to_next_statement) ? 1 : 0)
    : (existing.defer_to_next_statement || 0);

  // 若勾選延至下期 (defer_to_next_statement = 1)，立即重置 is_billed = 0
  const nextIsBilled = defer_to_next_statement === 1 ? 0 : (existing.is_billed || 0);

  const updateTxStmt = c.env.DB.prepare(
    "UPDATE transactions SET account_id = ?, type = ?, category = ?, amount = ?, note = ?, date = ?, is_shared = ?, defer_to_next_statement = ?, is_billed = ?, updated_at = datetime('now') WHERE id = ?"
  ).bind(account_id, type, category, amount, note, date, is_shared, defer_to_next_statement, nextIsBilled, id);

  await c.env.DB.batch([...accountStmts, updateTxStmt]);

  // 若舊帳戶或新帳戶為信用卡，自動執行狀態自癒、已出帳與未出帳金額重算 (ADR-0045)
  if (oldAcc && oldAcc.type === 'credit_card' && existing.account_id !== account_id) {
    if (Number(existing.is_billed) === 1) {
      await recalculateCardBalances(c.env.DB, existing.account_id as string);
    }
    await reconcileCreditCardUnbilled(c.env.DB, existing.account_id as string);
  }
  if (newAcc.type === 'credit_card') {
    if (Number(existing.is_billed) === 1 || nextIsBilled === 1) {
      await recalculateCardBalances(c.env.DB, account_id);
    }
    await reconcileCreditCardUnbilled(c.env.DB, account_id);
  }

  const row = await c.env.DB.prepare(`
    SELECT t.*, a.name as account_name, u.name as user_name
    FROM transactions t
    LEFT JOIN accounts a ON t.account_id = a.id
    LEFT JOIN users u ON t.user_id = u.id
    WHERE t.id = ?
  `).bind(id).first();
  return c.json({ success: true, data: row });
});

// DELETE /transactions/:id
transactions.delete('/:id', async (c) => {
  await ensureAccountsSchema(c.env.DB);
  const userId = c.get('userId');
  const { memberUserIds, myRole } = await getUserHousehold(c.env.DB, userId);
  const placeholders = memberUserIds.map(() => '?').join(',');

  const id = c.req.param('id');
  const existing = await c.env.DB.prepare(
    `SELECT * FROM transactions WHERE id = ? AND user_id IN (${placeholders})`
  ).bind(id, ...memberUserIds).first<any>();

  if (!existing) return c.json({ success: false, error: '收支紀錄不存在' }, 404);

  // 成對系統交易（轉帳／提款／報銷／還款）雙向連動刪除
  if (PAIRED_CATEGORIES.includes(existing.category as string)) {
    const partner = await findPairedTransaction(c.env.DB, existing, memberUserIds);
    if (!partner) {
      return c.json({
        success: false,
        error: `此「${existing.category}」紀錄為系統歷史單邊或無法唯一配對之內部平帳紀錄，受系統保護禁止直接刪除。`,
      }, 400);
    }

    // 權限檢查：
    if (existing.category === '公帳代墊報銷') {
      const isParticipant = userId === existing.user_id || userId === partner.user_id;
      if (!isParticipant && myRole !== 'admin') {
        return c.json({ success: false, error: '權限不足：公帳代墊報銷紀錄僅限家庭管理員或被報銷成員刪除' }, 403);
      }
    } else {
      if (existing.user_id !== userId && partner.user_id !== userId && myRole !== 'admin') {
        return c.json({ success: false, error: '權限不足：他人記錄之內部轉帳／提款／還款僅限記錄者本人或家庭管理員刪除' }, 403);
      }
    }

    if (existing.category === '公帳代墊報銷') {
      const outTx = existing.type === 'expense' ? existing : partner;
      const inTx = existing.type === 'income' ? existing : partner;

      await c.env.DB.batch([
        // 退回代墊明細為未報銷狀態 (reimbursement_id = NULL)
        c.env.DB.prepare('UPDATE transactions SET reimbursement_id = NULL WHERE reimbursement_id IN (?, ?)').bind(existing.id, partner.id),
        // 回滾轉出端帳戶 (共同基金) balance = balance + amount
        c.env.DB.prepare('UPDATE accounts SET balance = balance + ? WHERE id = ?').bind(Number(outTx.amount), outTx.account_id),
        // 回滾轉入端帳戶 (個人存款) balance = balance - amount
        c.env.DB.prepare('UPDATE accounts SET balance = balance - ? WHERE id = ?').bind(Number(inTx.amount), inTx.account_id),
        // 刪除成對流水
        c.env.DB.prepare('DELETE FROM transactions WHERE id IN (?, ?)').bind(existing.id, partner.id),
      ]);
    } else if (existing.category === '信用卡還款') {
      const bankTx = existing.type === 'expense' ? existing : partner;
      const cardTx = existing.type === 'income' ? existing : partner;

      await c.env.DB.batch([
        // 回滾銀行帳戶餘額 (balance = balance + amount)
        c.env.DB.prepare('UPDATE accounts SET balance = balance + ? WHERE id = ?').bind(Number(bankTx.amount), bankTx.account_id),
        // 刪除成對流水
        c.env.DB.prepare('DELETE FROM transactions WHERE id IN (?, ?)').bind(existing.id, partner.id),
      ]);

      // 冪等重算信用卡已出帳與未出帳
      await recalculateCardBalances(c.env.DB, cardTx.account_id as string);
      await reconcileCreditCardUnbilled(c.env.DB, cardTx.account_id as string);
    } else {
      // 內部轉帳 / ATM提款
      const outTx = existing.type === 'expense' ? existing : partner;
      const inTx = existing.type === 'income' ? existing : partner;

      await c.env.DB.batch([
        // 回滾轉出端帳戶 balance = balance + amount
        c.env.DB.prepare('UPDATE accounts SET balance = balance + ? WHERE id = ?').bind(Number(outTx.amount), outTx.account_id),
        // 回滾轉入端帳戶 balance = balance - amount
        c.env.DB.prepare('UPDATE accounts SET balance = balance - ? WHERE id = ?').bind(Number(inTx.amount), inTx.account_id),
        // 刪除成對流水
        c.env.DB.prepare('DELETE FROM transactions WHERE id IN (?, ?)').bind(existing.id, partner.id),
      ]);
    }

    return c.json({ success: true, data: null });
  }

  // 權限檢查：
  // 1. 個人私帳收支 (is_shared = 0)：嚴格僅限記錄者本人刪除
  if (existing.is_shared === 0 && existing.user_id !== userId) {
    return c.json({ success: false, error: '權限不足：個人私帳收支僅限記錄者本人刪除' }, 403);
  }
  // 2. 家庭公帳收支 (is_shared = 1)：採「記錄者本人」或「家庭管理員」共治
  if (existing.is_shared === 1 && existing.user_id !== userId && myRole !== 'admin') {
    return c.json({ success: false, error: '權限不足：他人記錄之家庭公帳收支僅限該記錄者或家庭管理員刪除' }, 403);
  }

  const acc = await c.env.DB.prepare('SELECT id, type, balance, unbilled FROM accounts WHERE id = ?')
    .bind(existing.account_id).first<{ id: string; type: string; balance: number; unbilled: number }>();

  const deleteTxStmt = c.env.DB.prepare('DELETE FROM transactions WHERE id = ?').bind(id);

  if (acc && acc.type === 'credit_card') {
    await deleteTxStmt.run();
    if (Number(existing.is_billed) === 1) {
      await recalculateCardBalances(c.env.DB, existing.account_id as string);
    }
    await reconcileCreditCardUnbilled(c.env.DB, existing.account_id as string);
  } else {
    const revertStmts = await getSyncAccountStatements(c.env.DB, existing.account_id as string, existing.type as string, Number(existing.amount), true);
    await c.env.DB.batch([...revertStmts, deleteTxStmt]);
  }
  return c.json({ success: true, data: null });
});

// GET /transactions/summary/category?month=YYYY-MM&scope=all|household|personal
transactions.get('/summary/category', async (c) => {
  const userId = c.get('userId');
  const { memberUserIds } = await getUserHousehold(c.env.DB, userId);
  const month = c.req.query('month') || new Date().toISOString().slice(0, 7);
  const scope = c.req.query('scope') || 'all';

  const { condition, params } = buildScopeCondition(userId, memberUserIds, scope);
  const startDate = `${month}-01`;
  const endDate = `${month}-31`;

  const rows = await c.env.DB.prepare(`
    SELECT category, SUM(amount) as total
    FROM transactions t
    WHERE ${condition} AND t.type = 'expense' AND t.category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷') AND t.date >= ? AND t.date <= ?
    GROUP BY category ORDER BY total DESC
  `).bind(...params, startDate, endDate).all();
  return c.json({ success: true, data: rows.results });
});

// GET /transactions/summary/monthly?year=YYYY&scope=all|household|personal&exclude_system=1|0
transactions.get('/summary/monthly', async (c) => {
  const userId = c.get('userId');
  const { memberUserIds } = await getUserHousehold(c.env.DB, userId);
  const year = c.req.query('year') || new Date().getFullYear().toString();
  const scope = c.req.query('scope') || 'all';
  const excludeSystem = c.req.query('exclude_system') === '1' || c.req.query('exclude_system') === 'true';

  const { condition, params } = buildScopeCondition(userId, memberUserIds, scope);
  const startDate = `${year}-01-01`;
  const endDate = `${year}-12-31`;
  const systemExclusionSql = excludeSystem
    ? "AND t.category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')"
    : '';

  const rows = await c.env.DB.prepare(`
    SELECT strftime('%Y-%m', date) as month, type, SUM(amount) as total
    FROM transactions t
    WHERE ${condition}
      ${systemExclusionSql}
      AND t.date >= ? AND t.date <= ?
    GROUP BY month, type ORDER BY month ASC
  `).bind(...params, startDate, endDate).all();
  return c.json({ success: true, data: rows.results });
});

// GET /transactions/summary/household-shares?month=YYYY-MM
transactions.get('/summary/household-shares', async (c) => {
  const userId = c.get('userId');
  const { household, memberUserIds } = await getUserHousehold(c.env.DB, userId);
  if (!household) {
    return c.json({ success: true, data: [] });
  }

  const month = c.req.query('month') || new Date().toISOString().slice(0, 7);
  const placeholders = memberUserIds.map(() => '?').join(',');
  const startDate = `${month}-01`;
  const endDate = `${month}-31`;

  const rows = await c.env.DB.prepare(`
    SELECT t.user_id, u.name as user_name, SUM(t.amount) as total
    FROM transactions t
    JOIN users u ON t.user_id = u.id
    WHERE t.user_id IN (${placeholders}) AND t.is_shared = 1 AND t.type = 'expense' AND t.category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷') AND t.date >= ? AND t.date <= ?
    GROUP BY t.user_id, u.name
    ORDER BY total DESC
  `).bind(...memberUserIds, startDate, endDate).all();

  return c.json({ success: true, data: rows.results });
});

export default transactions;
