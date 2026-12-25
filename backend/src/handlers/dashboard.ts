import { Hono } from 'hono';
import type { Env, QuickEntryPreset } from '../types';
import { authMiddleware } from '../middleware/jwt';
import { ensureSchemaReady } from '../db/schemaGate';
import { getUserHousehold } from './households';
import { computeBalanceSummary, listAccountsWithMetrics } from './accounts';
import { computeScopedBudgets } from './budgets';
import { computeRecurringAmortization } from './recurring';
import { getTaipeiDateString } from '../utils/date';

type Vars = { userId: string; userEmail: string; userName: string };
const dashboard = new Hono<{ Bindings: Env; Variables: Vars }>();
dashboard.use('*', authMiddleware);

function buildTxScopeCondition(userId: string, memberUserIds: string[], scope: string) {
  const placeholders = memberUserIds.map(() => '?').join(',');
  if (scope === 'household') {
    return {
      condition: `t.user_id IN (${placeholders}) AND t.is_shared = 1`,
      params: [...memberUserIds] as (string | number)[],
    };
  }
  if (scope === 'personal') {
    return {
      condition: `t.user_id = ? AND t.is_shared = 0`,
      params: [userId] as (string | number)[],
    };
  }
  return {
    condition: `((t.user_id = ? AND t.is_shared = 0) OR (t.user_id IN (${placeholders}) AND t.is_shared = 1))`,
    params: [userId, ...memberUserIds] as (string | number)[],
  };
}

/**
 * GET /dashboard/bootstrap?scope=all|household|personal&month=YYYY-MM&include_static=1|0
 * ADR-0051: 將總覽頁首屏 9 支併發請求收斂為單一聚合請求，共用單次家庭歸屬查詢與 D1 批次計算。
 */
dashboard.get('/bootstrap', async (c) => {
  await ensureSchemaReady(c.env.DB);
  const userId = c.get('userId');
  const scope = c.req.query('scope') || 'all';
  const currentMonth = c.req.query('month') || getTaipeiDateString().slice(0, 7);
  const currentYear = currentMonth.slice(0, 4);
  const includeStatic = c.req.query('include_static') !== '0';

  const { memberUserIds } = await getUserHousehold(c.env.DB, userId);
  const memberIds = memberUserIds.length > 0 ? memberUserIds : [userId];
  const placeholders = memberIds.map(() => '?').join(',');

  const { condition: txCond, params: txParams } = buildTxScopeCondition(userId, memberIds, scope);
  const yearStart = `${currentYear}-01-01`;
  const yearEnd = `${currentYear}-12-31`;

  // 一次 D1 batch 取得：近期 10 筆收支、年度月度收支統計、儲蓄目標（用於靜態清單與 balance 計算）、週期收支(all)、常用記帳選項
  const batchStmts: D1PreparedStatement[] = [
    c.env.DB.prepare(`
      SELECT t.*, a.name as account_name, a.is_joint as account_is_joint, a.type as account_type,
             a.user_id as _account_user_id, a.balance as _account_current_balance, u.name as user_name
      FROM transactions t
      LEFT JOIN accounts a ON t.account_id = a.id
      LEFT JOIN users u ON t.user_id = u.id
      WHERE ${txCond}
      ORDER BY t.date DESC, t.created_at DESC, t.id DESC
      LIMIT 10
    `).bind(...txParams),
    c.env.DB.prepare(`
      SELECT substr(t.date, 1, 7) as month, t.type, SUM(t.amount) as total
      FROM transactions t
      WHERE ${txCond} AND t.date >= ? AND t.date <= ?
      GROUP BY month, t.type
      ORDER BY month ASC
    `).bind(...txParams, yearStart, yearEnd),
  ];

  // goals: balance 計算 (personal/all) 與靜態清單 (user_id = ?) 皆可一次取得
  const needGoalsForBalance = scope !== 'household';
  let goalsAllIdx = -1;
  let goalsOwnIdx = -1;
  if (needGoalsForBalance) {
    goalsAllIdx = batchStmts.length;
    const goalsCond = scope === 'personal' ? 'user_id = ?' : `user_id IN (${placeholders})`;
    const goalsParams = scope === 'personal' ? [userId] : memberIds;
    batchStmts.push(
      c.env.DB.prepare(`SELECT * FROM goals WHERE ${goalsCond} ORDER BY created_at ASC`).bind(...goalsParams)
    );
  } else if (includeStatic) {
    goalsOwnIdx = batchStmts.length;
    batchStmts.push(
      c.env.DB.prepare('SELECT * FROM goals WHERE user_id = ? ORDER BY created_at ASC').bind(userId)
    );
  }

  let recurringAllIdx = -1;
  let presetsIdx = -1;
  let accessibleAccIdx = -1;
  if (includeStatic) {
    recurringAllIdx = batchStmts.length;
    batchStmts.push(
      c.env.DB.prepare(`
        SELECT r.*, a.name as account_name, a.is_joint as account_is_joint, u.name as user_name
        FROM recurring_items r
        LEFT JOIN accounts a ON r.account_id = a.id
        LEFT JOIN users u ON r.user_id = u.id
        WHERE ((r.user_id = ? AND r.is_shared = 0) OR (r.user_id IN (${placeholders}) AND r.is_shared = 1))
        ORDER BY r.created_at ASC
      `).bind(userId, ...memberIds)
    );
    presetsIdx = batchStmts.length;
    batchStmts.push(
      c.env.DB.prepare(`
        SELECT id, user_id, name, type, category, amount, note, is_shared, account_id, sort_order, created_at
        FROM quick_entry_presets
        WHERE user_id = ?
        ORDER BY sort_order ASC, created_at ASC
      `).bind(userId)
    );
    accessibleAccIdx = batchStmts.length;
    batchStmts.push(
      c.env.DB.prepare(`
        SELECT id, name
        FROM accounts
        WHERE user_id = ? OR (user_id IN (${placeholders}) AND is_joint = 1)
      `).bind(userId, ...memberIds)
    );
  }

  const [batchResults, budgetSummary, recurringSummary, scopedAccountsRes] = await Promise.all([
    c.env.DB.batch(batchStmts),
    computeScopedBudgets(c.env.DB, userId, memberIds, currentMonth, scope),
    computeRecurringAmortization(c.env.DB, userId, memberIds, scope),
    listAccountsWithMetrics(c.env.DB, userId, memberIds, scope),
  ]);

  const rawTxs = (batchResults[0].results || []) as any[];
  const monthlyStats = (batchResults[1].results || []) as Array<{ month: string; type: string; total: number }>;

  const goalsForBalance = goalsAllIdx >= 0
    ? ((batchResults[goalsAllIdx].results || []) as any[])
    : [];
  const goalsForUser = includeStatic
    ? (goalsAllIdx >= 0
        ? goalsForBalance.filter((g) => g.user_id === userId)
        : ((batchResults[goalsOwnIdx]?.results || []) as any[]))
    : null;

  const recurringItems = includeStatic && recurringAllIdx >= 0
    ? ((batchResults[recurringAllIdx].results || []) as any[])
    : null;

  let quickPresets: QuickEntryPreset[] | null = null;
  if (includeStatic && presetsIdx >= 0) {
    const accessibleMap = new Map<string, string>();
    for (const acc of ((batchResults[accessibleAccIdx]?.results || []) as Array<{ id: string; name: string }>)) {
      accessibleMap.set(acc.id, acc.name);
    }
    quickPresets = ((batchResults[presetsIdx].results || []) as QuickEntryPreset[]).map((row) => {
      const accountId = row.account_id && accessibleMap.has(row.account_id) ? row.account_id : null;
      return {
        id: row.id,
        user_id: row.user_id,
        name: row.name,
        type: row.type,
        category: row.category,
        amount: row.amount === null || row.amount === undefined ? null : Number(row.amount),
        note: row.note ?? '',
        is_shared: Number(row.is_shared) === 1 ? 1 : 0,
        account_id: accountId,
        account_name: accountId ? (accessibleMap.get(accountId) ?? null) : null,
        sort_order: Number(row.sort_order ?? 0),
        created_at: row.created_at,
      };
    });
  }

  // 動態反推近期 10 筆收支之當下帳戶餘額（與 GET /transactions 完全同源，SQL 範圍聚合）
  const enrichTxsPromise = (async () => {
    const eligibleAccountBalances = new Map<string, number>();
    let minEligibleDate: string | null = null;
    let maxEligibleDate: string | null = null;
    for (const r of rawTxs) {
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

    return rawTxs.map((r) => {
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
  })();

  const [balanceRes, enrichedTransactions, allAccountsRes] = await Promise.all([
    computeBalanceSummary(c.env.DB, userId, memberIds, scope, currentMonth, {
      budgetSummary,
      recurringSummary,
      cardMetricsMap: scopedAccountsRes.metricsMap,
      goalsRows: needGoalsForBalance ? goalsForBalance : undefined,
    }),
    enrichTxsPromise,
    includeStatic && scope !== 'all'
      ? listAccountsWithMetrics(c.env.DB, userId, memberIds, 'all', scopedAccountsRes.metricsMap)
      : Promise.resolve(null),
  ]);

  const budgetSummaryPayload = {
    month: budgetSummary.month,
    scope: budgetSummary.scope,
    manual_total_budget: budgetSummary.manual_total_budget,
    personal_manual_total_budget: budgetSummary.personal_manual_total_budget,
    shared_manual_total_budget: budgetSummary.shared_manual_total_budget,
    category_budget_sum: budgetSummary.category_budget_sum,
    effective_total_budget: budgetSummary.effective_total_budget,
    total_spent: budgetSummary.total_spent,
    remaining_budget: budgetSummary.remaining_budget,
    over_budget: budgetSummary.over_budget,
  };

  return c.json({
    success: true,
    data: {
      balance: balanceRes.data,
      accounts: scopedAccountsRes.accounts,
      all_accounts: scope === 'all' ? scopedAccountsRes.accounts : (allAccountsRes?.accounts ?? null),
      transactions: enrichedTransactions,
      monthly_stats: monthlyStats,
      budgets: budgetSummary.items,
      budget_summary: budgetSummaryPayload,
      goals: goalsForUser,
      recurring_items: recurringItems,
      quick_presets: quickPresets,
    },
  });
});

export default dashboard;
