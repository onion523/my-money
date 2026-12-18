import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertCircle, ChevronLeft, ChevronRight, ExternalLink, FileText, Home, Lock } from 'lucide-react';
import {
  txApi,
  type Account,
  type Transaction,
  type TransactionRangeSummary,
} from '../api/client';
import Modal from './Modal';
import TransactionRow from './TransactionRow';
import { formatCurrency, thisMonth } from './utils';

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
}

export default function AccountStatementModal({ account, onClose }: AccountStatementModalProps) {
  const currentYm = thisMonth();
  const [month, setMonth] = useState(currentYm);
  const [items, setItems] = useState<Transaction[]>([]);
  const [summary, setSummary] = useState<TransactionRangeSummary | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');

  const loadMonth = async (targetYm: string) => {
    setLoading(true);
    setError('');
    const { from, to } = getMonthDateRange(targetYm);
    try {
      const [pageRes, sumRes] = await Promise.all([
        txApi.listPage({ scope: 'all', account_id: account.id, from, to, limit: '100' }),
        txApi.summaryRange({ scope: 'all', account_id: account.id, from, to }),
      ]);
      setItems(pageRes.data || []);
      setNextCursor(pageRes.nextCursor ?? null);
      setSummary(sumRes);
    } catch (err: any) {
      setError(err?.message || '無法載入帳戶收支明細');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadMonth(month);
  }, [account.id, month]);

  const handleLoadMore = async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    const { from, to } = getMonthDateRange(month);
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

  return (
    <Modal title={`${account.name} · 月度明細`} onClose={onClose}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {/* 帳戶目前餘額與歸屬 */}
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
              {account.type === 'cash' ? '現金錢包' : account.is_reserve === 1 ? '預留金帳戶' : '銀行存款帳戶'}
            </span>
          </div>
          <div style={{ fontSize: '0.92rem', fontWeight: 700, color: 'var(--text-primary)' }}>
            目前餘額：{formatCurrency(account.balance)}
          </div>
        </div>

        {/* 月份切換列 */}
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

        {/* 當月收支小計 */}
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
            <button type="button" className="btn btn-xs btn-secondary" onClick={() => loadMonth(month)}>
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
              <span>{formatMonthTitle(month)} 尚無收支明細</span>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column' }}>
              {items.map((tx) => (
                <TransactionRow key={tx.id} tx={tx} showDate />
              ))}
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
            to="/transactions"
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
