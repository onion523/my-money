import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertCircle,
  Calendar,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  FileText,
  Home,
  Lock,
  Settings,
} from 'lucide-react';
import {
  txApi,
  type Account,
  type Transaction,
  type TransactionRangeSummary,
} from '../api/client';
import Modal from './Modal';
import TransactionRow from './TransactionRow';
import { formatCurrency, thisMonth } from './utils';
import {
  buildTransactionsFilterUrl,
  getCycleRange,
  summarizeCardCycle,
} from './statementCycle';

export function shiftMonth(ym: string, delta: number): string {
  const [yStr, mStr] = ym.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  if (!Number.isFinite(y) || !Number.isFinite(m)) return thisMonth();
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

export function getMonthDateRange(ym: string): { from: string; to: string } {
  const [yStr, mStr] = ym.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const lastDay = new Date(y, m, 0).getDate();
  return {
    from: `${ym}-01`,
    to: `${ym}-${String(lastDay).padStart(2, '0')}`,
  };
}

function formatMonthTitle(ym: string): string {
  const [y, m] = ym.split('-');
  return `${y} 年 ${Number(m)} 月`;
}

interface AccountStatementModalProps {
  account: Account;
  onClose: () => void;
  onEditAccount?: (account: Account) => void;
}

const MAX_CYCLE_PAGES = 20;

export default function AccountStatementModal({
  account,
  onClose,
  onEditAccount,
}: AccountStatementModalProps) {
  const isCreditCard = account.type === 'credit_card';
  const isMasked = Boolean(account.is_masked);

  const currentYm = thisMonth();
  const [month, setMonth] = useState(currentYm);
  const [cycleOffset, setCycleOffset] = useState(0);

  const [items, setItems] = useState<Transaction[]>([]);
  const [summary, setSummary] = useState<TransactionRangeSummary | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const requestIdRef = useRef(0);

  const cycleRange = useMemo(
    () => (isCreditCard ? getCycleRange(account.statement_day, cycleOffset) : null),
    [isCreditCard, account.statement_day, cycleOffset],
  );

  const activeDateRange = useMemo(() => {
    if (isCreditCard && cycleRange) {
      return { from: cycleRange.from, to: cycleRange.to };
    }
    return getMonthDateRange(month);
  }, [isCreditCard, cycleRange, month]);

  const loadData = async () => {
    const reqId = ++requestIdRef.current;
    setLoading(true);
    setError('');
    const { from, to } = activeDateRange;

    try {
      if (isCreditCard) {
        const usePriorDeferred = Boolean(cycleRange && !cycleRange.isCalendarFallback);
        const cycleStmtDate = usePriorDeferred && cycleRange && !cycleRange.isCurrent ? cycleRange.to : undefined;
        // 信用卡週期明細需載入整期所有分頁（含上期延入款），確保刷卡／刷退／還款摘要 100% 精準
        const collected: Transaction[] = [];
        let cursor: string | null = null;
        for (let page = 0; page < MAX_CYCLE_PAGES; page += 1) {
          const pageRes = await txApi.listPage({
            scope: 'all',
            account_id: account.id,
            from,
            to,
            limit: '200',
            ...(usePriorDeferred ? { include_prior_deferred: '1' } : {}),
            ...(cycleStmtDate ? { cycle_statement_date: cycleStmtDate } : {}),
            ...(cursor ? { cursor } : {}),
          });
          if (reqId !== requestIdRef.current) return;
          collected.push(...(pageRes.data || []));
          cursor = pageRes.nextCursor ?? null;
          if (!cursor) break;
        }
        setItems(collected);
        setNextCursor(cursor);
        setSummary(null);
      } else {
        const [pageRes, sumRes] = await Promise.all([
          txApi.listPage({ scope: 'all', account_id: account.id, from, to, limit: '100' }),
          txApi.summaryRange({ scope: 'all', account_id: account.id, from, to }),
        ]);
        if (reqId !== requestIdRef.current) return;
        setItems(pageRes.data || []);
        setNextCursor(pageRes.nextCursor ?? null);
        setSummary(sumRes);
      }
    } catch (err: any) {
      if (reqId !== requestIdRef.current) return;
      setError(err?.message || '無法載入帳戶收支明細');
    } finally {
      if (reqId === requestIdRef.current) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    loadData();
  }, [account.id, isCreditCard, activeDateRange.from, activeDateRange.to]);

  const handleLoadMore = async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    const { from, to } = activeDateRange;
    try {
      const pageRes = await txApi.listPage({
        scope: 'all',
        account_id: account.id,
        from,
        to,
        limit: '100',
        cursor: nextCursor,
      });
      setItems((prev) => [...prev, ...(pageRes.data || [])]);
      setNextCursor(pageRes.nextCursor ?? null);
    } catch (err: any) {
      setError(err?.message || '載入更多明細失敗');
    } finally {
      setLoadingMore(false);
    }
  };

  const totalIncome = summary?.total_income ?? 0;
  const totalExpense = summary?.total_expense ?? 0;
  const net = totalIncome - totalExpense;
  const totalCount = summary?.count ?? items.length;

  const priorDeferredItems = useMemo(() => {
    if (!isCreditCard || !cycleRange || cycleRange.isCalendarFallback) return [];
    return items.filter((tx) => tx.date < cycleRange.from);
  }, [isCreditCard, cycleRange, items]);

  const currentCycleItems = useMemo(() => {
    if (!isCreditCard || !cycleRange || cycleRange.isCalendarFallback) return items;
    return items.filter((tx) => tx.date >= cycleRange.from);
  }, [isCreditCard, cycleRange, items]);

  const cardSummary = useMemo(
    () => (isCreditCard ? summarizeCardCycle(items, cycleRange && !cycleRange.isCalendarFallback ? cycleRange.from : undefined) : null),
    [isCreditCard, items, cycleRange],
  );

  const modalTitle = isCreditCard
    ? `${account.name} · 結帳週期明細${isMasked ? '（僅顯示公帳代墊）' : ''}`
    : `${account.name} · 月度明細`;

  const periodTitleText = cycleRange
    ? `${cycleRange.from} ～ ${cycleRange.to}${cycleRange.isCurrent ? '（本期）' : ''}`
    : formatMonthTitle(month);

  return (
    <Modal title={modalTitle} onClose={onClose}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {/* 帳戶歸屬與目前餘額／狀態 */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 8,
            padding: '10px 12px',
            borderRadius: 10,
            background: 'var(--bg-surface-2)',
            border: '1px solid var(--border-color)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            {account.is_joint === 1 ? (
              <span className="badge badge-primary" style={{ fontSize: '0.72rem', gap: 3 }}>
                <Home size={11} /> 公帳
              </span>
            ) : (
              <span className="badge badge-secondary" style={{ fontSize: '0.72rem', gap: 3 }}>
                <Lock size={11} /> 私帳
              </span>
            )}
            <span className="text-xs text-muted">
              {isCreditCard
                ? account.statement_day
                  ? `每月 ${account.statement_day} 日結帳`
                  : '信用卡帳戶'
                : account.type === 'cash'
                  ? '現金錢包'
                  : account.is_reserve === 1
                    ? '預留金帳戶'
                    : '銀行存款帳戶'}
            </span>
          </div>
          {isCreditCard ? (
            isMasked ? (
              <span
                className="text-xs"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  color: 'var(--color-primary)',
                  fontWeight: 600,
                }}
              >
                <Lock size={12} />
                <span>僅顯示公帳代墊</span>
              </span>
            ) : (
              <div style={{ fontSize: '0.84rem', fontWeight: 600, color: 'var(--text-secondary)' }}>
                已出帳 <strong style={{ color: 'var(--text-primary)' }}>{formatCurrency(account.balance)}</strong>
                <span style={{ opacity: 0.45, margin: '0 6px' }}>·</span>
                未出帳 <strong style={{ color: 'var(--text-primary)' }}>{formatCurrency(account.unbilled || 0)}</strong>
              </div>
            )
          ) : (
            <div style={{ fontSize: '0.92rem', fontWeight: 700, color: 'var(--text-primary)' }}>
              目前餘額：{formatCurrency(account.balance)}
            </div>
          )}
        </div>

        {/* 未設定結帳日退回自然月提示 */}
        {isCreditCard && cycleRange?.isCalendarFallback && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 8,
              padding: '8px 12px',
              borderRadius: 8,
              background: 'rgba(245, 158, 11, 0.1)',
              border: '1px solid rgba(245, 158, 11, 0.35)',
              color: 'var(--color-amber-text)',
              fontSize: '0.82rem',
            }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <Calendar size={14} />
              <span>未設定結帳日，以自然月顯示</span>
            </span>
            {!isMasked && onEditAccount && (
              <button
                type="button"
                className="btn btn-xs btn-secondary"
                style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                onClick={() => {
                  onClose();
                  onEditAccount(account);
                }}
              >
                <Settings size={12} />
                <span>設定結帳日</span>
              </button>
            )}
          </div>
        )}

        {/* 週期／月份切換列 */}
        {isCreditCard && cycleRange ? (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              flexWrap: 'wrap',
            }}
          >
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              aria-label="上一期"
              onClick={() => setCycleOffset((o) => o - 1)}
            >
              <ChevronLeft size={15} />
              <span>上一期</span>
            </button>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
              <strong style={{ fontSize: '0.9rem' }}>{periodTitleText}</strong>
              {!cycleRange.isCurrent && (
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  style={{ fontSize: '0.72rem', padding: '2px 7px' }}
                  onClick={() => setCycleOffset(0)}
                >
                  回到本期
                </button>
              )}
            </div>
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              aria-label="下一期"
              disabled={cycleRange.isCurrent}
              onClick={() => setCycleOffset((o) => Math.min(0, o + 1))}
            >
              <span>下一期</span>
              <ChevronRight size={15} />
            </button>
          </div>
        ) : (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              aria-label="上個月"
              onClick={() => setMonth((m) => shiftMonth(m, -1))}
            >
              <ChevronLeft size={15} />
              <span>上個月</span>
            </button>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <strong style={{ fontSize: '0.95rem' }}>{formatMonthTitle(month)}</strong>
              {month !== currentYm && (
                <button
                  type="button"
                  className="btn btn-xs btn-ghost"
                  style={{ fontSize: '0.72rem', padding: '2px 7px' }}
                  onClick={() => setMonth(currentYm)}
                >
                  回本月
                </button>
              )}
            </div>
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              aria-label="下個月"
              onClick={() => setMonth((m) => shiftMonth(m, 1))}
            >
              <span>下個月</span>
              <ChevronRight size={15} />
            </button>
          </div>
        )}

        {/* 摘要指標 */}
        {isCreditCard && cardSummary ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
                gap: 8,
              }}
            >
              <div style={{ padding: '8px 10px', borderRadius: 10, background: 'var(--bg-surface-2)', border: '1px solid var(--border-color)' }}>
                <div className="text-xs text-muted">刷卡金額（{cardSummary.spendCount} 筆）</div>
                <div style={{ fontWeight: 700, fontSize: '0.92rem', color: 'var(--color-danger)', marginTop: 2 }}>
                  {formatCurrency(cardSummary.spend)}
                </div>
              </div>
              <div style={{ padding: '8px 10px', borderRadius: 10, background: 'var(--bg-surface-2)', border: '1px solid var(--border-color)' }}>
                <div className="text-xs text-muted">刷退折抵（{cardSummary.refundCount} 筆）</div>
                <div style={{ fontWeight: 700, fontSize: '0.92rem', color: 'var(--color-success)', marginTop: 2 }}>
                  -{formatCurrency(cardSummary.refund)}
                </div>
              </div>
              <div style={{ padding: '8px 10px', borderRadius: 10, background: 'var(--bg-surface-2)', border: '1px solid var(--border-color)' }}>
                <div className="text-xs text-muted">週期淨消費</div>
                <div style={{ fontWeight: 700, fontSize: '0.92rem', color: 'var(--text-primary)', marginTop: 2 }}>
                  {formatCurrency(cardSummary.net)}
                </div>
              </div>
            </div>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '6px 10px',
                borderRadius: 8,
                background: 'var(--bg-surface-2)',
                border: '1px solid var(--border-color)',
                fontSize: '0.8rem',
              }}
            >
              <span className="text-muted">本期還款（不計入週期淨消費）</span>
              <span style={{ fontWeight: 600, color: 'var(--color-success)' }}>
                {formatCurrency(cardSummary.repayment)}（{cardSummary.repaymentCount} 筆）
              </span>
            </div>
            {(cardSummary.priorDeferredCount > 0 || cardSummary.deferredOutCount > 0) && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: 10,
                  padding: '6px 10px',
                  borderRadius: 8,
                  background: 'rgba(245, 158, 11, 0.08)',
                  border: '1px solid rgba(245, 158, 11, 0.28)',
                  fontSize: '0.76rem',
                  color: 'var(--color-amber-text)',
                }}
              >
                {cardSummary.priorDeferredCount > 0 && (
                  <span>
                    含上期延入 <strong>{cardSummary.priorDeferredCount} 筆</strong>（{formatCurrency(cardSummary.priorDeferredNet)}）
                  </span>
                )}
                {cardSummary.deferredOutCount > 0 && (
                  <span>
                    已扣除本期延至下期 <strong>{cardSummary.deferredOutCount} 筆</strong>（{formatCurrency(cardSummary.deferredOutNet)}）
                  </span>
                )}
              </div>
            )}
          </div>
        ) : (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
              gap: 8,
            }}
          >
            <div style={{ padding: '8px 10px', borderRadius: 10, background: 'var(--bg-surface-2)', border: '1px solid var(--border-color)' }}>
              <div className="text-xs text-muted">總收入</div>
              <div style={{ fontWeight: 700, fontSize: '0.92rem', color: 'var(--color-success)', marginTop: 2 }}>
                +{formatCurrency(totalIncome)}
              </div>
            </div>
            <div style={{ padding: '8px 10px', borderRadius: 10, background: 'var(--bg-surface-2)', border: '1px solid var(--border-color)' }}>
              <div className="text-xs text-muted">總支出</div>
              <div style={{ fontWeight: 700, fontSize: '0.92rem', color: 'var(--color-danger)', marginTop: 2 }}>
                -{formatCurrency(totalExpense)}
              </div>
            </div>
            <div style={{ padding: '8px 10px', borderRadius: 10, background: 'var(--bg-surface-2)', border: '1px solid var(--border-color)' }}>
              <div className="text-xs text-muted">淨變動（{totalCount} 筆）</div>
              <div style={{ fontWeight: 700, fontSize: '0.92rem', color: net >= 0 ? 'var(--color-success)' : 'var(--color-danger)', marginTop: 2 }}>
                {net >= 0 ? '+' : ''}{formatCurrency(net)}
              </div>
            </div>
          </div>
        )}

        {/* 錯誤提示 */}
        {error && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              padding: '8px 12px',
              borderRadius: 8,
              background: 'rgba(255,107,107,0.1)',
              border: '1px solid var(--color-danger)',
              color: 'var(--color-danger)',
              fontSize: '0.84rem',
            }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <AlertCircle size={15} />
              <span>{error}</span>
            </span>
            <button type="button" className="btn btn-xs btn-secondary" onClick={loadData}>
              重試
            </button>
          </div>
        )}

        {/* 明細清單 */}
        <div
          style={{
            maxHeight: '50vh',
            overflowY: 'auto',
            borderRadius: 10,
            border: '1px solid var(--border-color)',
            background: 'var(--bg-surface)',
          }}
        >
          {loading ? (
            <div className="text-sm text-muted" style={{ textAlign: 'center', padding: '28px 12px' }}>
              載入明細中...
            </div>
          ) : items.length === 0 ? (
            <div className="text-sm text-muted" style={{ textAlign: 'center', padding: '32px 12px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}>
              <FileText size={28} style={{ opacity: 0.45 }} />
              <span>{periodTitleText} 尚無收支明細</span>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column' }}>
              {priorDeferredItems.length > 0 && (
                <div>
                  <div
                    style={{
                      padding: '6px 12px',
                      fontSize: '0.76rem',
                      fontWeight: 700,
                      color: 'var(--color-amber-text)',
                      background: 'rgba(245, 158, 11, 0.12)',
                      borderBottom: '1px solid rgba(245, 158, 11, 0.25)',
                    }}
                  >
                    上期延入（{priorDeferredItems.length} 筆）
                  </div>
                  {priorDeferredItems.map((tx) => (
                    <TransactionRow key={tx.id} tx={tx} showDate isPriorDeferred />
                  ))}
                  <div
                    style={{
                      padding: '6px 12px',
                      fontSize: '0.76rem',
                      fontWeight: 600,
                      color: 'var(--text-secondary)',
                      background: 'var(--bg-surface-2)',
                      borderTop: '1px solid var(--border-color)',
                      borderBottom: '1px solid var(--border-color)',
                    }}
                  >
                    本期收支（{currentCycleItems.length} 筆）
                  </div>
                </div>
              )}
              {currentCycleItems.map((tx) => {
                const isDeferredOut = Boolean(
                  isCreditCard && tx.defer_to_next_statement === 1 && tx.is_billed !== 1,
                );
                return (
                  <TransactionRow key={tx.id} tx={tx} showDate isDeferredOut={isDeferredOut} />
                );
              })}
              {nextCursor && (
                <div style={{ padding: 10, textAlign: 'center', borderTop: '1px solid var(--border-color)' }}>
                  <button
                    type="button"
                    className="btn btn-sm btn-secondary"
                    disabled={loadingMore}
                    onClick={handleLoadMore}
                  >
                    {loadingMore ? '載入中...' : '載入更多明細'}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {/* 底部操作列 */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <Link
            to={buildTransactionsFilterUrl({
              account_id: account.id,
              from: activeDateRange.from,
              to: activeDateRange.to,
              include_prior_deferred: Boolean(isCreditCard && cycleRange && !cycleRange.isCalendarFallback),
              cycle_statement_date:
                isCreditCard && cycleRange && !cycleRange.isCalendarFallback && !cycleRange.isCurrent
                  ? cycleRange.to
                  : undefined,
            })}
            onClick={onClose}
            className="btn btn-sm btn-ghost"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
          >
            <ExternalLink size={14} />
            <span>前往收支明細頁</span>
          </Link>
          <button type="button" className="btn btn-sm btn-secondary" onClick={onClose}>
            關閉
          </button>
        </div>
      </div>
    </Modal>
  );
}
