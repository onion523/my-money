import { getTaipeiDateString } from '../utils/date';
import { getStatementCycleDates, determineEnrichedTransactionStates, calculateRolloverDebtBreakdown } from '../utils/cycle';

let accountsMigrated = false;
let accountsMigratePromise: Promise<void> | null = null;
export async function ensureAccountsSchema(db: any) {
  if (accountsMigrated) return;
  if (!accountsMigratePromise) {
    accountsMigratePromise = (async () => {
      try {
        await db.prepare('ALTER TABLE accounts ADD COLUMN is_joint INTEGER DEFAULT 0').run();
      } catch (_) {}
      try {
        await db.prepare('ALTER TABLE accounts ADD COLUMN last_rollover_at DATETIME').run();
      } catch (_) {}
      try {
        await db.prepare('ALTER TABLE accounts ADD COLUMN payment_account_id TEXT').run();
      } catch (_) {}
      try {
        await db.prepare('ALTER TABLE accounts ADD COLUMN is_reserve INTEGER NOT NULL DEFAULT 0').run();
      } catch (_) {}
      try {
        await db.prepare('ALTER TABLE accounts ADD COLUMN parent_account_id TEXT DEFAULT NULL').run();
      } catch (_) {}
      try {
        await db.prepare('ALTER TABLE transactions ADD COLUMN unbilled_offset REAL DEFAULT 0').run();
      } catch (_) {}
      try {
        await db.prepare('ALTER TABLE transactions ADD COLUMN is_billed INTEGER NOT NULL DEFAULT 0').run();
      } catch (_) {}
      try {
        await db.prepare('ALTER TABLE transactions ADD COLUMN defer_to_next_statement INTEGER NOT NULL DEFAULT 0').run();
      } catch (_) {}
      try {
        await db.prepare('ALTER TABLE transactions ADD COLUMN reimbursement_id TEXT').run();
      } catch (_) {}
      try {
        await db.prepare('ALTER TABLE transactions ADD COLUMN billed_statement_date TEXT').run();
      } catch (_) {}
      try {
        await db.prepare('ALTER TABLE transactions ADD COLUMN pair_tx_id TEXT').run();
      } catch (_) {}
      try {
        await db.prepare('ALTER TABLE transactions ADD COLUMN updated_at DATETIME DEFAULT NULL').run();
      } catch (_) {}
      try {
        // ADR-0034：idx_tx_pair 與 idx_tx_pair_id 同欄位重複，移除舊名稱減少寫入成本
        await db.prepare('DROP INDEX IF EXISTS idx_tx_pair').run();
      } catch (_) {}
      try {
        await db.prepare("UPDATE transactions SET reimbursement_id = NULL WHERE reimbursement_id = 'historical_reimbursement'").run();
      } catch (_) {}
      try {
        const tableInfo = await db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='accounts'").first();
        if (tableInfo && tableInfo.sql && !tableInfo.sql.includes("'cash'")) {
          await db.prepare("PRAGMA foreign_keys = OFF").run();
          await db.prepare(`CREATE TABLE IF NOT EXISTS accounts_new (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            type TEXT NOT NULL CHECK(type IN ('bank', 'credit_card', 'cash')),
            balance REAL NOT NULL DEFAULT 0,
            credit_limit REAL,
            statement_day INTEGER,
            payment_due_day INTEGER,
            unbilled REAL NOT NULL DEFAULT 0,
            color TEXT NOT NULL DEFAULT '#FF8A8A',
            is_joint INTEGER DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
          )`).run();
          await db.prepare(`INSERT OR IGNORE INTO accounts_new (id, user_id, name, type, balance, credit_limit, statement_day, payment_due_day, unbilled, color, is_joint, created_at)
            SELECT id, user_id, name, type, balance, credit_limit, statement_day, payment_due_day, unbilled, color, COALESCE(is_joint, 0), created_at FROM accounts`).run();
          await db.prepare(`DROP TABLE accounts`).run();
          await db.prepare(`ALTER TABLE accounts_new RENAME TO accounts`).run();
          await db.prepare(`CREATE INDEX IF NOT EXISTS idx_accounts_user ON accounts(user_id)`).run();
          await db.prepare("PRAGMA foreign_keys = ON").run();
        }
      } catch (err) {
        console.error('Migration accounts check constraint error:', err);
      }
      try {
        await db.batch([
          db.prepare('CREATE INDEX IF NOT EXISTS idx_tx_account_type_billed_date ON transactions(account_id, type, is_billed, date)'),
          db.prepare('CREATE INDEX IF NOT EXISTS idx_tx_user_shared_date ON transactions(user_id, is_shared, date)'),
          db.prepare('CREATE INDEX IF NOT EXISTS idx_tx_pair_id ON transactions(pair_tx_id)'),
          db.prepare('CREATE INDEX IF NOT EXISTS idx_tx_stats ON transactions(user_id, is_shared, type, date)'),
          db.prepare('CREATE INDEX IF NOT EXISTS idx_tx_user_sort ON transactions(user_id, date DESC, created_at DESC, id DESC)'),
        ]);
      } catch (_) {}
      accountsMigrated = true;
    })().finally(() => {
      accountsMigratePromise = null;
    });
  }
  await accountsMigratePromise;
}

import { Hono } from 'hono';
import { Env } from '../types';
import { authMiddleware, generateId } from '../middleware/jwt';
import { getUserHousehold } from './households';
import { computeRecurringAmortization, ensureRecurringSchema } from './recurring';
import { computeScopedBudgets, ensureBudgetsSchema } from './budgets';

type Vars = { userId: string; userEmail: string; userName: string };
const accounts = new Hono<{ Bindings: Env; Variables: Vars }>();
accounts.use('*', authMiddleware);

// GET /accounts (純唯讀批次聚合，零資料庫寫入，ADR-0023)
accounts.get('/', async (c) => {
  await ensureAccountsSchema(c.env.DB);
  const userId = c.get('userId');
  const { memberUserIds } = await getUserHousehold(c.env.DB, userId);
  const placeholders = memberUserIds.map(() => '?').join(',');
  const scope = c.req.query('scope') || 'all';

  let sqlCondition = `(a.user_id = ? OR (a.user_id IN (${placeholders}) AND a.is_joint = 1))`;
  let sqlParams: (string | number)[] = [userId, ...memberUserIds];

  if (scope === 'household') {
    // 納入共同帳戶 (is_joint = 1)，以及家庭成員名下有待繳欠款的個人信用卡（後續過濾 shared_debt > 0）
    sqlCondition = `a.user_id IN (${placeholders}) AND (a.is_joint = 1 OR a.type = 'credit_card')`;
    sqlParams = [...memberUserIds];
  } else if (scope === 'personal') {
    sqlCondition = `a.user_id = ? AND a.is_joint = 0`;
    sqlParams = [userId];
  }

  const rows = await c.env.DB.prepare(`
    SELECT a.*, u.name as owner_name,
      pa.name as payment_account_name,
      pa.balance as payment_account_balance,
      pa.is_joint as payment_account_is_joint,
      pa.user_id as payment_account_user_id
    FROM accounts a
    LEFT JOIN users u ON a.user_id = u.id
    LEFT JOIN accounts pa ON a.payment_account_id = pa.id
    WHERE ${sqlCondition}
    ORDER BY a.created_at ASC
  `).bind(...sqlParams).all();

  const accRows = (rows.results as any[]) || [];
  let creditCards = accRows.filter(acc => acc.type === 'credit_card');

  // 找出當前信用卡所綁定的所有扣款銀行 ID，並將共用同一扣款銀行的其他信用卡一併納入指標計算，
  // 確保跨視角（例如在公帳視角下，同一私帳銀行同時綁定純私帳卡與代墊卡）也能精準計算該銀行綁定之總張數與總已出帳待扣金額
  const boundBankIds = Array.from(new Set(
    creditCards
      .map(acc => acc.payment_account_id)
      .filter((id): id is string => Boolean(id))
  ));

  let allBoundCards = creditCards;
  if (boundBankIds.length > 0) {
    const bankPlaceholders = boundBankIds.map(() => '?').join(',');
    const siblingRows = await c.env.DB.prepare(`
      SELECT * FROM accounts
      WHERE type = 'credit_card' AND payment_account_id IN (${bankPlaceholders})
    `).bind(...boundBankIds).all();
    const siblingList = (siblingRows.results as any[]) || [];
    const seenIds = new Set(creditCards.map(c => c.id));
    const extraCards = siblingList.filter(c => !seenIds.has(c.id));
    if (extraCards.length > 0) {
      allBoundCards = [...creditCards, ...extraCards];
    }
  }

  const metricsMap = await computeCreditCardsReadOnlyMetrics(c.env.DB, allBoundCards);

  // 聚合每個扣款銀行名下綁定的信用卡總張數與合計已出帳待扣總額
  const bankBoundStatsMap = new Map<string, { count: number; billedTotal: number }>();
  for (const card of allBoundCards) {
    const payId = card.payment_account_id;
    if (!payId) continue;
    const m = metricsMap.get(card.id);
    const cardBilled = m ? Number(m.balance || 0) : Number(card.balance || 0);
    const prev = bankBoundStatsMap.get(payId) || { count: 0, billedTotal: 0 };
    prev.count += 1;
    prev.billedTotal += cardBilled;
    bankBoundStatsMap.set(payId, prev);
  }

  const results = accRows.map(acc => {
    const { payment_account_user_id, ...restAcc } = acc;
    if (acc.type !== 'credit_card') return restAcc;

    // 隱私防線：若所綁定的扣款銀行為非本人之個人私帳銀行 (is_joint = 0 AND user_id != userId)，遮蔽該扣款銀行資訊
    const isOtherPrivateBank =
      Boolean(acc.payment_account_id) &&
      (acc.payment_account_is_joint === 0 || acc.payment_account_is_joint === null) &&
      Boolean(payment_account_user_id && payment_account_user_id !== userId);

    const hasValidPaymentAcc = Boolean(acc.payment_account_id && acc.payment_account_name && !isOtherPrivateBank);
    const boundStats = hasValidPaymentAcc ? bankBoundStatsMap.get(acc.payment_account_id) : undefined;

    const paymentFields = hasValidPaymentAcc
      ? {
          payment_account_id: acc.payment_account_id,
          payment_account_name: acc.payment_account_name,
          payment_account_balance: Number(acc.payment_account_balance ?? 0),
          payment_account_is_joint: Number(acc.payment_account_is_joint ?? 0),
          payment_account_bound_count: boundStats ? boundStats.count : 1,
          payment_account_bound_billed_total: boundStats ? boundStats.billedTotal : 0,
        }
      : {
          payment_account_id: null,
          payment_account_name: null,
          payment_account_balance: null,
          payment_account_is_joint: null,
          payment_account_bound_count: null,
          payment_account_bound_billed_total: null,
        };

    const m = metricsMap.get(acc.id);
    if (!m) return {
      ...restAcc,
      ...paymentFields,
      billed_shared_debt: 0,
      billed_personal_debt: 0,
      unbilled_shared_debt: 0,
      unbilled_personal_debt: 0,
      shared_debt: 0,
      personal_debt: 0,
    };
    return {
      ...restAcc,
      ...paymentFields,
      balance: m.balance,
      unbilled: m.unbilled,
      billed_shared_debt: m.billed_shared_debt,
      billed_personal_debt: m.billed_personal_debt,
      unbilled_shared_debt: m.unbilled_shared_debt,
      unbilled_personal_debt: m.unbilled_personal_debt,
      shared_debt: m.shared_debt,
      personal_debt: m.personal_debt,
    };
  });

  // 過濾與脫敏處理 (ADR 0015 & ADR 0025)：
  // 在公帳視角下，若為個人私卡 (is_joint = 0)，必須滿足 shared_debt > 0 才納入展示；
  // 若為他人私卡，執行隱私脫敏（揭示已出帳公帳待繳與未出帳公帳累計，全面遮蔽個人額度與個人私密消費；
  // 但若該卡綁定的是家庭共同基金銀行 is_joint = 1，則保留公開之共同基金扣款帳戶資訊）。
  const finalResults = results
    .filter(acc => {
      if (scope === 'household' && acc.is_joint === 0) {
        return acc.type === 'credit_card' && (acc.shared_debt || 0) > 0;
      }
      return true;
    })
    .map(acc => {
      if (acc.is_joint === 0 && acc.user_id !== userId) {
        const keepJointPaymentBank = acc.payment_account_is_joint === 1;
        return {
          ...acc,
          credit_limit: null,
          payment_account_id: keepJointPaymentBank ? acc.payment_account_id : null,
          payment_account_name: keepJointPaymentBank ? acc.payment_account_name : null,
          payment_account_balance: keepJointPaymentBank ? acc.payment_account_balance : null,
          payment_account_is_joint: keepJointPaymentBank ? 1 : null,
          payment_account_bound_count: keepJointPaymentBank ? acc.payment_account_bound_count : null,
          payment_account_bound_billed_total: keepJointPaymentBank ? acc.payment_account_bound_billed_total : null,
          balance: acc.billed_shared_debt || 0,
          unbilled: acc.unbilled_shared_debt || 0,
          billed_shared_debt: acc.billed_shared_debt || 0,
          billed_personal_debt: 0,
          unbilled_shared_debt: acc.unbilled_shared_debt || 0,
          unbilled_personal_debt: 0,
          shared_debt: acc.shared_debt || 0,
          personal_debt: 0,
          is_masked: true,
        };
      }
      return acc;
    });

  return c.json({ success: true, data: finalResults });
});

async function validatePaymentAccountId(
  db: D1Database,
  paymentAccountId: string,
  userId: string,
  memberUserIds: string[]
): Promise<string | null> {
  const placeholders = memberUserIds.map(() => '?').join(',');
  const payAcc = await db.prepare(
    `SELECT id, user_id, type, is_joint FROM accounts WHERE id = ? AND user_id IN (${placeholders})`
  ).bind(paymentAccountId, ...memberUserIds).first<{ id: string; user_id: string; type: string; is_joint: number }>();

  if (!payAcc) {
    return '預設扣款帳戶不存在';
  }
  if (payAcc.type !== 'bank') {
    return '預設扣款帳戶必須為銀行存款帳戶';
  }
  if ((payAcc.is_joint === 0 || payAcc.is_joint === null) && payAcc.user_id !== userId) {
    return '權限不足：無法綁定他人的個人銀行存款帳戶';
  }
  return null;
}

// POST /accounts
accounts.post('/', async (c) => {
  const userId = c.get('userId');
  const body = await c.req.json();
  const { name, type, balance = 0, credit_limit, statement_day, payment_due_day, payment_account_id, is_reserve = 0, parent_account_id, unbilled = 0, color = '#FF8A8A', is_joint = 0 } = body;
  const [, { memberUserIds }] = await Promise.all([
    ensureAccountsSchema(c.env.DB),
    getUserHousehold(c.env.DB, userId),
  ]);
  if (!name || !type) return c.json({ success: false, error: '請填寫帳戶名稱和類型' }, 400);
  const resolvedPayAccId = type === 'credit_card' && payment_account_id ? String(payment_account_id) : null;
  if (resolvedPayAccId) {
    const err = await validatePaymentAccountId(c.env.DB, resolvedPayAccId, userId, memberUserIds);
    if (err) return c.json({ success: false, error: err }, 400);
  }
  const resolvedIsReserve = type === 'bank' && Number(is_reserve) ? 1 : 0;
  let resolvedParentAccId = type === 'bank' && parent_account_id ? String(parent_account_id) : null;
  if (resolvedParentAccId) {
    const parentAcc = await c.env.DB.prepare(
      `SELECT id, type FROM accounts WHERE id = ?`
    ).bind(resolvedParentAccId).first<{ id: string; type: string }>();
    if (!parentAcc || parentAcc.type !== 'bank') {
      resolvedParentAccId = null;
    }
  }
  const id = generateId();
  await c.env.DB.prepare(
    'INSERT INTO accounts (id, user_id, name, type, balance, credit_limit, statement_day, payment_due_day, payment_account_id, is_reserve, parent_account_id, unbilled, color, is_joint) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(id, userId, name, type, balance, credit_limit ?? null, statement_day ?? null, payment_due_day ?? null, resolvedPayAccId, resolvedIsReserve, resolvedParentAccId, unbilled, color, is_joint ? 1 : 0).run();
  const row = await c.env.DB.prepare('SELECT * FROM accounts WHERE id = ?').bind(id).first();
  return c.json({ success: true, data: row }, 201);
});

// PUT /accounts/:id
accounts.put('/:id', async (c) => {
  const userId = c.get('userId');
  const { memberUserIds, myRole } = await getUserHousehold(c.env.DB, userId);
  const placeholders = memberUserIds.map(() => '?').join(',');

  const { id } = c.req.param();
  const body = await c.req.json();
  const { name, balance, credit_limit, statement_day, payment_due_day, payment_account_id, is_reserve, parent_account_id, unbilled, color, is_joint } = body;
  await ensureAccountsSchema(c.env.DB);
  const existing = await c.env.DB.prepare(`SELECT * FROM accounts WHERE id = ? AND user_id IN (${placeholders})`).bind(id, ...memberUserIds).first<any>();
  if (!existing) return c.json({ success: false, error: '帳戶不存在' }, 404);

  // 權限檢查：個人私帳嚴禁他人修改；共同帳戶僅建立者或管理員可修改
  if (existing.is_joint === 0 && existing.user_id !== userId) {
    return c.json({ success: false, error: '權限不足：個人私帳僅限帳戶擁有者本人修改' }, 403);
  }
  if (existing.is_joint === 1 && existing.user_id !== userId && myRole !== 'admin') {
    return c.json({ success: false, error: '權限不足：家庭共同帳戶僅限建立者或家庭管理員修改' }, 403);
  }

  let nextPayAccId: string | null = null;
  if (existing.type === 'credit_card') {
    nextPayAccId = payment_account_id !== undefined
      ? (payment_account_id ? String(payment_account_id) : null)
      : existing.payment_account_id;
    if (payment_account_id !== undefined && nextPayAccId) {
      const err = await validatePaymentAccountId(c.env.DB, nextPayAccId, userId, memberUserIds);
      if (err) return c.json({ success: false, error: err }, 400);
    }
  }

  let nextIsReserve = Number(existing.is_reserve || 0);
  let nextParentAccId: string | null = existing.parent_account_id || null;
  if (existing.type === 'bank') {
    if (is_reserve !== undefined) {
      nextIsReserve = Number(is_reserve) ? 1 : 0;
    }
    if (parent_account_id !== undefined) {
      nextParentAccId = parent_account_id && String(parent_account_id) !== id ? String(parent_account_id) : null;
    }
  } else {
    nextIsReserve = 0;
    nextParentAccId = null;
  }

  await c.env.DB.prepare(
    'UPDATE accounts SET name = ?, balance = ?, credit_limit = ?, statement_day = ?, payment_due_day = ?, payment_account_id = ?, is_reserve = ?, parent_account_id = ?, unbilled = ?, color = ?, is_joint = ? WHERE id = ?'
  ).bind(
    name ?? existing.name,
    balance !== undefined ? balance : existing.balance,
    credit_limit !== undefined ? (credit_limit ?? null) : existing.credit_limit,
    statement_day !== undefined ? (statement_day ?? null) : existing.statement_day,
    payment_due_day !== undefined ? (payment_due_day ?? null) : existing.payment_due_day,
    nextPayAccId ?? null,
    nextIsReserve,
    nextParentAccId,
    unbilled !== undefined ? unbilled : existing.unbilled,
    color ?? existing.color,
    is_joint !== undefined ? (Number(is_joint) ? 1 : 0) : existing.is_joint,
    id
  ).run();
  const row = await c.env.DB.prepare('SELECT * FROM accounts WHERE id = ?').bind(id).first();
  return c.json({ success: true, data: row });
});

// DELETE /accounts/:id
accounts.delete('/:id', async (c) => {
  const userId = c.get('userId');
  const { memberUserIds, myRole } = await getUserHousehold(c.env.DB, userId);
  const placeholders = memberUserIds.map(() => '?').join(',');

  const { id } = c.req.param();
  const existing = await c.env.DB.prepare(`SELECT id, user_id, is_joint FROM accounts WHERE id = ? AND user_id IN (${placeholders})`).bind(id, ...memberUserIds).first<any>();
  if (!existing) return c.json({ success: false, error: '帳戶不存在' }, 404);

  // 權限檢查：個人私帳嚴禁他人刪除；共同帳戶僅建立者或管理員可刪除
  if (existing.is_joint === 0 && existing.user_id !== userId) {
    return c.json({ success: false, error: '權限不足：個人私帳僅限帳戶擁有者本人刪除' }, 403);
  }
  if (existing.is_joint === 1 && existing.user_id !== userId && myRole !== 'admin') {
    return c.json({ success: false, error: '權限不足：家庭共同帳戶僅限建立者或家庭管理員刪除' }, 403);
  }

  await c.env.DB.prepare('DELETE FROM accounts WHERE id = ?').bind(id).run();
  return c.json({ success: true, data: null });
});


// POST /accounts/pay-credit-card — 信用卡繳費沖銷
accounts.post('/pay-credit-card', async (c) => {
  const userId = c.get('userId');
  const { memberUserIds } = await getUserHousehold(c.env.DB, userId);
  const placeholders = memberUserIds.map(() => '?').join(',');

  const body = await c.req.json();
  const { bank_account_id, credit_card_id, amount, date, note, is_shared } = body;

  const payAmount = Number(amount);
  if (!bank_account_id || !credit_card_id || isNaN(payAmount) || payAmount <= 0) {
    return c.json({ success: false, error: '請填寫扣款帳戶、信用卡及正確繳費金額' }, 400);
  }

  // 檢查銀行/扣款帳戶
  const bank = await c.env.DB.prepare(
    `SELECT * FROM accounts WHERE id = ? AND user_id IN (${placeholders})`
  ).bind(bank_account_id, ...memberUserIds).first<{ id: string; name: string; type: string; balance: number }>();

  if (!bank) return c.json({ success: false, error: '扣款帳戶不存在' }, 404);

  // 檢查信用卡帳戶
  const card = await c.env.DB.prepare(
    `SELECT * FROM accounts WHERE id = ? AND user_id IN (${placeholders}) AND type = 'credit_card'`
  ).bind(credit_card_id, ...memberUserIds).first<{ id: string; name: string; type: string; balance: number; unbilled: number; is_joint: number; user_id: string }>();

  if (!card) return c.json({ success: false, error: '信用卡不存在' }, 404);

  // 權限檢查 (ADR 0013 & ADR 0015)：
  // 他人個人私卡僅允許繳納家庭代墊公帳 (is_shared === 1)；若嘗試為他人私卡操作個人私帳還款 (is_shared === 0)，強制攔截
  const isSharedFlag = is_shared !== undefined ? (Number(is_shared) ? 1 : 0) : 1;
  if ((card.is_joint === 0 || card.is_joint === null) && card.user_id !== userId) {
    if (isSharedFlag !== 1) {
      return c.json({ success: false, error: '權限不足：個人信用卡還款沖銷僅限持卡人本人操作' }, 403);
    }
  }

  // Q6: 嚴格防呆上限檢查（不得超過已出帳+未出帳總額）
  const maxPayable = (card.balance || 0) + (card.unbilled || 0);
  if (payAmount > maxPayable && maxPayable > 0) {
    return c.json({ success: false, error: `繳款金額不可超過當前待繳總額 NT$ ${maxPayable.toLocaleString()}` }, 400);
  }

  // 1. 扣除銀行帳戶餘額
  const newBankBalance = bank.balance - payAmount;
  await c.env.DB.prepare('UPDATE accounts SET balance = ? WHERE id = ?')
    .bind(newBankBalance, bank_account_id).run();

  // 2. 沖銷信用卡欠款：優先沖銷已出帳 (balance)，剩餘沖銷未出帳 (unbilled) 並記錄沖減未出帳額
  let newCardBalance = card.balance;
  let newCardUnbilled = card.unbilled;
  let unbilledOffset = 0;

  if (newCardBalance >= payAmount) {
    newCardBalance -= payAmount;
  } else {
    const remainder = payAmount - newCardBalance;
    newCardBalance = 0;
    unbilledOffset = Math.min(newCardUnbilled, remainder);
    newCardUnbilled = Math.max(0, newCardUnbilled - remainder);
  }

  await c.env.DB.prepare('UPDATE accounts SET balance = ?, unbilled = ? WHERE id = ?')
    .bind(newCardBalance, newCardUnbilled, credit_card_id).run();

  // 3. 建立成對交易紀錄（銀行端支出與信用卡端還款流水）
  const txId = generateId();
  const cardTxId = generateId();
  const txDate = date || getTaipeiDateString();
  const txNote = (note && note.trim()) ? note.trim() : `繳納【${card.name}】卡費`;
  const cardTxNote = `扣款還款 (來自【${bank.name}】)`;

  await c.env.DB.batch([
    c.env.DB.prepare(
      'INSERT INTO transactions (id, user_id, account_id, type, category, amount, note, date, is_shared, pair_tx_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(txId, userId, bank_account_id, 'expense', '信用卡還款', payAmount, txNote, txDate, is_shared !== undefined ? (Number(is_shared) ? 1 : 0) : 1, cardTxId),
    c.env.DB.prepare(
      'INSERT INTO transactions (id, user_id, account_id, type, category, amount, note, date, is_shared, unbilled_offset, pair_tx_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(cardTxId, userId, credit_card_id, 'income', '信用卡還款', payAmount, cardTxNote, txDate, is_shared !== undefined ? (Number(is_shared) ? 1 : 0) : 1, unbilledOffset, txId)
  ]);

  const txRow = await c.env.DB.prepare(`
    SELECT t.*, a.name as account_name, u.name as user_name
    FROM transactions t
    LEFT JOIN accounts a ON t.account_id = a.id
    LEFT JOIN users u ON t.user_id = u.id
    WHERE t.id = ?
  `).bind(txId).first();

  return c.json({
    success: true,
    data: {
      transaction: txRow,
      bank_balance: newBankBalance,
      card_balance: newCardBalance,
      card_unbilled: newCardUnbilled,
    }
  });
});


export { getStatementCycleDates, determineEnrichedTransactionStates, calculateRolloverDebtBreakdown };

export async function recalculateCardBalances(db: D1Database, cardId: string): Promise<{ balance: number; unbilled: number }> {
  const aggRow = await db.prepare(`
    WITH m AS (
      SELECT MAX(
        CASE
          WHEN is_billed = 1
            AND defer_to_next_statement = 0
            AND billed_statement_date IS NOT NULL
            AND TRIM(billed_statement_date) <> ''
          THEN TRIM(billed_statement_date)
          ELSE NULL
        END
      ) AS latest_stmt
      FROM transactions
      WHERE account_id = ?
    )
    SELECT
      m.latest_stmt AS latest_stmt,
      COALESCE(SUM(CASE
        WHEN x.category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
          AND x.is_billed = 1 AND x.defer_to_next_statement = 0 AND x.type = 'expense'
        THEN x.amount END), 0) AS billed_exp,
      COALESCE(SUM(CASE
        WHEN x.category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
          AND x.is_billed = 1 AND x.defer_to_next_statement = 0 AND x.type = 'income'
        THEN x.amount END), 0) AS billed_ref,
      COALESCE(SUM(CASE
        WHEN x.category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
          AND x.is_billed = 1 AND x.defer_to_next_statement = 0
          AND m.latest_stmt IS NOT NULL AND TRIM(COALESCE(x.billed_statement_date, '')) = m.latest_stmt
          AND x.type = 'expense'
        THEN x.amount END), 0) AS stmt_exp,
      COALESCE(SUM(CASE
        WHEN x.category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
          AND x.is_billed = 1 AND x.defer_to_next_statement = 0
          AND m.latest_stmt IS NOT NULL AND TRIM(COALESCE(x.billed_statement_date, '')) = m.latest_stmt
          AND x.type = 'income'
        THEN x.amount END), 0) AS stmt_ref,
      COALESCE(SUM(CASE
        WHEN x.category = '信用卡還款' AND x.type = 'income' AND x.is_billed = 1
        THEN MAX(0, x.amount - MIN(x.amount, COALESCE(x.unbilled_offset, 0))) END), 0) AS sealed_repay,
      COALESCE(SUM(CASE
        WHEN x.category = '信用卡還款' AND x.type = 'income' AND x.is_billed = 0
        THEN MAX(0, x.amount - MIN(x.amount, COALESCE(x.unbilled_offset, 0))) END), 0) AS active_repay,
      COALESCE(SUM(CASE
        WHEN x.category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
          AND (x.is_billed = 0 OR x.defer_to_next_statement = 1) AND x.type = 'expense'
        THEN x.amount END), 0) AS unbilled_exp,
      COALESCE(SUM(CASE
        WHEN x.category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
          AND (x.is_billed = 0 OR x.defer_to_next_statement = 1) AND x.type = 'income'
        THEN x.amount END), 0) AS unbilled_ref
    FROM m
    LEFT JOIN transactions x ON x.account_id = ?
  `).bind(cardId, cardId).first<{
    latest_stmt: string | null;
    billed_exp: number;
    billed_ref: number;
    stmt_exp: number;
    stmt_ref: number;
    sealed_repay: number;
    active_repay: number;
    unbilled_exp: number;
    unbilled_ref: number;
  }>();

  const billedExp = Number(aggRow?.billed_exp || 0);
  const billedRef = Number(aggRow?.billed_ref || 0);
  const stmtExp = Number(aggRow?.stmt_exp || 0);
  const stmtRef = Number(aggRow?.stmt_ref || 0);
  const sealedRepay = Number(aggRow?.sealed_repay || 0);
  const activeRepay = Number(aggRow?.active_repay || 0);
  const unbilledExp = Number(aggRow?.unbilled_exp || 0);
  const unbilledRef = Number(aggRow?.unbilled_ref || 0);

  let newBalance = 0;
  if (aggRow?.latest_stmt) {
    // ADR-0045：前期已結清帳單之歷史差額（例如曾刪除/修改前期已出帳消費或歷史溢繳差額）以 Math.max(0, ...) 夾零封存，
    // 嚴禁跨期偷扣或折抵當期新出帳之 balance 與私帳待繳款。
    const priorNetBilled = (billedExp - stmtExp) - (billedRef - stmtRef);
    const priorUnpaid = Math.max(0, priorNetBilled - sealedRepay);
    const stmtNetBilled = Math.max(0, stmtExp - stmtRef);
    newBalance = Math.max(0, priorUnpaid + stmtNetBilled - activeRepay);
  } else {
    newBalance = Math.max(0, billedExp - billedRef - (sealedRepay + activeRepay));
  }
  const newUnbilled = Math.max(0, unbilledExp - unbilledRef);

  await db.prepare('UPDATE accounts SET balance = ?, unbilled = ? WHERE id = ?')
    .bind(newBalance, newUnbilled, cardId).run();

  return { balance: newBalance, unbilled: newUnbilled };
}

// 自動匹配並修復既有已轉為 is_billed = 1 但尚未綁定 billed_statement_date 之上期延入款 (ADR-0030)
function findMatchingPriorCarryoverTxs<T extends { id: string; amount: number; type: string }>(
  candidates: T[],
  targetNet: number
): T[] {
  const target = Math.round(targetNet);
  if (target <= 0 || candidates.length === 0) return [];
  const vals = candidates.map(c => Math.round(c.type === 'expense' ? Number(c.amount || 0) : -Number(c.amount || 0)));

  // 1. 檢查最新連續前綴是否剛好等於 target
  let prefixSum = 0;
  for (let i = 0; i < candidates.length; i++) {
    prefixSum += vals[i];
    if (prefixSum === target) {
      return candidates.slice(0, i + 1);
    }
  }

  // 2. 檢查單筆完全吻合
  for (let i = 0; i < candidates.length; i++) {
    if (vals[i] === target) return [candidates[i]];
  }

  // 3. 檢查雙筆組合完全吻合
  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      if (vals[i] + vals[j] === target) return [candidates[i], candidates[j]];
    }
  }

  // 4. 檢查三筆組合完全吻合
  const limit3 = Math.min(candidates.length, 25);
  for (let i = 0; i < limit3; i++) {
    for (let j = i + 1; j < limit3; j++) {
      for (let k = j + 1; k < limit3; k++) {
        if (vals[i] + vals[j] + vals[k] === target) return [candidates[i], candidates[j], candidates[k]];
      }
    }
  }

  // 5. 檢查前 18 筆任意子集組合是否等於 target
  const limitSub = Math.min(candidates.length, 18);
  let foundIndices: number[] | null = null;
  function dfs(idx: number, currentSum: number, chosen: number[]) {
    if (foundIndices) return;
    if (currentSum === target && chosen.length > 0) {
      foundIndices = [...chosen];
      return;
    }
    if (idx >= limitSub) return;
    dfs(idx + 1, currentSum + vals[idx], [...chosen, idx]);
    dfs(idx + 1, currentSum, chosen);
  }
  dfs(0, 0, []);
  if (foundIndices) {
    return (foundIndices as number[]).map(idx => candidates[idx]);
  }

  return [];
}

function prepareSettlePriorNonDeferredStatement(db: D1Database, cardId: string, prevStatementDate: string) {
  return db.prepare(`
    UPDATE transactions
    SET is_billed = 1, billed_statement_date = ?
    WHERE account_id = ?
      AND date <= ?
      AND is_billed = 0
      AND defer_to_next_statement = 0
      AND category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
  `).bind(prevStatementDate, cardId, prevStatementDate);
}

// GET /accounts/:id/rollover-preview — 取得結帳日出帳預覽數據與週期全量明細 (ADR-0024, ADR-0030, ADR-0043)
accounts.get('/:id/rollover-preview', async (c) => {
  await ensureAccountsSchema(c.env.DB);
  const userId = c.get('userId');
  const { memberUserIds } = await getUserHousehold(c.env.DB, userId);
  const placeholders = memberUserIds.map(() => '?').join(',');
  const id = c.req.param('id');

  const card = await c.env.DB.prepare(
    `SELECT * FROM accounts WHERE id = ? AND user_id IN (${placeholders}) AND type = 'credit_card'`
  ).bind(id, ...memberUserIds).first<{ id: string; name: string; balance: number; unbilled: number; statement_day: number | null; payment_due_day: number | null; is_joint: number; user_id: string; last_rollover_at?: string | null }>();

  if (!card) return c.json({ success: false, error: '信用卡不存在' }, 404);

  // 權限檢查：個人信用卡出帳作業僅限持卡人本人操作
  if ((card.is_joint === 0 || card.is_joint === null) && card.user_id !== userId) {
    return c.json({ success: false, error: '權限不足：個人信用卡出帳作業僅限持卡人本人操作' }, 403);
  }

  // 強制要求設定每月結帳日 (ADR-0030)
  if (!card.statement_day || card.statement_day < 1 || card.statement_day > 31) {
    return c.json({ success: false, error: '此信用卡尚未設定每月結帳日，請先至帳戶設定填寫結帳日方可進行出帳作業' }, 400);
  }

  const cycleResult = getStatementCycleDates(card.statement_day, card.last_rollover_at);
  const { startDate, endDate, statementDate, prevStatementDate, isPreStatement, preStatementDate, displayText, statusLabel } = cycleResult;

  // 撈取結帳週期全量明細（含當期交易，以及早於起始日且明確勾選延至下期或已歸屬本期出帳之原延入款項，ADR-0030）
  const txQuery = `
    SELECT id, amount, is_shared, type, category, note, date, defer_to_next_statement, is_billed, reimbursement_id, billed_statement_date
    FROM transactions
    WHERE account_id = ?
      AND category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
      AND (
        (date >= ? AND date <= ?)
        OR (date <= ? AND ((is_billed = 0 AND defer_to_next_statement = 1) OR billed_statement_date = ?))
      )
    ORDER BY date DESC, created_at DESC
  `;
  const txParams: (string | number)[] = [id, startDate, endDate, prevStatementDate, statementDate];

  const txsResult = await c.env.DB.prepare(txQuery).bind(...txParams).all();
  let rawTxs = (txsResult.results || []) as Array<{
    id: string;
    amount: number;
    is_shared: number;
    type: string;
    category: string;
    note: string | null;
    date: string;
    defer_to_next_statement: number;
    is_billed: number;
    reimbursement_id: string | null;
    billed_statement_date?: string | null;
  }>;

  // 基礎歷史數據（排除本期候選 txs，使用固定參數條件避免超過 D1 100 綁定參數上限）
  const [baseBilledRes, repayRes, baseUnbilledRes] = await c.env.DB.batch([
    c.env.DB.prepare(`
      SELECT COALESCE(SUM(CASE WHEN type = 'expense' THEN amount ELSE -amount END), 0) as net_billed
      FROM transactions
      WHERE account_id = ? AND is_billed = 1
        AND category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
        AND NOT (
          (date >= ? AND date <= ?)
          OR (date <= ? AND ((is_billed = 0 AND defer_to_next_statement = 1) OR COALESCE(billed_statement_date, '') = ?))
        )
    `).bind(id, startDate, endDate, prevStatementDate, statementDate),
    c.env.DB.prepare(`
      SELECT
        COALESCE(SUM(amount - COALESCE(unbilled_offset, 0)), 0) as total_repay,
        COALESCE(SUM(CASE WHEN is_billed = 1 THEN amount - COALESCE(unbilled_offset, 0) ELSE 0 END), 0) as sealed_repay,
        COALESCE(SUM(CASE WHEN is_billed = 0 THEN amount - COALESCE(unbilled_offset, 0) ELSE 0 END), 0) as active_repay
      FROM transactions
      WHERE account_id = ? AND type = 'income' AND category = '信用卡還款'
    `).bind(id),
    c.env.DB.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN type = 'expense' THEN amount ELSE -amount END), 0) as net_unbilled,
        COUNT(*) as unbilled_count
      FROM transactions
      WHERE account_id = ? AND (is_billed = 0 OR defer_to_next_statement = 1)
        AND category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
        AND NOT (
          (date >= ? AND date <= ?)
          OR (date <= ? AND ((is_billed = 0 AND defer_to_next_statement = 1) OR COALESCE(billed_statement_date, '') = ?))
        )
        AND NOT (date <= ? AND is_billed = 0 AND defer_to_next_statement = 0)
    `).bind(id, startDate, endDate, prevStatementDate, statementDate, prevStatementDate),
  ]);

  let baseNetBilled = Number((baseBilledRes.results?.[0] as any)?.net_billed || 0);
  const totalRepay = Number((repayRes.results?.[0] as any)?.total_repay || 0);
  const sealedRepay = Number((repayRes.results?.[0] as any)?.sealed_repay || 0);
  const activeRepay = Number((repayRes.results?.[0] as any)?.active_repay || 0);
  const baseNetUnbilled = Number((baseUnbilledRes.results?.[0] as any)?.net_unbilled || 0);
  const baseUnbilledCount = Number((baseUnbilledRes.results?.[0] as any)?.unbilled_count || 0);

  // 若存在尚未標記 billed_statement_date 的前期未結清差額（如稍早測試出帳時已轉為 is_billed = 1 之上期延入款），自動匹配歸入本期上期延入
  const alreadyRolledThisStatement = rawTxs.some(t => t.billed_statement_date === statementDate);
  const priorEffectiveRepay = alreadyRolledThisStatement ? sealedRepay : totalRepay;
  const unpaidPriorCarryover = Math.round(baseNetBilled - priorEffectiveRepay);
  if (unpaidPriorCarryover > 0) {
    const priorCandidatesRes = await c.env.DB.prepare(`
      SELECT id, amount, is_shared, type, category, note, date, defer_to_next_statement, is_billed, reimbursement_id, billed_statement_date
      FROM transactions
      WHERE account_id = ?
        AND date <= ?
        AND is_billed = 1
        AND (billed_statement_date IS NULL OR billed_statement_date = '')
        AND category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
      ORDER BY date DESC, created_at DESC
      LIMIT 40
    `).bind(id, prevStatementDate).all();

    const priorCandidates = (priorCandidatesRes.results || []) as typeof rawTxs;
    const matchedPriorTxs = findMatchingPriorCarryoverTxs(priorCandidates, unpaidPriorCarryover);
    if (matchedPriorTxs.length > 0) {
      await c.env.DB.batch(
        matchedPriorTxs.map(t =>
          c.env.DB.prepare('UPDATE transactions SET billed_statement_date = ? WHERE id = ?').bind(statementDate, t.id)
        )
      );
      const matchedNet = matchedPriorTxs.reduce(
        (s, t) => s + (t.type === 'expense' ? Number(t.amount || 0) : -Number(t.amount || 0)),
        0
      );
      baseNetBilled -= matchedNet;
      rawTxs = [
        ...rawTxs,
        ...matchedPriorTxs.map(t => ({ ...t, billed_statement_date: statementDate })),
      ].sort((a, b) => b.date.localeCompare(a.date));
    }
  }

  // 判定本期是否已執行過出帳作業 (是否有任何本期消費已是 is_billed = 1)
  const hasRolledCycle = rawTxs.some(t => Number(t.is_billed) === 1);

  // 標記交易的上期延入與初始延期狀態 (ADR-0030: 上期延入預設列入計算，當期維持目前標記)
  const enrichedTxs = determineEnrichedTransactionStates(rawTxs, statementDate, prevStatementDate, hasRolledCycle);

  // 本期未被標記為延期之項目
  const activeTxs = enrichedTxs.filter(t => !t.is_initially_deferred);
  const expenseTxs = activeTxs.filter(t => t.type === 'expense');
  const refundTxs = activeTxs.filter(t => t.type === 'income');

  // 計算總支出、刷退、出帳淨額與公私帳拆解（ADR-0029：公帳已報銷者轉列個人自負，刷退優先折抵公帳）
  const { totalExpense, totalRefund, netRolledAmount, sharedDebt, personalDebt } = calculateRolloverDebtBreakdown(activeTxs);

  const currentBalance = Number(card.balance || 0);
  const currentUnbilled = Number(card.unbilled || 0);

  const deferredTxs = enrichedTxs.filter(t => t.is_initially_deferred);
  const deferredNet = deferredTxs.reduce((s, t) => s + (t.type === 'expense' ? Number(t.amount || 0) : -Number(t.amount || 0)), 0);

  // ADR-0045：前期已結清帳單之負差額以 Math.max(0, ...) 夾零封存，不跨期偷扣本期新出帳之 projectedBalance
  const priorUnpaidForPreview = Math.max(0, baseNetBilled - priorEffectiveRepay);
  const inCycleActiveRepay = alreadyRolledThisStatement ? activeRepay : 0;
  const projectedBalance = Math.max(0, priorUnpaidForPreview + netRolledAmount - inCycleActiveRepay);
  const projectedUnbilled = Math.max(0, baseNetUnbilled + deferredNet);

  const priorDeferredCount = enrichedTxs.filter(t => t.is_prior_deferred).length;

  return c.json({
    success: true,
    data: {
      card: {
        id: card.id,
        name: card.name,
        statement_day: card.statement_day,
        payment_due_day: card.payment_due_day,
        balance: currentBalance,
        unbilled: currentUnbilled,
      },
      startDate,
      endDate,
      displayText,
      statusLabel,
      statementDate,
      prevStatementDate,
      isPreStatement,
      preStatementDate,
      totalExpense,
      totalRefund,
      netRolledAmount,
      sharedDebt,
      personalDebt,
      baseNetBilled,
      totalRepay,
      baseNetUnbilled,
      baseUnbilledCount,
      projectedBalance,
      projectedUnbilled,
      hasRolledCycle,
      priorDeferredCount,
      txCount: expenseTxs.length,
      refundCount: refundTxs.length,
      transactions: enrichedTxs,
    }
  });
});

// POST /accounts/:id/rollover-statement — 結帳日出帳作業 (週期全量透視與真實明細冪等重算，ADR-0024, ADR-0030)
accounts.post('/:id/rollover-statement', async (c) => {
  await ensureAccountsSchema(c.env.DB);
  const userId = c.get('userId');
  const { memberUserIds } = await getUserHousehold(c.env.DB, userId);
  const placeholders = memberUserIds.map(() => '?').join(',');
  const id = c.req.param('id');

  const card = await c.env.DB.prepare(
    `SELECT * FROM accounts WHERE id = ? AND user_id IN (${placeholders}) AND type = 'credit_card'`
  ).bind(id, ...memberUserIds).first<{ id: string; name: string; balance: number; unbilled: number; statement_day: number | null; is_joint: number; user_id: string; last_rollover_at?: string | null }>();

  if (!card) return c.json({ success: false, error: '信用卡不存在' }, 404);

  // 權限檢查：個人信用卡出帳作業僅限持卡人本人操作
  if ((card.is_joint === 0 || card.is_joint === null) && card.user_id !== userId) {
    return c.json({ success: false, error: '權限不足：個人信用卡出帳作業僅限持卡人本人操作' }, 403);
  }

  // 讀取前端可選傳入之 deferredTxIds
  let deferredTxIds: string[] = [];
  try {
    const body = await c.req.json().catch(() => ({}));
    if (Array.isArray(body?.deferredTxIds)) {
      deferredTxIds = body.deferredTxIds.map(String);
    }
  } catch {
    // ignore
  }
  const deferredSet = new Set(deferredTxIds);

  // 強制要求設定每月結帳日 (ADR-0030)
  if (!card.statement_day || card.statement_day < 1 || card.statement_day > 31) {
    return c.json({ success: false, error: '此信用卡尚未設定每月結帳日，請先至帳戶設定填寫結帳日方可進行出帳作業' }, 400);
  }

  const { startDate, endDate, statementDate, prevStatementDate, displayText, statusLabel } = getStatementCycleDates(card.statement_day, card.last_rollover_at);

  // 撈取結帳週期全量明細（含當期交易，以及早於起始日且明確勾選延至下期或已歸屬本期出帳之原延入款項，ADR-0030）
  const cycleQuery = `
    SELECT id, amount, is_shared, type, date, billed_statement_date
    FROM transactions
    WHERE account_id = ?
      AND category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
      AND (
        (date >= ? AND date <= ?)
        OR (date <= ? AND ((is_billed = 0 AND defer_to_next_statement = 1) OR billed_statement_date = ?))
      )
  `;
  const cycleParams: (string | number)[] = [id, startDate, endDate, prevStatementDate, statementDate];

  const cycleTxsResult = await c.env.DB.prepare(cycleQuery).bind(...cycleParams).all();
  let cycleTxs = (cycleTxsResult.results || []) as Array<{ id: string; amount: number; is_shared: number; type: string; date: string; billed_statement_date?: string | null }>;
  const alreadyRolledThisStatement = cycleTxs.some(t => t.billed_statement_date === statementDate);

  // 若直接呼叫 rollover-statement（未先經 preview）且存在尚未標記 billed_statement_date 的前期未結清差額，同步匹配歸入本期（固定參數避免 D1 100 參數上限）
  const [baseBilledRes, repayRes] = await c.env.DB.batch([
    c.env.DB.prepare(`
      SELECT COALESCE(SUM(CASE WHEN type = 'expense' THEN amount ELSE -amount END), 0) as net_billed
      FROM transactions
      WHERE account_id = ? AND is_billed = 1
        AND category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
        AND NOT (
          (date >= ? AND date <= ?)
          OR (date <= ? AND ((is_billed = 0 AND defer_to_next_statement = 1) OR COALESCE(billed_statement_date, '') = ?))
        )
    `).bind(id, startDate, endDate, prevStatementDate, statementDate),
    c.env.DB.prepare(`
      SELECT
        COALESCE(SUM(amount - COALESCE(unbilled_offset, 0)), 0) as total_repay,
        COALESCE(SUM(CASE WHEN is_billed = 1 THEN amount - COALESCE(unbilled_offset, 0) ELSE 0 END), 0) as sealed_repay
      FROM transactions
      WHERE account_id = ? AND type = 'income' AND category = '信用卡還款'
    `).bind(id),
  ]);
  const priorEffectiveRepay = alreadyRolledThisStatement
    ? Number((repayRes.results?.[0] as any)?.sealed_repay || 0)
    : Number((repayRes.results?.[0] as any)?.total_repay || 0);
  const unpaidPriorCarryover = Math.round(
    Number((baseBilledRes.results?.[0] as any)?.net_billed || 0) - priorEffectiveRepay
  );
  if (unpaidPriorCarryover > 0) {
    const priorCandidatesRes = await c.env.DB.prepare(`
      SELECT id, amount, is_shared, type, date
      FROM transactions
      WHERE account_id = ?
        AND date <= ?
        AND is_billed = 1
        AND (billed_statement_date IS NULL OR billed_statement_date = '')
        AND category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
      ORDER BY date DESC, created_at DESC
      LIMIT 40
    `).bind(id, prevStatementDate).all();
    const matchedPriorTxs = findMatchingPriorCarryoverTxs(
      (priorCandidatesRes.results || []) as typeof cycleTxs,
      unpaidPriorCarryover
    );
    if (matchedPriorTxs.length > 0) {
      cycleTxs = [...cycleTxs, ...matchedPriorTxs];
    }
  }

  if (cycleTxs.length === 0 && deferredTxIds.length === 0) {
    return c.json({ success: false, error: '目前結帳週期內無任何刷卡記錄' }, 400);
  }

  const batchStatements: any[] = [];

  // 1. 更新指定延期之項目：defer_to_next_statement = 1, is_billed = 0, billed_statement_date = NULL
  for (const deferredId of deferredTxIds) {
    batchStatements.push(
      c.env.DB.prepare('UPDATE transactions SET defer_to_next_statement = 1, is_billed = 0, billed_statement_date = NULL WHERE id = ? AND account_id = ?').bind(deferredId, id)
    );
  }

  // 2. 更新本期其餘非延期項目：defer_to_next_statement = 0, is_billed = 1, billed_statement_date = statementDate
  const nonDeferredTxs = cycleTxs.filter(t => !deferredSet.has(t.id));
  for (const tx of nonDeferredTxs) {
    batchStatements.push(
      c.env.DB.prepare('UPDATE transactions SET defer_to_next_statement = 0, is_billed = 1, billed_statement_date = ? WHERE id = ? AND account_id = ?').bind(statementDate, tx.id, id)
    );
  }

  // 2.5 將早於本期起始日且未勾選延至下期之歷史未結明細標記為已出帳，移出未出帳並歸入已出帳待繳款 (ADR-0043)
  if (prevStatementDate) {
    batchStatements.push(prepareSettlePriorNonDeferredStatement(c.env.DB, id, prevStatementDate));
  }

  // 3. 同步結算前期已沖抵的還款流水（首次執行本期出帳時，將出帳前已發生之前期帳單還款封存為 is_billed = 1；同週期重複執行出帳則保留出帳後新增之當期還款為 is_billed = 0）
  if (!alreadyRolledThisStatement) {
    batchStatements.push(
      c.env.DB.prepare("UPDATE transactions SET is_billed = 1 WHERE account_id = ? AND category = '信用卡還款' AND is_billed = 0").bind(id)
    );
  }

  // 4. 記錄最後出帳時間戳記
  batchStatements.push(
    c.env.DB.prepare('UPDATE accounts SET last_rollover_at = CURRENT_TIMESTAMP WHERE id = ?').bind(id)
  );

  await c.env.DB.batch(batchStatements);

  // 5. 全量真實明細冪等重算 (Ground-Truth Recalculation)
  const { balance: newBalance, unbilled: newUnbilled } = await recalculateCardBalances(c.env.DB, id);

  const expResults = nonDeferredTxs.filter(t => t.type === 'expense');
  const refResults = nonDeferredTxs.filter(t => t.type === 'income');
  const totalExpense = expResults.reduce((s, t) => s + Number(t.amount || 0), 0);
  const totalRefund = refResults.reduce((s, t) => s + Number(t.amount || 0), 0);
  const netRolledAmount = Math.max(0, totalExpense - totalRefund);

  let message = '';
  if (nonDeferredTxs.length > 0) {
    message = `帳單出帳作業完成！本期結算 ${expResults.length} 筆消費${totalRefund > 0 ? ` (扣除刷退 NT$ ${totalRefund.toLocaleString()})` : ''}，淨額 NT$ ${netRolledAmount.toLocaleString()} 已轉入已出帳待繳款。${deferredTxIds.length > 0 ? `（另有 ${deferredTxIds.length} 筆消費已延至下期）` : ''}`;
  } else {
    message = `已成功將 ${deferredTxIds.length} 筆消費延至下期帳單。本期無其他需出帳之項目。`;
  }

  return c.json({
    success: true,
    data: {
      id,
      balance: newBalance,
      unbilled: newUnbilled,
      rolledAmount: netRolledAmount,
      totalExpense,
      totalRefund,
      txCount: expResults.length,
      refundCount: refResults.length,
      deferredCount: deferredTxIds.length,
      startDate,
      endDate,
      displayText,
      statusLabel,
      statementDate,
      prevStatementDate,
      message,
    }
  });
});

export function calculateCardCutoffDates(statementDay: number | null | undefined, lastRolloverAt?: string | null): { cutoffStatementDate: string; prevCutoffStatementDate: string } {
  let cutoffStatementDate = '';
  let prevCutoffStatementDate = '';
  if (statementDay && statementDay >= 1 && statementDay <= 31) {
    const taipeiDateStr = getTaipeiDateString();
    const [currYear, currMonth, currDay] = taipeiDateStr.split('-').map(Number);
    let cutoffYear = currYear;
    let cutoffMonth = currMonth;

    // 若當前日尚未到達結帳日 (currDay < statementDay)，則基準結帳日為上個月結帳日
    if (currDay < statementDay) {
      cutoffMonth -= 1;
      if (cutoffMonth === 0) {
        cutoffMonth = 12;
        cutoffYear -= 1;
      }
    }

    // 檢查本期結帳日是否已經由使用者手動執行過「出帳作業」(last_rollover_at >= S_cutoff)
    const tentativeLastDay = new Date(cutoffYear, cutoffMonth, 0).getDate();
    const tentativeDay = Math.min(statementDay, tentativeLastDay);
    const tentativeCutoff = `${cutoffYear}-${String(cutoffMonth).padStart(2, '0')}-${String(tentativeDay).padStart(2, '0')}`;

    let lastRolloverDateStr = '';
    if (lastRolloverAt) {
      const raw = String(lastRolloverAt).trim();
      const iso = raw.includes('T') ? raw : raw.replace(' ', 'T') + 'Z';
      const d = new Date(iso);
      if (!isNaN(d.getTime())) {
        lastRolloverDateStr = getTaipeiDateString(d);
      }
    }

    if (currDay >= statementDay && (!lastRolloverDateStr || lastRolloverDateStr < tentativeCutoff)) {
      cutoffMonth -= 1;
      if (cutoffMonth === 0) {
        cutoffMonth = 12;
        cutoffYear -= 1;
      }
    }

    const lastDayOfMonth = new Date(cutoffYear, cutoffMonth, 0).getDate();
    const day = Math.min(statementDay, lastDayOfMonth);
    cutoffStatementDate = `${cutoffYear}-${String(cutoffMonth).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

    let prevYear = cutoffYear;
    let prevMonth = cutoffMonth - 1;
    if (prevMonth === 0) {
      prevMonth = 12;
      prevYear -= 1;
    }
    const prevLastDay = new Date(prevYear, prevMonth, 0).getDate();
    const prevDay = Math.min(statementDay, prevLastDay);
    prevCutoffStatementDate = `${prevYear}-${String(prevMonth).padStart(2, '0')}-${String(prevDay).padStart(2, '0')}`;
  }
  return { cutoffStatementDate, prevCutoffStatementDate };
}

const SYSTEM_CATEGORIES_SET = new Set(['信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷']);

// 批次唯讀計算多張信用卡之未出帳淨額與公私帳欠款分流（零資料庫寫入，單次 SQL 批次讀取，ADR-0023 & ADR-0025）
export async function computeCreditCardsReadOnlyMetrics(
  db: D1Database,
  cards: Array<{ id: string; balance?: number; unbilled?: number; statement_day?: number | null; last_rollover_at?: string | null }>
): Promise<Map<string, {
  balance: number;
  unbilled: number;
  billed_shared_debt: number;
  billed_personal_debt: number;
  unbilled_shared_debt: number;
  unbilled_personal_debt: number;
  shared_debt: number;
  personal_debt: number;
}>> {
  const result = new Map<string, {
    balance: number;
    unbilled: number;
    billed_shared_debt: number;
    billed_personal_debt: number;
    unbilled_shared_debt: number;
    unbilled_personal_debt: number;
    shared_debt: number;
    personal_debt: number;
  }>();
  if (!cards || cards.length === 0) return result;

  // ADR-0034 & ADR-0037：改由 SQL 端以單一聚合查詢取得各卡分類加總（每卡僅回傳一列），
  // 並針對已執行出帳作業之信用卡（具有 billed_statement_date）以當期最新帳單（含上期未結清延入）作為獨立結算邊界，
  // 阻斷已結清前期歷史還款歸屬差額或後期家庭中心報銷改標跨期侵蝕當期公私帳拆解。
  type CardAgg = {
    unb_exp_shared: number; unb_exp_personal: number;
    unb_ref_shared: number; unb_ref_personal: number;
    unb_repay_shared: number; unb_repay_personal: number;
    bil_exp_shared: number; bil_exp_personal: number;
    bil_ref_shared: number; bil_ref_personal: number;
    bil_repay_shared: number; bil_repay_personal: number;
    has_stmt: number;
    stmt_exp_shared: number; stmt_exp_personal: number;
    stmt_ref_shared: number; stmt_ref_personal: number;
    stmt_repay_shared: number; stmt_repay_personal: number;
  };
  const cardCutoffs = cards.map((card) => ({
    card,
    ...calculateCardCutoffDates(card.statement_day, card.last_rollover_at),
  }));

  const aggByIndex = new Map<number, CardAgg>();
  const CHUNK = 20; // 每卡 4 個綁定參數，D1 單語句上限 100
  const aggStmts: D1PreparedStatement[] = [];
  for (let start = 0; start < cardCutoffs.length; start += CHUNK) {
    const slice = cardCutoffs.slice(start, start + CHUNK);
    const values = slice.map(() => '(?,?,?,?)').join(',');
    const binds: Array<string | number> = [];
    slice.forEach((cc, i) => binds.push(start + i, cc.card.id, cc.cutoffStatementDate, cc.prevCutoffStatementDate));
    aggStmts.push(db.prepare(`
      WITH c(idx, card_id, cutoff, prev) AS (VALUES ${values}),
      m AS (
        SELECT
          c.idx AS idx,
          c.card_id AS card_id,
          c.cutoff AS cutoff,
          c.prev AS prev,
          MAX(
            CASE
              WHEN x.is_billed = 1
                AND x.defer_to_next_statement = 0
                AND x.billed_statement_date IS NOT NULL
                AND TRIM(x.billed_statement_date) <> ''
              THEN TRIM(x.billed_statement_date)
              ELSE NULL
            END
          ) AS latest_stmt,
          MAX(CASE WHEN x.is_billed = 1 THEN 1 ELSE 0 END) AS has_any_billed
        FROM c
        LEFT JOIN transactions x ON x.account_id = c.card_id
        GROUP BY c.idx, c.card_id, c.cutoff, c.prev
      ),
      t AS (
        SELECT
          m.idx AS idx,
          m.latest_stmt AS latest_stmt,
          x.type AS type,
          x.amount AS amount,
          x.is_billed AS is_billed,
          TRIM(COALESCE(x.billed_statement_date, '')) AS billed_stmt,
          CASE WHEN x.category = '信用卡還款' THEN 1 ELSE 0 END AS is_repay,
          CASE WHEN x.category IN ('內部轉帳', 'ATM提款', '公帳代墊報銷') THEN 1 ELSE 0 END AS is_sys,
          CASE WHEN x.is_shared = 1 THEN 1 ELSE 0 END AS shared_raw,
          CASE WHEN x.reimbursement_id IS NOT NULL AND TRIM(x.reimbursement_id) <> '' THEN 1 ELSE 0 END AS reimb,
          COALESCE(x.unbilled_offset, 0) AS off,
          CASE
            WHEN x.defer_to_next_statement = 1 THEN 1
            WHEN m.latest_stmt IS NOT NULL OR COALESCE(m.has_any_billed, 0) = 0 THEN
              CASE WHEN x.is_billed = 0 THEN 1 ELSE 0 END
            WHEN m.cutoff <> '' AND m.prev <> '' THEN
              CASE WHEN x.date > m.cutoff THEN 1 ELSE 0 END
            ELSE
              CASE WHEN x.is_billed = 0 THEN 1 ELSE 0 END
          END AS unb
        FROM m
        JOIN transactions x ON x.account_id = m.card_id
      ),
      s AS (
        SELECT *,
          CASE WHEN shared_raw = 1 AND NOT (type = 'expense' AND reimb = 1) THEN 1 ELSE 0 END AS shared_eff,
          CASE WHEN latest_stmt IS NOT NULL AND unb = 0 AND billed_stmt = latest_stmt THEN 1 ELSE 0 END AS in_stmt
        FROM t
      )
      SELECT
        idx,
        COALESCE(SUM(CASE WHEN is_repay = 0 AND is_sys = 0 AND unb = 1 AND type = 'expense' AND shared_eff = 1 THEN amount END), 0) AS unb_exp_shared,
        COALESCE(SUM(CASE WHEN is_repay = 0 AND is_sys = 0 AND unb = 1 AND type = 'expense' AND shared_eff = 0 THEN amount END), 0) AS unb_exp_personal,
        COALESCE(SUM(CASE WHEN is_repay = 0 AND is_sys = 0 AND unb = 1 AND type = 'income' AND shared_eff = 1 THEN amount END), 0) AS unb_ref_shared,
        COALESCE(SUM(CASE WHEN is_repay = 0 AND is_sys = 0 AND unb = 1 AND type = 'income' AND shared_eff = 0 THEN amount END), 0) AS unb_ref_personal,
        COALESCE(SUM(CASE WHEN is_repay = 1 AND shared_raw = 1 THEN MIN(amount, off) END), 0) AS unb_repay_shared,
        COALESCE(SUM(CASE WHEN is_repay = 1 AND shared_raw = 0 THEN MIN(amount, off) END), 0) AS unb_repay_personal,
        COALESCE(SUM(CASE WHEN is_repay = 0 AND is_sys = 0 AND unb = 0 AND type = 'expense' AND shared_eff = 1 THEN amount END), 0) AS bil_exp_shared,
        COALESCE(SUM(CASE WHEN is_repay = 0 AND is_sys = 0 AND unb = 0 AND type = 'expense' AND shared_eff = 0 THEN amount END), 0) AS bil_exp_personal,
        COALESCE(SUM(CASE WHEN is_repay = 0 AND is_sys = 0 AND unb = 0 AND type = 'income' AND shared_eff = 1 THEN amount END), 0) AS bil_ref_shared,
        COALESCE(SUM(CASE WHEN is_repay = 0 AND is_sys = 0 AND unb = 0 AND type = 'income' AND shared_eff = 0 THEN amount END), 0) AS bil_ref_personal,
        COALESCE(SUM(CASE WHEN is_repay = 1 AND shared_raw = 1 THEN MAX(0, amount - MIN(amount, off)) END), 0) AS bil_repay_shared,
        COALESCE(SUM(CASE WHEN is_repay = 1 AND shared_raw = 0 THEN MAX(0, amount - MIN(amount, off)) END), 0) AS bil_repay_personal,
        MAX(CASE WHEN latest_stmt IS NOT NULL THEN 1 ELSE 0 END) AS has_stmt,
        COALESCE(SUM(CASE WHEN is_repay = 0 AND is_sys = 0 AND in_stmt = 1 AND type = 'expense' AND shared_eff = 1 THEN amount END), 0) AS stmt_exp_shared,
        COALESCE(SUM(CASE WHEN is_repay = 0 AND is_sys = 0 AND in_stmt = 1 AND type = 'expense' AND shared_eff = 0 THEN amount END), 0) AS stmt_exp_personal,
        COALESCE(SUM(CASE WHEN is_repay = 0 AND is_sys = 0 AND in_stmt = 1 AND type = 'income' AND shared_eff = 1 THEN amount END), 0) AS stmt_ref_shared,
        COALESCE(SUM(CASE WHEN is_repay = 0 AND is_sys = 0 AND in_stmt = 1 AND type = 'income' AND shared_eff = 0 THEN amount END), 0) AS stmt_ref_personal,
        COALESCE(SUM(CASE WHEN is_repay = 1 AND is_billed = 0 AND shared_raw = 1 THEN MAX(0, amount - MIN(amount, off)) END), 0) AS stmt_repay_shared,
        COALESCE(SUM(CASE WHEN is_repay = 1 AND is_billed = 0 AND shared_raw = 0 THEN MAX(0, amount - MIN(amount, off)) END), 0) AS stmt_repay_personal
      FROM s
      GROUP BY idx
    `).bind(...binds));
  }
  const aggResults = aggStmts.length === 1 ? [await aggStmts[0].all<CardAgg & { idx: number }>()] : await db.batch<CardAgg & { idx: number }>(aggStmts);
  for (const res of aggResults) {
    for (const row of (res.results || [])) aggByIndex.set(row.idx, row);
  }

  const ZERO_AGG: CardAgg = {
    unb_exp_shared: 0, unb_exp_personal: 0, unb_ref_shared: 0, unb_ref_personal: 0,
    unb_repay_shared: 0, unb_repay_personal: 0,
    bil_exp_shared: 0, bil_exp_personal: 0, bil_ref_shared: 0, bil_ref_personal: 0,
    bil_repay_shared: 0, bil_repay_personal: 0,
    has_stmt: 0,
    stmt_exp_shared: 0, stmt_exp_personal: 0, stmt_ref_shared: 0, stmt_ref_personal: 0,
    stmt_repay_shared: 0, stmt_repay_personal: 0,
  };

  for (let cardIdx = 0; cardIdx < cards.length; cardIdx++) {
    const card = cards[cardIdx];
    const agg = aggByIndex.get(cardIdx) || ZERO_AGG;

    const unbilledExpShared = Number(agg.unb_exp_shared);
    const unbilledExpPersonal = Number(agg.unb_exp_personal);
    const unbilledRefShared = Number(agg.unb_ref_shared);
    const unbilledRefPersonal = Number(agg.unb_ref_personal);
    const unbilledRepayShared = Number(agg.unb_repay_shared);

    const billedExpShared = Number(agg.bil_exp_shared);
    const billedRefShared = Number(agg.bil_ref_shared);
    const billedRepayShared = Number(agg.bil_repay_shared);

    const totalUnbilledExp = unbilledExpShared + unbilledExpPersonal;
    const totalUnbilledRef = unbilledRefShared + unbilledRefPersonal;
    const newUnbilled = Math.max(0, totalUnbilledExp - totalUnbilledRef);
    const cardBalance = Number(card.balance || 0);

    // 未出帳公私帳分流 (保證和等於 newUnbilled)
    const netUnbilledShared = Math.max(0, unbilledExpShared - unbilledRefShared - unbilledRepayShared);
    const unbilled_shared_debt = Math.min(newUnbilled, netUnbilledShared);
    const unbilled_personal_debt = Math.max(0, newUnbilled - unbilled_shared_debt);

    // 已出帳公私帳分流 (保證和等於 cardBalance，ADR-0037 當期帳單獨立結算邊界)
    let billed_shared_debt = 0;
    let billed_personal_debt = 0;
    if (Number(agg.has_stmt) === 1) {
      const stmtExpShared = Number(agg.stmt_exp_shared);
      const stmtExpPersonal = Number(agg.stmt_exp_personal);
      const stmtRefShared = Number(agg.stmt_ref_shared);
      const stmtRefPersonal = Number(agg.stmt_ref_personal);
      const stmtRepayShared = Number(agg.stmt_repay_shared);
      const stmtRepayPersonal = Number(agg.stmt_repay_personal);

      const stmtNet = Math.max(0, (stmtExpShared + stmtExpPersonal) - (stmtRefShared + stmtRefPersonal));
      const stmtShared = Math.min(stmtNet, Math.max(0, stmtExpShared - stmtRefShared));
      const stmtPersonal = Math.max(0, stmtNet - stmtShared);

      // 依 FIFO 還款原則：所有還款必先沖抵前期未結清餘額，剩餘才沖抵當期帳單 (stmtNet)
      // 因此前期尚未結清之延入餘額恆為 max(0, cardBalance - stmtNet)，當期已沖抵還款額恆為 max(0, stmtNet - cardBalance)
      const priorUnpaid = Math.max(0, cardBalance - stmtNet);
      const paidTowardStmt = Math.max(0, stmtNet - cardBalance);

      const priorHistoricalShared = Math.max(
        0,
        (billedExpShared - stmtExpShared) - (billedRefShared - stmtRefShared) - (billedRepayShared - stmtRepayShared)
      );
      const priorCarryShared = Math.min(priorUnpaid, priorHistoricalShared);
      const priorCarryPersonal = Math.max(0, priorUnpaid - priorCarryShared);

      const effRepayShared = Math.min(paidTowardStmt, stmtRepayShared);
      const effRepayPersonal = Math.min(paidTowardStmt - effRepayShared, stmtRepayPersonal);

      const remShared = Math.max(0, stmtShared + priorCarryShared - effRepayShared);
      const remPersonal = Math.max(0, stmtPersonal + priorCarryPersonal - effRepayPersonal);

      billed_shared_debt = Math.min(cardBalance, remShared);
      billed_personal_debt = Math.max(0, cardBalance - billed_shared_debt);
      if (billed_personal_debt > remPersonal) {
        billed_personal_debt = Math.min(cardBalance, remPersonal);
        billed_shared_debt = Math.max(0, cardBalance - billed_personal_debt);
      }
    } else {
      const netBilledShared = Math.max(0, billedExpShared - billedRefShared - billedRepayShared);
      billed_shared_debt = Math.min(cardBalance, netBilledShared);
      billed_personal_debt = Math.max(0, cardBalance - billed_shared_debt);
    }

    const shared_debt = billed_shared_debt + unbilled_shared_debt;
    const personal_debt = billed_personal_debt + unbilled_personal_debt;

    result.set(card.id, {
      balance: cardBalance,
      unbilled: newUnbilled,
      billed_shared_debt,
      billed_personal_debt,
      unbilled_shared_debt,
      unbilled_personal_debt,
      shared_debt,
      personal_debt,
    });
  }

  return result;
}

export async function reconcileCreditCardUnbilled(db: D1Database, cardId: string) {
  await ensureAccountsSchema(db);
  const card = await db.prepare(
    `SELECT id, name, balance, unbilled, statement_day, last_rollover_at, is_joint, user_id FROM accounts WHERE id = ? AND type = 'credit_card'`
  ).bind(cardId).first<{ id: string; name: string; balance: number; unbilled: number; statement_day: number | null; last_rollover_at?: string | null; is_joint: number; user_id: string }>();

  if (!card) return null;

  // 計算最近一次已發生之基準結帳日 (cutoffStatementDate, S_cutoff) 與上一個結帳日 (prevCutoffStatementDate, S_prev)
  const { cutoffStatementDate, prevCutoffStatementDate } = calculateCardCutoffDates(card.statement_day, card.last_rollover_at);

  // 1. 確保勾選延至下期之交易維持未出帳 (is_billed = 0, ADR-0028, ADR-0030)
  await db.prepare(`
    UPDATE transactions
    SET is_billed = 0
    WHERE account_id = ?
      AND category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
      AND defer_to_next_statement = 1
  `).bind(cardId).run();

  // 2. 當期未出帳之消費支出與刷退收入總額 (與 recalculateCardBalances 完全一致之真實明細聚合)
  const [expenseRes, refundRes] = await db.batch([
    db.prepare(`
      SELECT COALESCE(SUM(amount), 0) as total
      FROM transactions
      WHERE account_id = ? AND type = 'expense' AND (is_billed = 0 OR defer_to_next_statement = 1)
        AND category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
    `).bind(cardId),
    db.prepare(`
      SELECT COALESCE(SUM(amount), 0) as total
      FROM transactions
      WHERE account_id = ? AND type = 'income' AND (is_billed = 0 OR defer_to_next_statement = 1)
        AND category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
    `).bind(cardId),
  ]);

  const expenseRow = (expenseRes.results?.[0] as { total: number } | undefined);
  const refundRow = (refundRes.results?.[0] as { total: number } | undefined);
  const totalExp = expenseRow ? Number(expenseRow.total) : 0;
  const totalRef = refundRow ? Number(refundRow.total) : 0;

  // 純粹未出帳淨額 = MAX(0, 當期未出帳消費 - 當期未出帳刷退)，不扣減 unbilled_offset 以免溢扣上期繳卡費
  const newUnbilled = Math.max(0, totalExp - totalRef);

  // 更新 accounts.unbilled
  await db.prepare('UPDATE accounts SET unbilled = ? WHERE id = ?')
    .bind(newUnbilled, cardId).run();

  // 重算雙層公私債務指標 (ADR-0025)
  const metricsMap = await computeCreditCardsReadOnlyMetrics(db, [{ ...card, unbilled: newUnbilled }]);
  const m = metricsMap.get(card.id);

  return {
    id: card.id,
    name: card.name,
    balance: card.balance,
    unbilled: newUnbilled,
    billed_shared_debt: m?.billed_shared_debt || 0,
    billed_personal_debt: m?.billed_personal_debt || 0,
    unbilled_shared_debt: m?.unbilled_shared_debt || 0,
    unbilled_personal_debt: m?.unbilled_personal_debt || 0,
    shared_debt: m?.shared_debt || 0,
    personal_debt: m?.personal_debt || 0,
    cutoffStatementDate,
    prevCutoffStatementDate,
  };
}

// GET /accounts/:id/reconcile-preview — 信用卡未出帳校準預覽（純唯讀試算，零資料庫寫入）
accounts.get('/:id/reconcile-preview', async (c) => {
  await ensureAccountsSchema(c.env.DB);
  const userId = c.get('userId');
  const { memberUserIds } = await getUserHousehold(c.env.DB, userId);
  const placeholders = memberUserIds.map(() => '?').join(',');
  const id = c.req.param('id');

  const card = await c.env.DB.prepare(
    `SELECT id, name, balance, unbilled, statement_day, payment_due_day, last_rollover_at, is_joint, user_id
     FROM accounts WHERE id = ? AND user_id IN (${placeholders}) AND type = 'credit_card'`
  ).bind(id, ...memberUserIds).first<{
    id: string;
    name: string;
    balance: number;
    unbilled: number;
    statement_day: number | null;
    payment_due_day: number | null;
    last_rollover_at?: string | null;
    is_joint: number;
    user_id: string;
  }>();

  if (!card) return c.json({ success: false, error: '信用卡不存在或無權限' }, 404);

  // 權限檢查：個人信用卡校準預覽僅限持卡人本人操作
  if ((card.is_joint === 0 || card.is_joint === null) && card.user_id !== userId) {
    return c.json({ success: false, error: '權限不足：個人信用卡校準僅限持卡人本人操作' }, 403);
  }

  const hasStatementDay = Boolean(card.statement_day && card.statement_day >= 1 && card.statement_day <= 31);
  const cycleInfo = hasStatementDay
    ? getStatementCycleDates(card.statement_day, card.last_rollover_at)
    : null;
  const prevStatementDate = cycleInfo?.prevStatementDate || null;

  const [txsRes, aggRes] = await c.env.DB.batch([
    c.env.DB.prepare(`
      SELECT id, amount, is_shared, type, category, note, date, defer_to_next_statement, is_billed, reimbursement_id, billed_statement_date
      FROM transactions
      WHERE account_id = ?
        AND (is_billed = 0 OR defer_to_next_statement = 1)
        AND category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
      ORDER BY date DESC, created_at DESC
    `).bind(id),
    c.env.DB.prepare(`
      WITH m AS (
        SELECT MAX(CASE
          WHEN category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
            AND is_billed = 1 AND defer_to_next_statement = 0
            AND TRIM(COALESCE(billed_statement_date, '')) != ''
          THEN TRIM(billed_statement_date)
        END) AS latest_stmt
        FROM transactions
        WHERE account_id = ?
      )
      SELECT
        m.latest_stmt AS latest_stmt,
        COALESCE(SUM(CASE
          WHEN x.category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
            AND x.is_billed = 1 AND x.defer_to_next_statement = 0 AND x.type = 'expense'
          THEN x.amount END), 0) AS billed_exp,
        COALESCE(SUM(CASE
          WHEN x.category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
            AND x.is_billed = 1 AND x.defer_to_next_statement = 0 AND x.type = 'income'
          THEN x.amount END), 0) AS billed_ref,
        COALESCE(SUM(CASE
          WHEN x.category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
            AND x.is_billed = 1 AND x.defer_to_next_statement = 0
            AND m.latest_stmt IS NOT NULL AND TRIM(COALESCE(x.billed_statement_date, '')) = m.latest_stmt
            AND x.type = 'expense'
          THEN x.amount END), 0) AS stmt_exp,
        COALESCE(SUM(CASE
          WHEN x.category NOT IN ('信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷')
            AND x.is_billed = 1 AND x.defer_to_next_statement = 0
            AND m.latest_stmt IS NOT NULL AND TRIM(COALESCE(x.billed_statement_date, '')) = m.latest_stmt
            AND x.type = 'income'
          THEN x.amount END), 0) AS stmt_ref,
        COALESCE(SUM(CASE
          WHEN x.category = '信用卡還款' AND x.type = 'income' AND x.is_billed = 1
          THEN MAX(0, x.amount - MIN(x.amount, COALESCE(x.unbilled_offset, 0))) END), 0) AS sealed_repay,
        COALESCE(SUM(CASE
          WHEN x.category = '信用卡還款' AND x.type = 'income' AND x.is_billed = 0
          THEN MAX(0, x.amount - MIN(x.amount, COALESCE(x.unbilled_offset, 0))) END), 0) AS active_repay
      FROM m
      LEFT JOIN transactions x ON x.account_id = ?
    `).bind(id, id),
  ]);

  const allUnbilledCandidates = (txsRes.results || []) as Array<{
    id: string;
    amount: number;
    is_shared: number;
    type: string;
    category: string;
    note: string | null;
    date: string;
    defer_to_next_statement: number;
    is_billed: number;
    reimbursement_id: string | null;
    billed_statement_date?: string | null;
  }>;

  const priorToSettleTransactions: typeof allUnbilledCandidates = [];
  const unbilledTransactions: typeof allUnbilledCandidates = [];

  for (const tx of allUnbilledCandidates) {
    const isPriorNonDeferred = Boolean(
      prevStatementDate &&
      tx.date <= prevStatementDate &&
      Number(tx.is_billed) === 0 &&
      Number(tx.defer_to_next_statement) === 0
    );
    if (isPriorNonDeferred) {
      priorToSettleTransactions.push(tx);
    } else {
      unbilledTransactions.push(tx);
    }
  }

  const {
    totalExpense,
    totalRefund,
    netRolledAmount: projectedUnbilled,
    sharedDebt: unbilledSharedDebt,
    personalDebt: unbilledPersonalDebt,
  } = calculateRolloverDebtBreakdown(unbilledTransactions);

  const expenseCount = unbilledTransactions.filter(t => t.type === 'expense').length;
  const refundCount = unbilledTransactions.filter(t => t.type === 'income').length;
  const deferredCount = unbilledTransactions.filter(t => Number(t.defer_to_next_statement) === 1).length;
  const reimbursedSharedCount = unbilledTransactions.filter(
    t => t.type === 'expense' && Number(t.is_shared) === 1 && t.reimbursement_id && String(t.reimbursement_id).trim() !== ''
  ).length;

  // 試算校準後之已出帳待繳款（與 recalculateCardBalances + ADR-0043 / ADR-0045 完全一致）
  const aggRow = aggRes.results?.[0] as {
    latest_stmt: string | null;
    billed_exp: number;
    billed_ref: number;
    stmt_exp: number;
    stmt_ref: number;
    sealed_repay: number;
    active_repay: number;
  } | undefined;

  const billedExp = Number(aggRow?.billed_exp || 0);
  const billedRef = Number(aggRow?.billed_ref || 0);
  const stmtExp = Number(aggRow?.stmt_exp || 0);
  const stmtRef = Number(aggRow?.stmt_ref || 0);
  const sealedRepay = Number(aggRow?.sealed_repay || 0);
  const activeRepay = Number(aggRow?.active_repay || 0);
  const existingLatestStmt = aggRow?.latest_stmt || null;

  const priorSettleExp = priorToSettleTransactions
    .filter(t => t.type === 'expense')
    .reduce((s, t) => s + Number(t.amount || 0), 0);
  const priorSettleRef = priorToSettleTransactions
    .filter(t => t.type === 'income')
    .reduce((s, t) => s + Number(t.amount || 0), 0);
  const priorSettleNet = priorSettleExp - priorSettleRef;

  const newBilledExp = billedExp + priorSettleExp;
  const newBilledRef = billedRef + priorSettleRef;

  let effectiveLatestStmt = existingLatestStmt;
  if (priorToSettleTransactions.length > 0 && prevStatementDate) {
    if (!effectiveLatestStmt || prevStatementDate > effectiveLatestStmt) {
      effectiveLatestStmt = prevStatementDate;
    }
  }

  let projectedBalance = 0;
  if (effectiveLatestStmt) {
    let newStmtExp = stmtExp;
    let newStmtRef = stmtRef;
    if (priorToSettleTransactions.length > 0 && prevStatementDate) {
      if (effectiveLatestStmt === existingLatestStmt) {
        if (prevStatementDate === effectiveLatestStmt) {
          newStmtExp = stmtExp + priorSettleExp;
          newStmtRef = stmtRef + priorSettleRef;
        }
      } else {
        newStmtExp = priorSettleExp;
        newStmtRef = priorSettleRef;
      }
    }
    const priorNetBilled = (newBilledExp - newStmtExp) - (newBilledRef - newStmtRef);
    const priorUnpaid = Math.max(0, priorNetBilled - sealedRepay);
    const stmtNetBilled = Math.max(0, newStmtExp - newStmtRef);
    projectedBalance = Math.max(0, priorUnpaid + stmtNetBilled - activeRepay);
  } else {
    projectedBalance = Math.max(0, newBilledExp - newBilledRef - (sealedRepay + activeRepay));
  }

  const currentUnbilled = Number(card.unbilled || 0);
  const currentBalance = Number(card.balance || 0);
  const unbilledDiff = projectedUnbilled - currentUnbilled;
  const balanceDiff = projectedBalance - currentBalance;
  const hasChanges = unbilledDiff !== 0 || balanceDiff !== 0 || priorToSettleTransactions.length > 0;

  return c.json({
    success: true,
    data: {
      card: {
        id: card.id,
        name: card.name,
        statement_day: card.statement_day,
        payment_due_day: card.payment_due_day,
        balance: currentBalance,
        unbilled: currentUnbilled,
      },
      hasStatementDay,
      startDate: cycleInfo?.startDate || null,
      endDate: cycleInfo?.endDate || null,
      statementDate: cycleInfo?.statementDate || null,
      prevStatementDate,
      displayText: cycleInfo?.displayText || null,
      currentUnbilled,
      projectedUnbilled,
      unbilledDiff,
      currentBalance,
      projectedBalance,
      balanceDiff,
      hasChanges,
      totalExpense,
      totalRefund,
      expenseCount,
      refundCount,
      deferredCount,
      unbilledSharedDebt,
      unbilledPersonalDebt,
      reimbursedSharedCount,
      priorSettleCount: priorToSettleTransactions.length,
      priorSettleNet,
      unbilledTransactions,
      priorToSettleTransactions,
    },
  });
});

// POST /accounts/:id/reconcile — 信用卡未出帳自動校準
accounts.post('/:id/reconcile', async (c) => {
  await ensureAccountsSchema(c.env.DB);
  const userId = c.get('userId');
  const { memberUserIds } = await getUserHousehold(c.env.DB, userId);
  const placeholders = memberUserIds.map(() => '?').join(',');
  const id = c.req.param('id');

  const card = await c.env.DB.prepare(
    `SELECT * FROM accounts WHERE id = ? AND user_id IN (${placeholders}) AND type = 'credit_card'`
  ).bind(id, ...memberUserIds).first<{ id: string; name: string; balance: number; unbilled: number; statement_day: number | null; last_rollover_at?: string | null; is_joint: number; user_id: string }>();

  if (!card) return c.json({ success: false, error: '信用卡不存在或無權限' }, 404);

  // 權限檢查：個人信用卡校準僅限持卡人本人操作
  if ((card.is_joint === 0 || card.is_joint === null) && card.user_id !== userId) {
    return c.json({ success: false, error: '權限不足：個人信用卡校準僅限持卡人本人操作' }, 403);
  }

  // 手動校準時，將早於本期起始日且未勾選延至下期之歷史未結明細轉為已出帳（移出未出帳）(ADR-0043)，並同步重算已出帳與未出帳餘額 (ADR-0045)
  if (card.statement_day && card.statement_day >= 1 && card.statement_day <= 31) {
    const { prevStatementDate } = getStatementCycleDates(card.statement_day, card.last_rollover_at);
    if (prevStatementDate) {
      await prepareSettlePriorNonDeferredStatement(c.env.DB, id, prevStatementDate).run();
    }
  }
  await recalculateCardBalances(c.env.DB, id);

  const reconciled = await reconcileCreditCardUnbilled(c.env.DB, id);
  if (!reconciled) {
    return c.json({ success: false, error: '信用卡不存在或無權限' }, 404);
  }

  return c.json({
    success: true,
    data: {
      id: reconciled.id,
      name: reconciled.name,
      balance: reconciled.balance,
      unbilled: reconciled.unbilled,
      shared_debt: reconciled.shared_debt,
      personal_debt: reconciled.personal_debt,
      message: `已自動校準「${reconciled.name}」未出帳金額為 NT$ ${reconciled.unbilled.toLocaleString()}`,
    }
  });
});


// GET /accounts/balance 淨可用資金 (純唯讀批次聚合，零資料庫寫入，ADR-0023 & ADR-0046)
accounts.get('/balance', async (c) => {
  await ensureAccountsSchema(c.env.DB);
  await ensureRecurringSchema(c.env.DB);
  await ensureBudgetsSchema(c.env.DB);
  const userId = c.get('userId');
  const { memberUserIds } = await getUserHousehold(c.env.DB, userId);
  const placeholders = memberUserIds.map(() => '?').join(',');
  const scope = c.req.query('scope') || 'all';
  const currentMonth = getTaipeiDateString().slice(0, 7);

  let sqlCondition = `(user_id = ? OR (user_id IN (${placeholders}) AND is_joint = 1))`;
  let sqlParams: (string | number)[] = [userId, ...memberUserIds];

  if (scope === 'household') {
    sqlCondition = `user_id IN (${placeholders}) AND is_joint = 1`;
    sqlParams = [...memberUserIds];
  } else if (scope === 'personal') {
    sqlCondition = `user_id = ? AND is_joint = 0`;
    sqlParams = [userId];
  }

  let recCondition = `((r.user_id = ? AND r.is_shared = 0) OR (r.user_id IN (${placeholders}) AND r.is_shared = 1))`;
  let recParams: any[] = [userId, ...memberUserIds];
  if (scope === 'household') {
    recCondition = `r.user_id IN (${placeholders}) AND r.is_shared = 1`;
    recParams = [...memberUserIds];
  } else if (scope === 'personal') {
    recCondition = `r.user_id = ? AND r.is_shared = 0`;
    recParams = [userId];
  }

  const batchQueries: any[] = [
    c.env.DB.prepare(`SELECT * FROM accounts WHERE ${sqlCondition}`).bind(...sqlParams),
    c.env.DB.prepare(`SELECT amount, cycle FROM recurring_items r WHERE ${recCondition} AND type = 'expense'`).bind(...recParams),
  ];

  if (scope === 'household') {
    batchQueries.push(
      c.env.DB.prepare(
        `SELECT id, balance, unbilled, statement_day, last_rollover_at FROM accounts WHERE user_id IN (${placeholders}) AND is_joint = 0 AND type = 'credit_card'`
      ).bind(...memberUserIds)
    );
  } else {
    const goalsCondition = scope === 'personal' ? 'user_id = ?' : `user_id IN (${placeholders})`;
    const goalsParams = scope === 'personal' ? [userId] : memberUserIds;
    batchQueries.push(
      c.env.DB.prepare(`SELECT monthly_reserve FROM goals WHERE ${goalsCondition}`).bind(...goalsParams)
    );
  }

  const [batchResults, budgetSummary, recurringSummary] = await Promise.all([
    c.env.DB.batch(batchQueries),
    computeScopedBudgets(c.env.DB, userId, memberUserIds, currentMonth, scope),
    computeRecurringAmortization(c.env.DB, userId, memberUserIds, scope),
  ]);
  const accs = (batchResults[0].results || []) as Array<{ id: string; type: string; balance: number; unbilled: number; is_reserve?: number; parent_account_id?: string | null; statement_day?: number | null; last_rollover_at?: string | null }>;
  const thirdRows = (batchResults[2]?.results || []) as any[];

  const personalCardsForHousehold = scope === 'household'
    ? (thirdRows as Array<{ id: string; balance: number; unbilled: number; statement_day?: number | null; last_rollover_at?: string | null }>)
    : [];

  const allCardsToCompute = [
    ...accs.filter(a => a.type === 'credit_card'),
    ...personalCardsForHousehold,
  ];
  const cardMetricsMap = await computeCreditCardsReadOnlyMetrics(c.env.DB, allCardsToCompute);

  for (const acc of accs) {
    if (acc.type === 'credit_card') {
      const m = cardMetricsMap.get(acc.id);
      if (m) {
        if (scope === 'personal') {
          acc.balance = m.billed_personal_debt;
          acc.unbilled = m.unbilled_personal_debt;
        } else {
          acc.balance = m.balance;
          acc.unbilled = m.unbilled;
        }
      }
    }
  }

  const cashTotal = accs.filter(a => a.type === 'cash').reduce((s, a) => s + (a.balance || 0), 0);
  const bankAccs = accs.filter(a => a.type === 'bank');
  const bankTotal = bankAccs.reduce((s, a) => s + (a.balance || 0), 0);
  const reserveBankTotal = Math.max(0, bankAccs.filter(a => Number(a.is_reserve || 0) === 1).reduce((s, a) => s + (a.balance || 0), 0));
  const mainBankTotal = bankTotal - reserveBankTotal;
  let ccBilled = accs.filter(a => a.type === 'credit_card').reduce((s, a) => s + (a.balance || 0), 0);
  let ccUnbilled = accs.filter(a => a.type === 'credit_card').reduce((s, a) => s + (a.unbilled || 0), 0);

  // ADR 0015 & ADR 0029 精準會計責任法：在公帳視角下，加總全體成員個人私卡上尚未報銷沖帳的家庭代墊公帳欠款
  if (scope === 'household') {
    for (const card of personalCardsForHousehold) {
      const m = cardMetricsMap.get(card.id);
      if (m) {
        ccBilled += m.billed_shared_debt || 0;
        ccUnbilled += m.unbilled_shared_debt || 0;
      }
    }
  }

  const available = cashTotal + bankTotal - ccBilled - ccUnbilled;

  const monthlyFixed = recurringSummary.monthly_expense;
  const settledMonthlyFixed = recurringSummary.settled_monthly_expense;
  const baseRemainingMonthlyFixed = recurringSummary.base_remaining_monthly_expense;
  const catchupMonthlyAdd = recurringSummary.catchup_monthly_add;
  const remainingMonthlyFixed = recurringSummary.remaining_monthly_expense;
  const accumulatedSinkingFund = recurringSummary.accumulated_sinking_fund;
  const priorExpectedSinkingFund = recurringSummary.prior_expected_sinking_fund;
  const reserveShortfall = recurringSummary.reserve_shortfall;
  const annualFixedTotal = recurringSummary.annual_total_expense;
  const annualFixedRemaining = recurringSummary.annual_remaining_expense;

  const monthlyGoals = scope !== 'household'
    ? (thirdRows as Array<{ monthly_reserve: number }>).reduce((s, g) => s + (g.monthly_reserve || 0), 0)
    : 0;

  const monthlyBudget = budgetSummary.effective_total_budget;
  const monthSpent = budgetSummary.total_spent;
  const remainingBudget = budgetSummary.remaining_budget;

  // ADR-0047 & ADR-0048：
  // 1. 預留金帳戶專款專用 (reserveBankTotal 從可自由動用之可支配現金中隔離扣除)
  // 2. 扣除「本月尚需預留之未繳週期支出 (remainingMonthlyFixed，含預留不足往後平攤追補額 catchupMonthlyAdd)」
  const disposable = (available - reserveBankTotal) - remainingMonthlyFixed - monthlyGoals - remainingBudget;
  return c.json({
    success: true,
    data: {
      cashTotal,
      bankTotal,
      mainBankTotal,
      reserveBankTotal,
      ccBilled,
      ccUnbilled,
      available,
      monthlyFixed,
      settledMonthlyFixed,
      baseRemainingMonthlyFixed,
      catchupMonthlyAdd,
      remainingMonthlyFixed,
      accumulatedSinkingFund,
      priorExpectedSinkingFund,
      reserveShortfall,
      annualFixedTotal,
      annualFixedRemaining,
      monthlyGoals,
      monthlyBudget,
      monthSpent,
      remainingBudget,
      disposable,
    },
  });
});


// POST /accounts/transfer (ATM提款 / 帳戶互轉)
accounts.post('/transfer', async (c) => {
  const userId = c.get('userId');
  const { memberUserIds } = await getUserHousehold(c.env.DB, userId);
  const placeholders = memberUserIds.map(() => '?').join(',');

  const body = await c.req.json();
  const { from_account_id, to_account_id, amount, date = getTaipeiDateString(), note = '' } = body;

  const amt = Number(amount);
  if (!from_account_id || !to_account_id || isNaN(amt) || amt <= 0) {
    return c.json({ success: false, error: '請填寫正確的轉出帳戶、轉入帳戶及大於 0 的金額' }, 400);
  }
  if (from_account_id === to_account_id) {
    return c.json({ success: false, error: '轉出與轉入帳戶不能相同' }, 400);
  }

  const fromAcc = await c.env.DB.prepare(
    `SELECT * FROM accounts WHERE id = ? AND (user_id = ? OR (user_id IN (${placeholders}) AND is_joint = 1))`
  ).bind(from_account_id, userId, ...memberUserIds).first<any>();

  if (!fromAcc) {
    return c.json({ success: false, error: '找不到轉出帳戶或無權限操作' }, 404);
  }

  const toAcc = await c.env.DB.prepare(
    `SELECT * FROM accounts WHERE id = ? AND (user_id = ? OR (user_id IN (${placeholders}) AND is_joint = 1))`
  ).bind(to_account_id, userId, ...memberUserIds).first<any>();

  if (!toAcc) {
    return c.json({ success: false, error: '找不到轉入帳戶或無權限操作' }, 404);
  }

  if (fromAcc.balance < amt && fromAcc.type !== 'credit_card') {
    return c.json({ success: false, error: `轉出帳戶餘額不足（目前餘額：NT$ ${fromAcc.balance.toLocaleString()}）` }, 400);
  }

  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE accounts SET balance = balance - ? WHERE id = ?').bind(amt, from_account_id),
    c.env.DB.prepare('UPDATE accounts SET balance = balance + ? WHERE id = ?').bind(amt, to_account_id),
  ]);

  const isAtm = fromAcc.type === 'bank' && toAcc.type === 'cash';
  const category = isAtm ? 'ATM提款' : '內部轉帳';
  const outTxId = generateId();
  const inTxId = generateId();

  await c.env.DB.batch([
    c.env.DB.prepare(
      'INSERT INTO transactions (id, user_id, account_id, type, category, amount, note, date, is_shared, pair_tx_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(outTxId, userId, from_account_id, 'expense', category, amt, note ? `${note} (轉至 ${toAcc.name})` : `轉至 ${toAcc.name}`, date, fromAcc.is_joint ? 1 : 0, inTxId),
    c.env.DB.prepare(
      'INSERT INTO transactions (id, user_id, account_id, type, category, amount, note, date, is_shared, pair_tx_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(inTxId, userId, to_account_id, 'income', category, amt, note ? `${note} (來自 ${fromAcc.name})` : `來自 ${fromAcc.name}`, date, toAcc.is_joint ? 1 : 0, outTxId)
  ]);

  return c.json({
    success: true,
    data: {
      message: `${isAtm ? 'ATM 提款' : '內部轉帳'}成功 NT$ ${amt.toLocaleString()} (${fromAcc.name} -> ${toAcc.name})`,
      from_balance: fromAcc.balance - amt,
      to_balance: toAcc.balance + amt
    }
  });
});

export default accounts;
