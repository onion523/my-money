// 信用卡結帳週期明細與收支明細頁 URL 初始篩選之純函式（#270）

export interface TransactionsFilterParams {
  account_id?: string;
  from?: string;
  to?: string;
  include_prior_deferred?: boolean;
  cycle_statement_date?: string;
}

export interface CycleRangeResult {
  from: string;
  to: string;
  isCurrent: boolean;
  isCalendarFallback: boolean;
}

export interface CardCycleSummary {
  spend: number;
  spendCount: number;
  refund: number;
  refundCount: number;
  net: number;
  repayment: number;
  repaymentCount: number;
  priorDeferredCount: number;
  priorDeferredNet: number;
  deferredOutCount: number;
  deferredOutNet: number;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidDateString(value: string | null | undefined): value is string {
  if (!value || !DATE_RE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** 取得台灣時區（Asia/Taipei）今日日期字串 YYYY-MM-DD */
export function getTaipeiToday(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const y = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const m = parts.find((p) => p.type === 'month')?.value ?? '01';
  const d = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${y}-${m}-${d}`;
}

function shiftYearMonth(year: number, month: number, delta: number): { year: number; month: number } {
  const total = year * 12 + (month - 1) + delta;
  return {
    year: Math.floor(total / 12),
    month: (total % 12 + 12) % 12 + 1,
  };
}

function getMonthStatementDate(year: number, month: number, statementDay: number): string {
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const day = Math.min(statementDay, lastDay);
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function getNextDay(dateStr: string): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 1));
  return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(next.getUTCDate()).padStart(2, '0')}`;
}

/**
 * 推算信用卡「進行中結帳週期」或往前數期之日期區間（#270）
 * - offset = 0 為進行中週期（上次結帳日隔天 ～ 下次結帳日）；結帳日當天歸於以該日結束之週期
 * - offset < 0 往前切換；offset > 0 一律夾限為 0（不切至未來）
 * - statementDay 缺漏或無效時退回自然月（含 offset 往前切換）
 */
export function getCycleRange(
  statementDay: number | null | undefined,
  offset = 0,
  todayStr: string = getTaipeiToday(),
): CycleRangeResult {
  const safeOffset = Math.min(0, Math.trunc(Number.isFinite(offset) ? offset : 0));
  const [currYear, currMonth] = todayStr.split('-').map(Number);

  const hasValidDay =
    typeof statementDay === 'number' &&
    Number.isInteger(statementDay) &&
    statementDay >= 1 &&
    statementDay <= 31;

  if (!hasValidDay) {
    const target = shiftYearMonth(currYear, currMonth, safeOffset);
    const lastDay = new Date(Date.UTC(target.year, target.month, 0)).getUTCDate();
    const ym = `${target.year}-${String(target.month).padStart(2, '0')}`;
    return {
      from: `${ym}-01`,
      to: `${ym}-${String(lastDay).padStart(2, '0')}`,
      isCurrent: safeOffset === 0,
      isCalendarFallback: true,
    };
  }

  const currStmt = getMonthStatementDate(currYear, currMonth, statementDay);
  const baseEnd = todayStr <= currStmt
    ? { year: currYear, month: currMonth }
    : shiftYearMonth(currYear, currMonth, 1);

  const targetEnd = shiftYearMonth(baseEnd.year, baseEnd.month, safeOffset);
  const targetPrev = shiftYearMonth(targetEnd.year, targetEnd.month, -1);

  const to = getMonthStatementDate(targetEnd.year, targetEnd.month, statementDay);
  const prevStmt = getMonthStatementDate(targetPrev.year, targetPrev.month, statementDay);
  const from = getNextDay(prevStmt);

  return {
    from,
    to,
    isCurrent: safeOffset === 0,
    isCalendarFallback: false,
  };
}

/**
 * 計算信用卡結帳週期語意摘要（#270, #279）：
 * - 納入上期延入款（date < cycleFrom）
 * - 扣除本期區間內已標記延至下期之項目（date >= cycleFrom && defer_to_next_statement === 1 && is_billed !== 1）
 * - 刷卡金額（expense）、刷退折抵（income 且非「信用卡還款」）、週期淨消費 = 刷卡金額 - 刷退折抵
 * - 本期還款（income 且分類為「信用卡還款」，不混入淨消費）
 */
export function summarizeCardCycle(
  txs: Array<{
    type: string;
    category?: string;
    amount: number;
    date?: string;
    defer_to_next_statement?: number;
    is_billed?: number;
  }>,
  cycleFrom?: string,
): CardCycleSummary {
  let spend = 0;
  let spendCount = 0;
  let refund = 0;
  let refundCount = 0;
  let repayment = 0;
  let repaymentCount = 0;
  let priorDeferredCount = 0;
  let priorDeferredNet = 0;
  let deferredOutCount = 0;
  let deferredOutNet = 0;

  for (const tx of txs) {
    const amt = Number(tx.amount || 0);
    if (tx.type === 'income' && tx.category === '信用卡還款') {
      repayment += amt;
      repaymentCount += 1;
      continue;
    }

    const isPriorDeferred = Boolean(cycleFrom && tx.date && tx.date < cycleFrom);
    const isDeferredOut = !isPriorDeferred && Number(tx.defer_to_next_statement || 0) === 1 && Number(tx.is_billed || 0) !== 1;

    if (isDeferredOut) {
      deferredOutCount += 1;
      deferredOutNet += tx.type === 'expense' ? amt : -amt;
      continue;
    }

    if (isPriorDeferred) {
      priorDeferredCount += 1;
      priorDeferredNet += tx.type === 'expense' ? amt : -amt;
    }

    if (tx.type === 'expense') {
      spend += amt;
      spendCount += 1;
    } else if (tx.type === 'income') {
      refund += amt;
      refundCount += 1;
    }
  }

  return {
    spend,
    spendCount,
    refund,
    refundCount,
    net: spend - refund,
    repayment,
    repaymentCount,
    priorDeferredCount,
    priorDeferredNet,
    deferredOutCount,
    deferredOutNet,
  };
}

/** 組裝帶入帳戶與日期區間初始篩選之收支明細頁連結 */
export function buildTransactionsFilterUrl(params: TransactionsFilterParams): string {
  const qs = new URLSearchParams();
  if (params.account_id) qs.set('account_id', params.account_id);
  if (params.from) qs.set('from', params.from);
  if (params.to) qs.set('to', params.to);
  if (params.include_prior_deferred && params.account_id && params.from) {
    qs.set('include_prior_deferred', '1');
    if (params.cycle_statement_date && isValidDateString(params.cycle_statement_date)) {
      qs.set('cycle_statement_date', params.cycle_statement_date);
    }
  }
  const s = qs.toString();
  return s ? `/transactions?${s}` : '/transactions';
}

/** 解析收支明細頁 URL 初始篩選；無效值一律忽略 */
export function parseTransactionsFilterParams(search: URLSearchParams): TransactionsFilterParams {
  const result: TransactionsFilterParams = {};
  const accountId = search.get('account_id')?.trim();
  if (accountId) result.account_id = accountId;
  const from = search.get('from');
  const to = search.get('to');
  const validFrom = isValidDateString(from) ? from : undefined;
  const validTo = isValidDateString(to) ? to : undefined;
  if (validFrom && validTo && validFrom > validTo) return result;
  if (validFrom) result.from = validFrom;
  if (validTo) result.to = validTo;

  const incPrior = search.get('include_prior_deferred');
  if ((incPrior === '1' || incPrior === 'true') && result.account_id && result.from) {
    result.include_prior_deferred = true;
    const stmtDate = search.get('cycle_statement_date');
    if (isValidDateString(stmtDate)) {
      result.cycle_statement_date = stmtDate;
    }
  }
  return result;
}
