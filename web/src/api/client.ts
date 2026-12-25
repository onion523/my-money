// API ?澆撅??????fetch 隢??絞銝?亙
import { adjustClockFromDpopError, buildAuthHeaders, clearAllAuth, getMemoryAccessToken, hasRefreshToken, refreshAccessToken } from '../auth/oauth';

const BASE = (import.meta as any).env?.VITE_API_URL || '/api';

function getToken(): string | null {
  return getMemoryAccessToken();
}

// 客戶端記憶體快取 (支援 HTTP 304 Not Modified、輕量 SWR、In-Flight 去重與領域精準失效，ADR-0033 / ADR-0051)
interface CacheEntry {
  etag: string | null;
  data: any;
  nextCursor?: string | null;
  summary?: any;
  cachedAt: number;
}
interface EnvelopeResult<T> {
  data: T;
  nextCursor: string | null;
  summary?: any;
  from304?: boolean;
}

const apiCache = new Map<string, CacheEntry>();
const inflightGets = new Map<string, Promise<EnvelopeResult<any>>>();

export function clearApiCache() {
  apiCache.clear();
  inflightGets.clear();
}

export function getCachedData<T>(path: string): T | undefined {
  const entry = apiCache.get(path);
  return entry ? (entry.data as T) : undefined;
}

export function getCachedEnvelope<T>(path: string): EnvelopeResult<T> | undefined {
  const entry = apiCache.get(path);
  if (!entry) return undefined;
  return { data: entry.data as T, nextCursor: entry.nextCursor ?? null, summary: entry.summary };
}

/**
 * ADR-0051: 領域精準快取失效（取代全域 apiCache.clear()）
 */
export function invalidateCacheForMutation(mutationPath: string) {
  const cleanPath = mutationPath.split('?')[0];
  let prefixes: string[] | null = null;

  if (cleanPath.startsWith('/quick-presets')) {
    prefixes = ['/quick-presets', '/dashboard/bootstrap'];
  } else if (cleanPath.startsWith('/goals')) {
    prefixes = ['/goals', '/accounts/balance', '/dashboard/bootstrap'];
  } else if (cleanPath.startsWith('/budgets')) {
    prefixes = ['/budgets', '/accounts/balance', '/forecast', '/dashboard/bootstrap'];
  } else if (cleanPath.startsWith('/recurring')) {
    prefixes = ['/recurring', '/accounts/balance', '/forecast', '/dashboard/bootstrap'];
  } else if (cleanPath.startsWith('/forecast')) {
    prefixes = ['/forecast', '/recurring', '/accounts/balance', '/dashboard/bootstrap'];
  } else if (cleanPath.startsWith('/transactions')) {
    prefixes = ['/transactions', '/accounts', '/budgets', '/recurring', '/forecast', '/households/advances', '/dashboard/bootstrap'];
  } else if (cleanPath.startsWith('/accounts')) {
    prefixes = ['/accounts', '/transactions', '/forecast', '/recurring', '/households/advances', '/dashboard/bootstrap'];
  } else if (cleanPath.startsWith('/households')) {
    prefixes = ['/households', '/accounts', '/transactions', '/budgets', '/recurring', '/forecast', '/dashboard/bootstrap'];
  } else if (cleanPath.startsWith('/bot')) {
    prefixes = ['/bot'];
  } else if (cleanPath.startsWith('/auth')) {
    if (cleanPath === '/auth/account') {
      apiCache.clear();
      return;
    }
    prefixes = ['/auth'];
  }

  if (!prefixes) {
    apiCache.clear();
    return;
  }

  for (const key of Array.from(apiCache.keys())) {
    if (prefixes.some((p) => key.startsWith(p))) {
      apiCache.delete(key);
    }
  }
}

async function fetchEnvelopeNetwork<T>(path: string, options: RequestInit = {}): Promise<EnvelopeResult<T>> {
  const token = getToken();
  const method = (options.method || 'GET').toUpperCase();
  const isGet = method === 'GET';
  const cached = isGet ? apiCache.get(path) : undefined;

  const makeHeaders = async (tok: string | null, includeEtag: boolean): Promise<Record<string, string>> => {
    const authHeaders = tok ? await buildAuthHeaders(method, path, tok) : {};
    return {
      'Content-Type': 'application/json',
      ...authHeaders,
      ...(includeEtag && isGet && cached?.etag ? { 'If-None-Match': cached.etag } : {}),
      ...(options.headers as Record<string, string> || {}),
    };
  };

  let res = await fetch(`${BASE}${path}`, {
    ...options,
    cache: 'no-store',
    headers: await makeHeaders(token, true),
  });

  // 304 Not Modified: 直接複用客戶端記憶體快取 (零傳輸、零二次解析)
  if (res.status === 304) {
    const latestCached = cached || (isGet ? apiCache.get(path) : undefined);
    if (latestCached) {
      return { data: latestCached.data as T, nextCursor: latestCached.nextCursor ?? null, summary: latestCached.summary, from304: true };
    }
    res = await fetch(`${BASE}${path}`, {
      ...options,
      cache: 'no-store',
      headers: await makeHeaders(token, false),
    });
  }

  // 時鐘誤差導致 DPoP proof 驗證失敗：依伺服器 Date 校正後自動重試一次
  if (res.status === 401 && token && adjustClockFromDpopError(res)) {
    res = await fetch(`${BASE}${path}`, {
      ...options,
      cache: 'no-store',
      headers: await makeHeaders(token, false),
    });
  }

  if (
    res.status === 401 &&
    !path.startsWith('/oauth/') &&
    path !== '/auth/password' &&
    !(res.headers.get('WWW-Authenticate') || '').includes('invalid_dpop_proof')
  ) {
    const newToken = await refreshAccessToken();
    if (newToken) {
      res = await fetch(`${BASE}${path}`, {
        ...options,
        cache: 'no-store',
        headers: await makeHeaders(newToken, false),
      });
    } else if (!hasRefreshToken()) {
      clearAllAuth();
      clearApiCache();
      if (typeof window !== 'undefined' && window.location.pathname !== '/login') {
        window.location.href = '/login';
      }
    } else {
      throw new Error('連線暫時中斷，無法更新登入狀態，請稍後重試');
    }
  }

  let data: any = {};
  try {
    data = await res.json();
  } catch (e) {
    data = { success: false, error: res.statusText || '伺服器無回應' };
  }

  if (!res.ok || !data.success) {
    throw new Error(data.error || '請求失敗');
  }

  if (isGet) {
    const etag = res.headers.get('ETag') || res.headers.get('etag') || null;
    apiCache.set(path, {
      etag,
      data: data.data,
      nextCursor: data.next_cursor ?? null,
      summary: data.summary,
      cachedAt: Date.now(),
    });
  } else {
    // ADR-0051: 寫入操作僅精準失效相關領域快取，保留無關頁面的快取
    invalidateCacheForMutation(path);
  }

  return { data: data.data as T, nextCursor: data.next_cursor ?? null, summary: data.summary, from304: false };
}

async function requestEnvelope<T>(path: string, options: RequestInit = {}): Promise<EnvelopeResult<T>> {
  const method = (options.method || 'GET').toUpperCase();
  if (method === 'GET' && !options.signal) {
    const existing = inflightGets.get(path);
    if (existing) return existing as Promise<EnvelopeResult<T>>;
    const promise = fetchEnvelopeNetwork<T>(path, options).finally(() => {
      inflightGets.delete(path);
    });
    inflightGets.set(path, promise);
    return promise;
  }
  return fetchEnvelopeNetwork<T>(path, options);
}

/**
 * ADR-0051: 輕量 Stale-While-Revalidate (SWR) 讀取工具
 * 若本地記憶體已有快取，立即同步以 onData(cached, true) 回傳供 0ms 渲染，
 * 同時於背景靜默發送帶 ETag 之驗證請求；若伺服器回 200 則再次呼叫 onData(fresh, false) 無縫刷新。
 */
export async function fetchWithSwr<T>(
  path: string,
  onData: (data: T, isFromCache: boolean) => void
): Promise<T> {
  const cached = getCachedData<T>(path);
  if (cached !== undefined) {
    onData(cached, true);
  }
  const fresh = await requestEnvelope<T>(path);
  if (cached === undefined || !fresh.from304) {
    onData(fresh.data, false);
  }
  return fresh.data;
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  return (await requestEnvelope<T>(path, options)).data;
}

const get = <T>(path: string) => request<T>(path);
const post = <T>(path: string, body?: unknown) => request<T>(path, { method: 'POST', body: body ? JSON.stringify(body) : undefined });
const put = <T>(path: string, body?: unknown) => request<T>(path, { method: 'PUT', body: body ? JSON.stringify(body) : undefined });
const patch = <T>(path: string, body?: unknown) => request<T>(path, { method: 'PATCH', body: body ? JSON.stringify(body) : undefined });
const del = <T>(path: string) => request<T>(path, { method: 'DELETE' });

// Auth & Sessions
export interface SessionInfo {
  id: string;
  client_id: string;
  client_name?: string | null;
  scope?: string;
  is_third_party?: boolean;
  device_name: string;
  created_at: number;
  last_used_at: number;
  expires_at: number;
  current: boolean;
}

export interface PersonalAccessTokenInfo {
  id: string;
  name: string;
  last4: string;
  scopes: string[];
  expires_at: number;
  last_used_at: number | null;
  created_at: number;
  expired?: boolean;
}

export interface CreatedPersonalAccessToken {
  id: string;
  name: string;
  token: string;
  last4: string;
  scopes: string[];
  expires_at: number;
  created_at: number;
}

export const authApi = {
  sessions: () => get<SessionInfo[]>('/auth/sessions'),
  revokeSession: (id: string) => del<{ id: string }>(`/auth/sessions/${id}`),
  revokeOtherSessions: () => del<{ revoked_count: number }>('/auth/sessions?scope=others'),
  changePassword: (body: { current_password: string; new_password: string; revoke_access_tokens?: boolean }) =>
    post<{ message: string; revoked_tokens_count?: number }>('/auth/password', body),
  deleteAccount: () => del<{ message: string }>('/auth/account'),
};

export const accessTokensApi = {
  list: () => get<PersonalAccessTokenInfo[]>('/auth/tokens'),
  create: (body: { name: string; scopes: string[]; expires_in_days: number }) =>
    post<CreatedPersonalAccessToken>('/auth/tokens', body),
  revoke: (id: string) => del<{ id: string }>(`/auth/tokens/${id}`),
};

export interface PasskeyInfo {
  id: string;
  name: string;
  created_at: number;
  last_used_at: number | null;
}

export const passkeysApi = {
  list: () => get<PasskeyInfo[]>('/auth/passkeys'),
  registerOptions: () => post<any>('/auth/passkey/register/options'),
  registerVerify: (response: unknown, name?: string) =>
    post<PasskeyInfo>('/auth/passkey/register/verify', { response, name }),
  rename: (id: string, name: string) => patch<{ id: string; name: string }>(`/auth/passkeys/${id}`, { name }),
  remove: (id: string) => del<{ deleted: boolean }>(`/auth/passkeys/${id}`),
};

// Accounts
export const accountsApi = {
  list: (scope?: string) => get<Account[]>(scope ? `/accounts?scope=${scope}` : '/accounts'),
  balance: (scope?: string) => get<BalanceSummary>(scope ? `/accounts/balance?scope=${scope}` : '/accounts/balance'),
  create: (body: Partial<Account>) => post<Account>('/accounts', body),
  update: (id: string, body: Partial<Account>) => put<Account>(`/accounts/${id}`, body),
  remove: (id: string) => del<null>(`/accounts/${id}`),
  rolloverPreview: (id: string) => get<{
    card: {
      id: string;
      name: string;
      statement_day: number | null;
      payment_due_day: number | null;
      balance: number;
      unbilled: number;
    };
    startDate?: string;
    endDate?: string;
    displayText?: string;
    statusLabel?: string;
    statementDate: string;
    prevStatementDate: string;
    isPreStatement?: boolean;
    preStatementDate?: string;
    totalExpense: number;
    totalRefund: number;
    netRolledAmount: number;
    sharedDebt: number;
    personalDebt: number;
    baseNetBilled?: number;
    totalRepay?: number;
    baseNetUnbilled?: number;
    projectedBalance: number;
    projectedUnbilled: number;
    hasRolledCycle?: boolean;
    priorDeferredCount?: number;
    txCount: number;
    refundCount: number;
    transactions: Array<{
      id: string;
      amount: number;
      is_shared: number;
      type: string;
      category: string;
      note: string | null;
      date: string;
      defer_to_next_statement: number;
      is_billed?: number;
      is_prior_deferred?: boolean;
      is_initially_deferred?: boolean;
      reimbursement_id?: string | null;
    }>;
  }>(`/accounts/${id}/rollover-preview`),
  rolloverStatement: (id: string, deferredTxIds?: string[]) => post<{
    id: string;
    balance: number;
    unbilled: number;
    rolledAmount: number;
    totalExpense: number;
    totalRefund: number;
    txCount: number;
    refundCount: number;
    deferredCount: number;
    startDate?: string;
    endDate?: string;
    displayText?: string;
    statusLabel?: string;
    statementDate: string;
    prevStatementDate: string;
    message: string;
  }>(`/accounts/${id}/rollover-statement`, { deferredTxIds }),
  reconcilePreview: (id: string) => get<{
    card: {
      id: string;
      name: string;
      statement_day: number | null;
      payment_due_day: number | null;
      balance: number;
      unbilled: number;
    };
    hasStatementDay: boolean;
    startDate: string | null;
    endDate: string | null;
    statementDate: string | null;
    prevStatementDate: string | null;
    displayText: string | null;
    currentUnbilled: number;
    projectedUnbilled: number;
    unbilledDiff: number;
    currentBalance: number;
    projectedBalance: number;
    balanceDiff: number;
    hasChanges: boolean;
    totalExpense: number;
    totalRefund: number;
    expenseCount: number;
    refundCount: number;
    deferredCount: number;
    unbilledSharedDebt: number;
    unbilledPersonalDebt: number;
    reimbursedSharedCount: number;
    priorSettleCount: number;
    priorSettleNet: number;
    unbilledTransactions: Array<{
      id: string;
      amount: number;
      is_shared: number;
      type: string;
      category: string;
      note: string | null;
      date: string;
      defer_to_next_statement: number;
      is_billed: number;
      reimbursement_id?: string | null;
    }>;
    priorToSettleTransactions: Array<{
      id: string;
      amount: number;
      is_shared: number;
      type: string;
      category: string;
      note: string | null;
      date: string;
      defer_to_next_statement: number;
      is_billed: number;
      reimbursement_id?: string | null;
    }>;
  }>(`/accounts/${id}/reconcile-preview`),
  reconcileCreditCard: (id: string) => post<{ id: string; name: string; balance: number; unbilled: number; shared_debt: number; personal_debt: number; message: string }>(`/accounts/${id}/reconcile`),
  payCreditCard: (body: {
    bank_account_id: string;
    credit_card_id: string;
    amount: number;
    date?: string;
    note?: string;
    is_shared?: number;
  }) => post<{
    transaction: Transaction;
    bank_balance: number;
    card_balance: number;
    card_unbilled: number;
  }>('/accounts/pay-credit-card', body),
  transfer: (body: {
    from_account_id: string;
    to_account_id: string;
    amount: number;
    date?: string;
    note?: string;
  }) => post<{
    message: string;
    from_balance: number;
    to_balance: number;
  }>('/accounts/transfer', body),
};

// Transactions
export interface TransactionFilterParams {
  scope?: string;
  from?: string;
  to?: string;
  account_id?: string;
  category?: string;
  type?: 'income' | 'expense' | string;
  q?: string;
  include_prior_deferred?: string;
  cycle_statement_date?: string;
  cursor?: string;
  limit?: string;
  offset?: string;
  [key: string]: string | undefined;
}

export interface TransactionRangeSummary {
  total_income: number;
  total_expense: number;
  count: number;
  by_day: Array<{ date: string; income: number; expense: number }>;
}

function toQueryString(params?: Record<string, string | undefined>): string {
  if (!params) return '';
  const clean = Object.fromEntries(
    Object.entries(params).filter(([, v]) => v !== undefined && v !== '')
  ) as Record<string, string>;
  const qs = new URLSearchParams(clean).toString();
  return qs ? `?${qs}` : '';
}

export const txApi = {
  list: (params?: TransactionFilterParams) =>
    get<Transaction[]>(`/transactions${toQueryString(params)}`),
  // 無限捲動分頁載入 (ADR 0036)：同時回傳 next_cursor
  listPage: (params?: TransactionFilterParams) =>
    requestEnvelope<Transaction[]>(`/transactions${toQueryString(params)}`),
  summaryRange: (params?: Omit<TransactionFilterParams, 'cursor' | 'limit' | 'offset'>) =>
    get<TransactionRangeSummary>(`/transactions/summary/range${toQueryString(params)}`),
  summary: (month?: string, scope?: string) => {
    const q = new URLSearchParams();
    if (month) q.set('month', month);
    if (scope) q.set('scope', scope);
    const qs = q.toString();
    return get<CategorySummary[]>(`/transactions/summary/category${qs ? '?' + qs : ''}`);
  },
  monthly: (year?: string, scope?: string, excludeSystem?: boolean) => {
    const q = new URLSearchParams();
    if (year) q.set('year', year);
    if (scope) q.set('scope', scope);
    if (excludeSystem) q.set('exclude_system', '1');
    const qs = q.toString();
    return get<MonthlyStats[]>(`/transactions/summary/monthly${qs ? '?' + qs : ''}`);
  },
  householdShares: (month?: string) =>
    get<Array<{ user_id: string; user_name: string; total: number }>>(
      `/transactions/summary/household-shares${month ? '?month=' + month : ''}`
    ),
  categorySummary: (month?: string, scope?: string) =>
    txApi.summary(month, scope),
  monthlyStats: (year?: string, scope?: string, excludeSystem?: boolean) =>
    txApi.monthly(year, scope, excludeSystem),
  create: (body: Partial<Transaction> & { is_shared?: number }) => post<Transaction>('/transactions', body),
  update: (id: string, body: Partial<Transaction> & { is_shared?: number }) => put<Transaction>(`/transactions/${id}`, body),
  remove: (id: string) => del<null>(`/transactions/${id}`),
};

// Recurring
export const recurringApi = {
  list: (scope?: string) => get<RecurringItem[]>(`/recurring${scope ? '?scope=' + scope : ''}`),
  amortize: (scope?: string) => get<AmortizeResult>(`/recurring/amortize${scope ? '?scope=' + scope : ''}`),
  create: (body: Partial<RecurringItem>) => post<RecurringItem>('/recurring', body),
  update: (id: string, body: Partial<RecurringItem>) => put<RecurringItem>(`/recurring/${id}`, body),
  remove: (id: string) => del<null>(`/recurring/${id}`),
  toggleSettle: (id: string, settled: boolean, month?: string) =>
    post<{ id: string; month: string; is_settled: boolean }>(`/recurring/${id}/settle`, { settled, month }),
};

// Goals
export const goalsApi = {
  list: () => get<Goal[]>('/goals'),
  create: (body: Partial<Goal>) => post<Goal>('/goals', body),
  update: (id: string, body: Partial<Goal>) => put<Goal>(`/goals/${id}`, body),
  remove: (id: string) => del<null>(`/goals/${id}`),
  deposit: (id: string, amount: number) => post<Goal>(`/goals/${id}/deposit`, { amount }),
};

// Budgets (ADR-0046：三態常駐預算體系與智慧每月總預算)
export const TOTAL_BUDGET_CATEGORY = '__TOTAL__';

export const budgetsApi = {
  list: (month?: string, scope?: string) => {
    const q = new URLSearchParams();
    if (month) q.set('month', month);
    if (scope) q.set('scope', scope);
    const qs = q.toString();
    return get<BudgetWithSpent[]>(`/budgets${qs ? '?' + qs : ''}`);
  },
  listWithSummary: async (month?: string, scope?: string): Promise<{ items: BudgetWithSpent[]; summary: BudgetSummary }> => {
    const q = new URLSearchParams();
    if (month) q.set('month', month);
    if (scope) q.set('scope', scope);
    const qs = q.toString();
    const res = await requestEnvelope<BudgetWithSpent[]>(`/budgets${qs ? '?' + qs : ''}`);
    const items = res.data || [];
    const fallbackSum = items.reduce((s, b) => s + (b.amount || 0), 0);
    const fallbackSpent = items.reduce((s, b) => s + (b.spent || 0), 0);
    const summary: BudgetSummary = res.summary || {
      month: month || '',
      scope: scope || 'all',
      manual_total_budget: 0,
      personal_manual_total_budget: 0,
      shared_manual_total_budget: 0,
      category_budget_sum: fallbackSum,
      effective_total_budget: fallbackSum,
      total_spent: fallbackSpent,
      remaining_budget: Math.max(0, fallbackSum - fallbackSpent),
      over_budget: fallbackSum > 0 && fallbackSpent > fallbackSum,
    };
    return { items, summary };
  },
  set: (body: { category: string; amount: number; month?: string; is_shared?: number }) =>
    put<Budget | null>('/budgets', { month: 'default', is_shared: 0, ...body }),
  upsert: (body: { category: string; amount: number; month?: string; is_shared?: number }) =>
    put<Budget | null>('/budgets', { month: 'default', is_shared: 0, ...body }),
  remove: (category: string, is_shared = 0, month?: string) => {
    const q = new URLSearchParams({ category, is_shared: String(is_shared) });
    if (month) q.set('month', month);
    return del<{ deleted: boolean }>(`/budgets?${q.toString()}`);
  },
};

// Forecast & Purchase check
export const forecastApi = {
  get: (scope?: string, includeBudget?: boolean) => {
    const q = new URLSearchParams();
    if (scope) q.set('scope', scope);
    if (includeBudget) q.set('include_budget', '1');
    const qs = q.toString();
    return get<ForecastResult>(`/forecast${qs ? '?' + qs : ''}`);
  },
  purchaseCheck: (amount: number, scope?: string, includeBudget?: boolean) =>
    post<PurchaseCheckResult>('/forecast/purchase-check', { amount, scope, include_budget: Boolean(includeBudget) }),
  toggleSettle: (event_key: string, settled: boolean) => post<{ event_key: string; is_settled: boolean }>('/forecast/settle', { event_key, settled }),
};

// Quick Entry Presets (ADR-0049)
export interface QuickEntryPreset {
  id: string;
  user_id: string;
  name: string;
  type: 'income' | 'expense';
  category: string;
  amount: number | null;
  note: string;
  is_shared: number;
  account_id: string | null;
  account_name?: string | null;
  sort_order: number;
  created_at: string;
}

export interface QuickEntryPresetPayload {
  name: string;
  type: 'income' | 'expense';
  category: string;
  amount?: number | null;
  note?: string;
  is_shared: number;
  account_id?: string | null;
}

export const quickPresetsApi = {
  list: () => get<QuickEntryPreset[]>('/quick-presets'),
  create: (body: QuickEntryPresetPayload) => post<QuickEntryPreset>('/quick-presets', body),
  update: (id: string, body: Partial<QuickEntryPresetPayload>) => put<QuickEntryPreset>(`/quick-presets/${id}`, body),
  delete: (id: string) => del<void>(`/quick-presets/${id}`),
  reorder: (ids: string[]) => put<void>('/quick-presets/reorder', { ids }),
};

async function downloadAuthorizedFile(path: string, fallbackFilename: string): Promise<void> {
  const send = async (token: string | null) =>
    fetch(`${BASE}${path}`, {
      cache: 'no-store',
      headers: token ? await buildAuthHeaders('GET', path, token) : {},
    });

  const token = getToken();
  let res = await send(token);
  if (res.status === 401 && token && adjustClockFromDpopError(res)) {
    res = await send(token);
  }
  if (res.status === 401 && !(res.headers.get('WWW-Authenticate') || '').includes('invalid_dpop_proof')) {
    const newToken = await refreshAccessToken();
    if (newToken) {
      res = await send(newToken);
    } else if (!hasRefreshToken()) {
      clearAllAuth();
      if (typeof window !== 'undefined' && window.location.pathname !== '/login') {
        window.location.href = '/login';
      }
      throw new Error('登入已過期，請重新登入');
    } else {
      throw new Error('連線暫時中斷，無法更新登入狀態，請稍後重試');
    }
  }
  if (!res.ok) {
    throw new Error('匯出失敗');
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fallbackFilename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// Export
export const exportApi = {
  csv: (from?: string, to?: string) => {
    const params = new URLSearchParams();
    if (from) params.set('from', from);
    if (to) params.set('to', to);
    const qs = params.toString();
    return downloadAuthorizedFile(`/export/csv${qs ? `?${qs}` : ''}`, 'transactions.csv');
  },
  recurringCsv: () => downloadAuthorizedFile('/export/recurring', 'recurring.csv'),
};

// Dashboard Bootstrap (ADR-0051: 首屏 9 合 1 聚合端點)
export interface DashboardBootstrapData {
  balance: BalanceSummary;
  accounts: Account[];
  all_accounts: Account[] | null;
  transactions: Transaction[];
  monthly_stats: MonthlyStats[];
  budgets: BudgetWithSpent[];
  budget_summary: BudgetSummary;
  goals: Goal[] | null;
  recurring_items: RecurringItem[] | null;
  quick_presets: QuickEntryPreset[] | null;
}

export const dashboardApi = {
  bootstrapPath: (scope = 'all', month?: string, includeStatic = true) => {
    const q = new URLSearchParams();
    q.set('scope', scope);
    if (month) q.set('month', month);
    if (!includeStatic) q.set('include_static', '0');
    return `/dashboard/bootstrap?${q.toString()}`;
  },
  bootstrap: (scope = 'all', month?: string, includeStatic = true) =>
    get<DashboardBootstrapData>(dashboardApi.bootstrapPath(scope, month, includeStatic)),
};

// Household (摰嗅滬??)
export const householdApi = {
  current: () => get<HouseholdData>('/households/current'),
  create: (name: string) => post<{ id: string; name: string; role: string }>('/households', { name }),
  invite: () => post<{ code: string; expires_at: string }>('/households/invite'),
  join: (code: string) => post<{ household: Household; role: string }>('/households/join', { code }),
  leave: () => del<{ message: string }>('/households/leave'),
  removeMember: (userId: string) => del<{ message: string }>(`/households/members/${userId}`),
  advances: (params?: { history_limit?: number; history_offset?: number }) => {
    const q = new URLSearchParams();
    if (params?.history_limit !== undefined) q.set('history_limit', String(params.history_limit));
    if (params?.history_offset !== undefined) q.set('history_offset', String(params.history_offset));
    const qs = q.toString();
    return get<HouseholdAdvance[]>(`/households/advances${qs ? `?${qs}` : ''}`);
  },
  reimburse: (body: {
    target_user_id: string;
    from_account_id: string;
    to_account_id: string;
    amount: number;
    date?: string;
    note?: string;
    advance_ids?: string[];
    direction?: 'disburse' | 'return';
  }) => post<{
    message: string;
    from_balance: number;
    to_balance: number;
    direction?: 'disburse' | 'return';
  }>('/households/reimburse', body),
  unlinkAdvance: (id: string) => post<{ message: string }>(`/households/advances/${id}/unlink`),
  markAdvancesSettled: (body: { target_user_id: string; advance_ids: string[] }) =>
    post<{ message: string; count: number }>('/households/advances/mark-settled', body),
};

// Bot (LINE & Telegram 璈鈭?
export const botApi = {
  pairingCode: () => post<{ code: string; expires_in_seconds: number; expires_at: string }>('/bot/pairing-code'),
  bindings: () => get<BotBinding[]>('/bot/bindings'),
  unbind: (id: string) => del<{ message: string }>(`/bot/bindings/${id}`),
  testSimulate: (text: string, platform: 'line' | 'telegram' = 'line') =>
    post<{ input: string; reply: string }>('/bot/test-simulate', { text, platform }),
};

// Types
export interface Account {
  id: string;
  user_id: string;
  name: string;
  type: 'bank' | 'credit_card' | 'cash';
  balance: number;
  credit_limit?: number | null;
  statement_day?: number | null;
  payment_due_day?: number | null;
  payment_account_id?: string | null;
  payment_account_name?: string | null;
  payment_account_balance?: number | null;
  payment_account_is_joint?: number | null;
  payment_account_bound_count?: number | null;
  payment_account_bound_billed_total?: number | null;
  unbilled: number;
  color: string;
  is_joint?: number;
  is_reserve?: number;
  parent_account_id?: string | null;
  billed_shared_debt?: number;
  billed_personal_debt?: number;
  unbilled_shared_debt?: number;
  unbilled_personal_debt?: number;
  shared_debt?: number;
  personal_debt?: number;
  is_masked?: boolean;
  created_at: string;
  owner_name?: string;
}

export interface BalanceSummary {
  cashTotal?: number;
  bankTotal: number;
  mainBankTotal?: number;
  reserveBankTotal?: number;
  ccBilled: number;
  ccUnbilled: number;
  available: number;
  monthlyFixed: number;
  settledMonthlyFixed?: number;
  baseRemainingMonthlyFixed?: number;
  catchupMonthlyAdd?: number;
  remainingMonthlyFixed?: number;
  accumulatedSinkingFund?: number;
  priorExpectedSinkingFund?: number;
  reserveShortfall?: number;
  annualFixedTotal?: number;
  annualFixedRemaining?: number;
  monthlyGoals: number;
  monthlyBudget?: number;
  monthSpent?: number;
  remainingBudget?: number;
  disposable: number;
}

export interface Transaction {
  id: string;
  user_id: string;
  account_id: string;
  type: 'income' | 'expense';
  category: string;
  amount: number;
  note: string;
  date: string;
  is_shared?: number;
  unbilled_offset?: number;
  is_billed?: number;
  defer_to_next_statement?: number;
  created_at: string;
  updated_at?: string | null;
  account_name?: string;
  account_is_joint?: number;
  account_type?: string;
  account_balance_after?: number | null;
  reimbursement_id?: string | null;
  pair_tx_id?: string | null;
  user_name?: string;
}

export interface CategorySummary {
  category: string;
  total: number;
}

export interface MonthlyStats {
  month: string;
  type: 'income' | 'expense';
  total: number;
}

export interface RecurringItem {
  id: string;
  user_id: string;
  account_id?: string | null;
  account_name?: string;
  account_is_joint?: number;
  user_name?: string;
  name: string;
  type: 'income' | 'expense';
  category?: string;
  amount: number;
  cycle: 'weekly' | 'monthly' | 'bimonthly' | 'quarterly' | 'semiannual' | 'annual';
  day_of_cycle: number;
  month_of_cycle?: number;
  is_shared?: number;
  created_at: string;
  monthly_share?: number;
  is_settled_current_cycle?: boolean;
  settled_source?: 'transaction' | 'manual' | null;
  settled_amount_this_cycle?: number;
  settled_monthly_share?: number;
  base_remaining_monthly_share?: number;
  remaining_monthly_share?: number;
  accumulated_months?: number;
  accumulated_sinking_fund?: number;
  prior_accumulated_months?: number;
  prior_expected_sinking_fund?: number;
  remaining_months_to_due?: number;
  allocated_reserve_balance?: number;
  shortfall_amount?: number;
  catchup_monthly_add?: number;
  effective_monthly_share?: number;
  annual_total?: number;
  annual_settled?: number;
  annual_remaining?: number;
}

export interface AmortizeResult {
  monthly_expense: number;
  settled_monthly_expense?: number;
  remaining_monthly_expense?: number;
  base_remaining_monthly_expense?: number;
  catchup_monthly_add?: number;
  monthly_income: number;
  settled_monthly_income?: number;
  remaining_monthly_income?: number;
  accumulated_sinking_fund?: number;
  prior_expected_sinking_fund?: number;
  actual_reserve_balance?: number;
  reserve_shortfall?: number;
  annual_total_expense?: number;
  annual_settled_expense?: number;
  annual_remaining_expense?: number;
  items: RecurringItem[];
}

export interface Goal {
  id: string;
  user_id: string;
  name: string;
  emoji: string;
  target_amount: number;
  saved_amount: number;
  monthly_reserve: number;
  deadline?: string | null;
  created_at: string;
}

export interface Budget {
  id: string;
  user_id: string;
  category: string;
  amount: number;
  month: string;
  is_shared?: number;
}

export interface BudgetWithSpent extends Budget {
  is_persistent?: boolean;
  personal_amount?: number;
  shared_amount?: number;
  spent: number;
  over: boolean;
}

export interface BudgetSummary {
  month: string;
  scope: string;
  manual_total_budget: number;
  personal_manual_total_budget: number;
  shared_manual_total_budget: number;
  category_budget_sum: number;
  effective_total_budget: number;
  total_spent: number;
  remaining_budget: number;
  over_budget: boolean;
  category_spending?: CategorySummary[];
}

export interface ForecastResult {
  startingBalance?: number;
  cashTotal?: number;
  bankTotal?: number;
  cardDeduction?: number;
  dailyBalances: Array<{ date: string; balance: number; events: DayEvent[] }>;
  minBalance: number;
  minDate: string;
  willOverdraft: boolean;
  events: DayEvent[];
}

export interface DayEvent {
  event_key?: string;
  date: string;
  name: string;
  type: string;
  amount: number;
  is_shared?: number;
  account_name?: string;
  is_settled?: boolean;
  can_settle?: boolean;
  running_balance?: number;
}

export interface PurchaseCheckResult {
  amount: number;
  verdict: 'safe' | 'caution' | 'danger';
  willOverdraft: boolean;
  affectsSavings: boolean;
  affectedGoals: Array<{ name: string; saved_amount: number; target_amount: number; monthly_reserve: number }>;
  minBalance: number;
}

export interface Household {
  id: string;
  name: string;
  created_by: string;
  created_at: string;
}

export interface HouseholdMember {
  id: string;
  household_id: string;
  user_id: string;
  role: 'admin' | 'member';
  joined_at: string;
  name: string;
  email: string;
}

export interface HouseholdData {
  household: Household | null;
  members: HouseholdMember[];
  myRole: 'admin' | 'member' | null;
  activeInvitation: { code: string; expires_at: string } | null;
}

export interface HouseholdAdvanceItem {
  id: string;
  date: string;
  created_at?: string;
  category: string;
  note: string;
  amount: number;
  account_name: string;
  account_type: string;
  type?: 'expense' | 'income';
  reimbursement_id?: string | null;
  is_billed?: number;
  defer_to_next_statement?: number;
}

export interface HouseholdReimbursementItem {
  id: string;
  user_id?: string;
  account_id?: string;
  date: string;
  created_at?: string;
  amount: number;
  note: string;
  type?: 'income' | 'expense';
  direction?: 'disburse' | 'return';
  account_name: string;
}

export interface ReceivingAccount {
  id: string;
  name: string;
  type: 'bank' | 'cash';
}

export interface HouseholdAdvance {
  user_id: string;
  user_name: string;
  email: string;
  total_advanced: number;
  total_reimbursed: number;
  linked_reimbursed?: number;
  unlinked_reimbursed?: number;
  pending_reimburse: number;
  advance_items?: HouseholdAdvanceItem[];
  settled_items?: HouseholdAdvanceItem[];
  settled_total?: number;
  settled_has_more?: boolean;
  reimbursement_items?: HouseholdReimbursementItem[];
  reimbursement_total?: number;
  reimbursement_has_more?: boolean;
  receiving_accounts?: ReceivingAccount[];
}

export interface BotBinding {
  id: string;
  platform: 'line' | 'telegram';
  platform_user_id: string;
  display_name: string;
  created_at: string;
}

