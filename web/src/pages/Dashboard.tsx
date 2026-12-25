import { DashboardSkeleton } from '../components/Skeleton'
import { useState, useEffect, useMemo, useRef } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { useStore } from '../store/useStore'
import { dashboardApi, txApi, quickPresetsApi, getCachedData, DashboardBootstrapData, Account, Transaction, RecurringItem, QuickEntryPreset, BudgetSummary } from '../api/client'
import { formatCurrency, formatDate, today, thisMonth, getGreeting, CATEGORIES, buildHistoryMemo, recommendCategory, compareTransactionsNewestFirst } from '../components/utils'
import { GoalIcon, CategoryIcon } from '../components/icons'
import ScopeTabBar from '../components/ScopeTabBar'
import Modal from '../components/Modal'
import ProgressBar from '../components/ProgressBar'
import TransactionRow from '../components/TransactionRow'
import FormulaTooltip from '../components/FormulaTooltip'
import RecurringPresetSelect from '../components/RecurringPresetSelect'
import QuickPresetChips from '../components/QuickPresetChips'
import QuickPresetsManagerModal from '../components/QuickPresetsManagerModal'
import { mergeRecurringPresetIntoForm, resetPresetSelectionOnTypeChange } from '../components/recurringPreset'
import { applyQuickEntryPreset, buildQuickPresetPayloadFromForm, filterQuickPresetsByScope } from '../components/quickEntryPreset'
import { applySharedFlagChange, filterAccountsForSharedFlag, JOINT_ACCOUNT_PERSONAL_GUARD_MSG } from '../api/jointAccountGuard'
import {
  AlertCircle,
  Wallet,
  PiggyBank,
  TrendingDown,
  TrendingUp,
  Plus,
  AlertTriangle,
  CreditCard,
  Building,
  Sparkles,
  ChevronRight,
  ArrowUpRight,
  ArrowDownRight,
  Calendar,
  Home,
  Lock,
  User,
  Landmark,
  CheckCircle2,
  Sliders,
} from 'lucide-react'

export default function Dashboard() {
  const { user, balance, setBalance, accounts, setAccounts, transactions, setTransactions } = useStore()
  const [loading, setLoading] = useState(true)
  const [showAddModal, setShowAddModal] = useState(false)
  const [budgets, setBudgets] = useState<any[]>([])
  const [budgetSummary, setBudgetSummary] = useState<BudgetSummary | null>(null)
  const [goalsList, setGoalsList] = useState<any[]>([])
  const [recurringItems, setRecurringItems] = useState<RecurringItem[]>([])
  const [selectedRecurringId, setSelectedRecurringId] = useState('')
  const [quickPresets, setQuickPresets] = useState<QuickEntryPreset[]>([])
  const [activePresetId, setActivePresetId] = useState<string | null>(null)
  const [showPresetsManager, setShowPresetsManager] = useState(false)
  const [saveAsPreset, setSaveAsPreset] = useState(false)
  const [allAccounts, setAllAccounts] = useState<Account[]>([])
  const amountInputRef = useRef<HTMLInputElement | null>(null)
  const [monthlyStats, setMonthlyStats] = useState<any[]>([])
  const [viewScope, setViewScope] = useState<'all' | 'household' | 'personal'>('all')
  const hasLoadedStaticRef = useRef(false)
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()

  useEffect(() => {
    if (searchParams.get('quickAdd') === '1') {
      setShowAddModal(true)
      searchParams.delete('quickAdd')
      setSearchParams(searchParams, { replace: true })
    }
  }, [searchParams, setSearchParams])

  // 快速新增表單
  const [form, setForm] = useState({
    account_id: '',
    type: 'expense' as 'expense' | 'income',
    category: '餐飲',
    amount: '',
    note: '',
    date: today(),
    is_shared: 1, // 1: 公帳, 0: 個人私帳
  })
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState('')
  const [loadError, setLoadError] = useState<string | null>(null)
  const [isCategoryManuallyChanged, setIsCategoryManuallyChanged] = useState(false)
  const [recommendationHint, setRecommendationHint] = useState<string | null>(null)

  const historyMemo = useMemo(() => buildHistoryMemo(transactions), [transactions])

  const applyBootstrapData = (data: DashboardBootstrapData, scope: string, shouldFetchStatic: boolean) => {
    if (data.balance) setBalance(data.balance)
    setAccounts(data.accounts || [])
    if (scope === 'all') {
      setAllAccounts(data.accounts || [])
    } else if (data.all_accounts !== null && data.all_accounts !== undefined) {
      setAllAccounts(data.all_accounts)
    }
    setTransactions(data.transactions || [])
    setMonthlyStats(data.monthly_stats || [])
    setBudgets(data.budgets || [])
    if (data.budget_summary) setBudgetSummary(data.budget_summary)
    if (data.goals !== null && data.goals !== undefined) setGoalsList(data.goals)
    if (data.recurring_items !== null && data.recurring_items !== undefined) setRecurringItems(data.recurring_items)
    if (data.quick_presets !== null && data.quick_presets !== undefined) setQuickPresets(data.quick_presets)
    if (shouldFetchStatic) hasLoadedStaticRef.current = true
  }

  const loadData = async (scope = viewScope, forceStatic = false) => {
    const currentMonthStr = thisMonth()
    const shouldFetchStatic = forceStatic || !hasLoadedStaticRef.current
    const path = dashboardApi.bootstrapPath(scope, currentMonthStr, shouldFetchStatic)
    const fallbackCached = !shouldFetchStatic
      ? getCachedData<DashboardBootstrapData>(dashboardApi.bootstrapPath(scope, currentMonthStr, true))
      : undefined
    const cached = getCachedData<DashboardBootstrapData>(path) ?? fallbackCached
    if (cached) {
      applyBootstrapData(cached, scope, shouldFetchStatic)
      setLoading(false)
    }

    try {
      if (!cached) setLoading(true)
      setLoadError(null)
      // ADR-0051: 單一 GET /dashboard/bootstrap 聚合端點取代原先 9 支併發請求
      const data = await dashboardApi.bootstrap(scope, currentMonthStr, shouldFetchStatic)
      applyBootstrapData(data, scope, shouldFetchStatic)
    } catch (e: any) {
      console.error('Failed to load dashboard data:', e)
      if (!cached) setLoadError(e.message || '資料載入失敗，請檢查網路連線或伺服器狀態')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadData(viewScope)
  }, [viewScope])

  const handleQuickAdd = async (e: React.FormEvent) => {
    e.preventDefault()
    setSubmitError('')
    if (!form.account_id) {
      setSubmitError(accounts.length === 0 ? '請先至「帳戶管理」建立至少一個帳戶' : '請選擇扣款或存入帳戶')
      return
    }
    const amt = parseFloat(form.amount)
    if (isNaN(amt) || amt <= 0) {
      setSubmitError('請輸入正確的金額')
      return
    }

    try {
      setSubmitting(true)
      await txApi.create({
        account_id: form.account_id,
        type: form.type,
        category: form.category,
        amount: amt,
        note: form.note.trim(),
        date: form.date,
        is_shared: form.is_shared,
      })
      if (saveAsPreset) {
        const createdPreset = await quickPresetsApi
          .create(buildQuickPresetPayloadFromForm(form))
          .catch(() => null)
        if (createdPreset) {
          setQuickPresets(prev => [...prev, createdPreset])
        }
      }
      setShowAddModal(false)
      setSelectedRecurringId('')
      setActivePresetId(null)
      setSaveAsPreset(false)
      setIsCategoryManuallyChanged(false)
      setRecommendationHint(null)
      setForm(p => ({ ...p, amount: '', note: '', date: today() }))
      loadData(viewScope, true)
    } catch (err: any) {
      setSubmitError(err.message || '記帳失敗')
    } finally {
      setSubmitting(false)
    }
  }

  // 本月收支計算 (依目前選定之視角)
  const thisMonthStr = today().slice(0, 7)
  const monthTransactions = transactions.filter(t => {
    if (!t.date?.startsWith(thisMonthStr)) return false
    if (viewScope === 'household') return t.is_shared === 1
    if (viewScope === 'personal') return t.is_shared === 0
    return true
  })
  const thisMonthData = monthlyStats.filter((m: any) => m.month === thisMonthStr)
  const monthIncome = thisMonthData.find((m: any) => m.type === 'income')?.total || 0
  const monthExpense = thisMonthData.find((m: any) => m.type === 'expense')?.total || 0

  // 警示預算
  const overBudgets = budgets.filter(b => b.over)

  // 視角防禦過濾帳戶清單
  const displayAccounts = accounts.filter(acc => {
    if (viewScope === 'household') {
      return acc.is_joint === 1;
    }
    if (viewScope === 'personal') {
      return acc.is_joint === 0 && (!user || acc.user_id === user.id);
    }
    return true;
  });

  if (loading && !balance) {
    return <DashboardSkeleton />
  }

  return (
    <div className="fade-in">
      {loadError && (
        <div className="alert alert-danger flex items-center justify-between" style={{ marginBottom: 20 }}>
          <div className="flex items-center gap-2">
            <AlertCircle size={18} />
            <span><strong>資料載入失敗</strong>：{loadError}</span>
          </div>
          <button
            className="btn btn-secondary"
            onClick={() => loadData(viewScope)}
            style={{ padding: '4px 12px', fontSize: '0.85rem' }}
          >
            重新嘗試
          </button>
        </div>
      )}
      {/* 頁面標題 */}
      <div className="page-header-row">
        <div>
          <h1 className="page-title flex items-center gap-xs">
            <span>{getGreeting()}，{user?.name || '朋友'}</span>
            <Sparkles size={24} color="var(--color-primary)" />
          </h1>
          <p className="page-subtitle">這裡是您本月的財務總覽與即時收支數據</p>
        </div>
        <div className="header-actions">
          <button
            id="btn-quick-add"
            className="btn btn-primary"
            onClick={() => setShowAddModal(true)}
          >
            <Plus size={18} />
            <span>快速記帳</span>
          </button>
        </div>
      </div>

      {/* 帳本視角切換器 */}
      <div style={{ marginBottom: 16 }}>
        <ScopeTabBar scope={viewScope} onChange={setViewScope} />
      </div>

      {/* 常用記帳快捷列 (ADR-0049：首頁預設收合，隨視角頁籤過濾，空狀態顯示引導) */}
      <div style={{ marginBottom: 20 }}>
        <QuickPresetChips
          collapsible
          defaultCollapsed
          presets={filterQuickPresetsByScope(quickPresets, viewScope)}
          onSelect={(preset) => {
            const modalAccounts = allAccounts.length > 0 ? allAccounts : accounts
            const applied = applyQuickEntryPreset({ preset, availableAccounts: modalAccounts })
            setSelectedRecurringId('')
            setActivePresetId(preset.id)
            setSaveAsPreset(false)
            setSubmitError('')
            setIsCategoryManuallyChanged(true)
            setRecommendationHint(null)
            setForm(p => ({
              ...p,
              type: applied.type,
              category: applied.category,
              is_shared: applied.is_shared,
              note: applied.note,
              amount: applied.amount,
              account_id: applied.account_id,
              date: today(),
            }))
            setShowAddModal(true)
            if (applied.shouldFocusAmount) {
              setTimeout(() => amountInputRef.current?.focus(), 60)
            }
          }}
          onManage={() => setShowPresetsManager(true)}
          emptyLabel={
            quickPresets.length === 0
              ? '建立常用記帳選項（如早餐、加油、超市採買），日後一鍵帶入快速記帳'
              : `目前「${viewScope === 'household' ? '家庭公帳' : '個人私帳'}」視角下無對應常用選項`
          }
        />
      </div>

      {/* 核心資產/可動用資訊欄位 */}
      <div className="grid grid-3" style={{ marginBottom: 24 }}>
        {/* 淨可用餘額 */}
        <div className="stat-card" style={{ background: 'linear-gradient(135deg, rgba(255,138,138,0.15) 0%, rgba(255,212,160,0.15) 100%)' }}>
          <div className="flex items-center justify-between" style={{ marginBottom: 8 }}>
            <span className="stat-label">
              <span>淨可用餘額</span>
              <FormulaTooltip
                label="檢視淨可用餘額計算公式"
                formula="現金錢包總額 ＋ 銀行存款總額 － 信用卡總待繳（已出帳 ＋ 未出帳）"
                calculation={`${formatCurrency(balance?.cashTotal ?? 0)} + ${formatCurrency(balance?.bankTotal ?? 0)} - (${formatCurrency(balance?.ccBilled ?? 0)} + ${formatCurrency(balance?.ccUnbilled ?? 0)}) = ${formatCurrency(balance?.available ?? 0)}`}
              />
            </span>
            <div style={{ background: 'var(--color-primary)', color: 'white', padding: 6, borderRadius: '50%' }}>
              <Wallet size={18} />
            </div>
          </div>
          <div className="stat-value" style={{ color: (balance?.available ?? 0) >= 0 ? 'var(--text-primary)' : 'var(--color-danger)' }}>
            {formatCurrency(balance?.available ?? 0)}
          </div>
          <div className="stat-sub">
            現金 {formatCurrency(balance?.cashTotal ?? 0)} + 銀行存款帳戶 {formatCurrency(balance?.bankTotal ?? 0)} - 卡債 {formatCurrency((balance?.ccBilled ?? 0) + (balance?.ccUnbilled ?? 0))}
          </div>
        </div>

        {/* 真實可支配現金 */}
        <div className="stat-card" style={{ background: 'linear-gradient(135deg, rgba(85,197,149,0.15) 0%, rgba(168,216,234,0.15) 100%)' }}>
          <div className="flex items-center justify-between" style={{ marginBottom: 8 }}>
            <span className="stat-label">
              <span>真實可支配現金</span>
              <FormulaTooltip
                label="檢視真實可支配現金計算公式"
                formula="（淨可用餘額 － 預留金帳戶專款）－ 本月預留 － 不足平攤 － 每月儲蓄目標預留 － 當月剩餘未用預算預留"
                calculation={`${formatCurrency(balance?.available ?? 0)}${(balance?.reserveBankTotal ?? 0) > 0 ? ` - 預留金專款 ${formatCurrency(balance?.reserveBankTotal ?? 0)}` : ''} - 本月預留 ${formatCurrency(balance?.baseRemainingMonthlyFixed ?? Math.max(0, (balance?.monthlyFixed ?? 0) - (balance?.settledMonthlyFixed ?? 0)))}${(balance?.settledMonthlyFixed ?? 0) > 0 ? ` (已扣已繳 ${formatCurrency(balance?.settledMonthlyFixed ?? 0)})` : ''} - 不足平攤 ${formatCurrency(balance?.catchupMonthlyAdd ?? 0)} - 儲蓄 ${formatCurrency(balance?.monthlyGoals ?? 0)}${(balance?.remainingBudget ?? 0) > 0 ? ` - 剩餘預算 ${formatCurrency(balance?.remainingBudget ?? 0)}` : ''} = ${formatCurrency(balance?.disposable ?? 0)}`}
              />
            </span>
            <div style={{ background: 'var(--color-success)', color: 'white', padding: 6, borderRadius: '50%' }}>
              <Sparkles size={18} />
            </div>
          </div>
          <div className="stat-value" style={{ color: (balance?.disposable ?? 0) >= 0 ? 'var(--color-success)' : 'var(--color-danger)' }}>
            {formatCurrency(balance?.disposable ?? 0)}
          </div>
          <div className="stat-sub">
            {(balance?.reserveBankTotal ?? 0) > 0 ? `預留金專款 ${formatCurrency(balance?.reserveBankTotal ?? 0)} · ` : ''}
            本月預留 {formatCurrency(balance?.baseRemainingMonthlyFixed ?? Math.max(0, (balance?.monthlyFixed ?? 0) - (balance?.settledMonthlyFixed ?? 0)))}
            {' '}· 不足平攤 {formatCurrency(balance?.catchupMonthlyAdd ?? 0)}
            {' '}· 儲蓄 {formatCurrency(balance?.monthlyGoals ?? 0)}
            {(balance?.remainingBudget ?? 0) > 0 ? ` · 剩餘預算 ${formatCurrency(balance?.remainingBudget ?? 0)}` : ''}
          </div>
        </div>

        {/* 當月收支結算 */}
        <div className="stat-card">
          <div className="flex items-center justify-between" style={{ marginBottom: 8 }}>
            <span className="stat-label">
              <span>{viewScope === 'household' ? '當月公帳淨結算' : viewScope === 'personal' ? '當月個人私帳淨收支' : '當月淨收支'}</span>
              <FormulaTooltip
                label="檢視當月淨收支計算公式"
                formula="當月所有正項收入總和（+）－ 當月所有負項支出總和（-）"
                calculation={`${formatCurrency(monthIncome)} - ${formatCurrency(monthExpense)} = ${formatCurrency(monthIncome - monthExpense)}`}
              />
            </span>
            <div style={{ background: 'var(--color-secondary)', color: '#7a4e00', padding: 6, borderRadius: '50%' }}>
              {monthIncome - monthExpense >= 0 ? <TrendingUp size={18} /> : <TrendingDown size={18} />}
            </div>
          </div>
          <div className="stat-value" style={{ color: monthIncome - monthExpense >= 0 ? 'var(--color-success)' : 'var(--color-danger)' }}>
            {formatCurrency(monthIncome - monthExpense)}
          </div>
          <div className="stat-sub flex gap-sm" style={{ marginTop: 6 }}>
            <span style={{ color: 'var(--color-success)' }}>
              收入 {formatCurrency(monthIncome)}
            </span>
            <span style={{ color: 'var(--color-danger)' }}>
              支出 {formatCurrency(monthExpense)}
            </span>
          </div>
        </div>
      </div>

      {/* 警示區塊：當月預算超支時 */}
      {overBudgets.length > 0 && (
        <div className="card" style={{ marginBottom: 24, borderLeft: '4px solid var(--color-danger)', background: 'rgba(255,107,107,0.06)' }}>
          <div className="flex items-center gap-sm">
            <AlertTriangle size={20} color="var(--color-danger)" />
            <h3 style={{ fontSize: '1rem', fontWeight: 600, color: 'var(--color-danger)' }}>
              注意！有 {overBudgets.length} 個分類支出已超出預算！
            </h3>
          </div>
          <div className="flex gap-sm" style={{ marginTop: 8, flexWrap: 'wrap' }}>
            {overBudgets.map(b => (
              <span key={b.category} className="badge badge-expense alert-badge-wrap">
                {b.category}：已用 {formatCurrency(b.spent)} / 預算 {formatCurrency(b.amount)}（超支 {formatCurrency(b.spent - b.amount)}）
              </span>
            ))}
          </div>
        </div>
      )}

      {/* 主要區塊：左 2/3 (帳戶 + 最近交易) + 右 1/3 (儲蓄目標 + 週期支出總覽) */}
      <div className="grid-dashboard-main">
        <div className="flex-col gap-lg" style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
          {/* 帳戶一覽 */}
          <div className="card">
            <div className="flex items-center justify-between gap-sm" style={{ marginBottom: 16 }}>
              <h2 className="text-xl flex items-center gap-xs" style={{ minWidth: 0 }}>
                <CreditCard size={20} color="var(--color-primary)" style={{ flexShrink: 0 }} />
                <span>帳戶一覽</span>
              </h2>
              <Link to="/accounts" className="btn btn-ghost btn-sm" style={{ flexShrink: 0 }}>
                管理帳戶 <ChevronRight size={16} />
              </Link>
            </div>

            {displayAccounts.length === 0 ? (
              <div className="empty-state" style={{ padding: '24px 0' }}>
                <div className="emoji"><CreditCard size={40} /></div>
                <h3>{viewScope === 'household' ? '目前無家庭公用帳戶' : viewScope === 'personal' ? '目前無個人私帳' : '尚未建立帳戶'}</h3>
                <p style={{ fontSize: '0.875rem', marginBottom: 12 }}>
                  {viewScope === 'household' ? '至帳戶管理將帳戶屬性設為家庭公用（共同基金或家庭卡）即可在此呈現' : '至帳戶管理新增你的銀行、現金或信用卡'}
                </p>
                <Link to="/accounts" className="btn btn-primary btn-sm">前往帳戶管理</Link>
              </div>
            ) : (
              <div className="grid grid-2">
                {displayAccounts
                  .filter(acc => {
                    if (acc.type === 'bank' && acc.parent_account_id && displayAccounts.some(b => b.id === acc.parent_account_id)) {
                      return false
                    }
                    return true
                  })
                  .map(acc => {
                  const isCc = acc.type === 'credit_card';
                  const isCash = acc.type === 'cash';
                  const isBank = acc.type === 'bank';
                  const subBankAccounts = isBank ? displayAccounts.filter(b => b.type === 'bank' && b.parent_account_id === acc.id) : [];
                  const subReserveTotal = subBankAccounts.reduce((s, b) => s + (b.balance || 0), 0);
                  const isReserveSelf = isBank && Number(acc.is_reserve) === 1;
                  const totalDue = isCc ? (acc.balance || 0) + (acc.unbilled || 0) : (acc.balance + subReserveTotal);
                  const boundCards = isBank
                    ? accounts.filter(c => c.type === 'credit_card' && c.payment_account_id === acc.id)
                    : [];
                  const boundBilled = boundCards.reduce((sum, c) => sum + (c.balance || 0), 0);
                  const boundTotal = boundCards.reduce((sum, c) => sum + (c.balance || 0) + (c.unbilled || 0), 0);
                  const afterBilled = acc.balance - boundBilled;

                  return (
                    <div
                      key={acc.id}
                      style={{
                        padding: 14,
                        borderRadius: 'var(--radius-md)',
                        background: 'var(--bg-surface-2)',
                        border: '1px solid var(--border-color)',
                        borderLeft: `5px solid ${acc.color || (isCash ? '#10B981' : isCc ? 'var(--color-danger)' : 'var(--color-primary)')}`,
                      }}
                    >
                      <div className="acc-card-header" style={{ marginBottom: 6 }}>
                        <div className="acc-card-title">
                          {isCash ? (
                            <Wallet size={16} color="#10B981" style={{ flexShrink: 0 }} />
                          ) : isCc ? (
                            <CreditCard size={16} color="var(--color-danger)" style={{ flexShrink: 0 }} />
                          ) : (
                            <Building size={16} color="var(--color-primary)" style={{ flexShrink: 0 }} />
                          )}
                          <span className="acc-card-name" style={{ fontWeight: 600, fontSize: '0.95rem' }}>{acc.name}</span>
                        </div>
                        <div className="acc-card-badges">
                          {acc.is_joint === 1 ? (
                            <span className="badge badge-primary" style={{ fontSize: '0.7rem', padding: '1px 6px', gap: 3 }}>
                              <Home size={11} style={{ flexShrink: 0 }} />
                              <span>公帳</span>
                            </span>
                          ) : (
                            <span className="badge badge-secondary" style={{ fontSize: '0.7rem', padding: '1px 6px', gap: 3 }}>
                              <Lock size={11} style={{ flexShrink: 0 }} />
                              <span>私帳</span>
                            </span>
                          )}
                          {isReserveSelf && (
                            <span className="badge" style={{ fontSize: '0.68rem', padding: '1px 5px', background: 'rgba(139, 92, 246, 0.14)', color: '#7C3AED', border: '1px solid rgba(139, 92, 246, 0.3)' }}>
                              預留金帳戶
                            </span>
                          )}
                          <span className="badge" style={{ fontSize: '0.68rem', padding: '1px 5px', background: 'var(--bg-surface)', color: 'var(--text-secondary)', border: '1px solid var(--border-color)' }}>
                            {isCash ? '現金' : isCc ? '信用卡' : '銀行存款帳戶'}
                          </span>
                        </div>
                      </div>

                      <div style={{
                        fontSize: '1.25rem',
                        fontWeight: 700,
                        marginTop: 4,
                        fontFamily: 'var(--font-display)',
                        color: isCc && totalDue > 0 ? 'var(--color-danger)' : isCash ? '#10B981' : isReserveSelf ? '#7C3AED' : 'var(--text-primary)'
                      }}>
                        {formatCurrency(totalDue)}
                      </div>

                      {isBank && (subBankAccounts.length > 0 || isReserveSelf) && (
                        <div
                          style={{
                            marginTop: 5,
                            padding: '4px 8px',
                            borderRadius: 6,
                            background: 'rgba(139, 92, 246, 0.08)',
                            border: '1px solid rgba(139, 92, 246, 0.22)',
                            fontSize: '0.74rem',
                            display: 'flex',
                            justifyContent: 'space-between',
                            flexWrap: 'wrap',
                            gap: 6,
                          }}
                        >
                          <span style={{ color: 'var(--text-secondary)' }}>
                            主帳戶 <strong style={{ color: 'var(--text-primary)' }}>{formatCurrency(isReserveSelf ? 0 : acc.balance)}</strong>
                          </span>
                          <span style={{ color: '#7C3AED', fontWeight: 600 }}>
                            預留金 <strong>{formatCurrency(isReserveSelf ? acc.balance : subReserveTotal)}</strong>
                          </span>
                        </div>
                      )}

                      {/* 銀行帳戶綁定信用卡待扣款提醒 */}
                      {isBank && boundCards.length > 0 && (
                        <div
                          style={{
                            marginTop: 6,
                            padding: '5px 8px',
                            borderRadius: 6,
                            background: 'var(--bg-surface)',
                            border: '1px dashed var(--border-color)',
                            fontSize: '0.74rem',
                            color: 'var(--text-secondary)',
                          }}
                        >
                          <div className="flex items-center justify-between" style={{ flexWrap: 'wrap', gap: 4 }}>
                            <span>
                              待扣卡費 ({boundCards.length} 張)：已出帳{' '}
                              <strong style={{ color: boundBilled > 0 ? 'var(--color-danger)' : 'var(--text-primary)' }}>
                                {formatCurrency(boundBilled)}
                              </strong>
                            </span>
                            <span>總待繳 {formatCurrency(boundTotal)}</span>
                          </div>
                          <div className="flex items-center justify-between" style={{ marginTop: 2, flexWrap: 'wrap', gap: 4 }}>
                            <span>扣已出帳後餘額：</span>
                            <strong style={{ color: afterBilled < 0 ? 'var(--color-danger)' : 'var(--color-success)' }}>
                              {formatCurrency(afterBilled)}
                            </strong>
                          </div>
                        </div>
                      )}

                      {/* 信用卡公私拆解與未出帳/繳款狀態 */}
                      {isCc && (
                        <div style={{ marginTop: 6, fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
                          {totalDue > 0 ? (
                            <div className="acc-card-debt-row" style={{ background: 'var(--bg-surface)', border: '1px solid var(--border-color)', padding: '3px 6px', borderRadius: 4, marginBottom: 2 }}>
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                                <Home size={11} style={{ flexShrink: 0 }} />
                                <span>代墊：<strong>{formatCurrency(acc.shared_debt || 0)}</strong></span>
                              </span>
                              <span className="acc-card-debt-sep">·</span>
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                                <User size={11} style={{ flexShrink: 0 }} />
                                <span>個人私帳：<strong>{formatCurrency(acc.personal_debt || 0)}</strong></span>
                              </span>
                            </div>
                          ) : (
                            <span style={{ color: 'var(--color-success)', fontWeight: 600 }}>卡費已全數結清</span>
                          )}
                          <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: 2 }}>
                            未出帳 {formatCurrency(acc.unbilled || 0)}
                            {acc.payment_due_day ? ` · 每月 ${acc.payment_due_day} 日繳款` : ''}
                          </div>
                          {(() => {
                            const isOtherCard = acc.is_joint === 0 && Boolean(user && acc.user_id !== user.id)
                            const isMaskedCard = Boolean(acc.is_masked || isOtherCard)
                            const localPayBank = acc.payment_account_id
                              ? accounts.find(b => b.type === 'bank' && b.id === acc.payment_account_id)
                              : undefined
                            const payBankName = acc.payment_account_name || localPayBank?.name || null
                            const payBankBalance =
                              acc.payment_account_balance !== undefined && acc.payment_account_balance !== null
                                ? Number(acc.payment_account_balance)
                                : localPayBank
                                  ? Number(localPayBank.balance)
                                  : null
                            const localBoundCards = acc.payment_account_id
                              ? accounts.filter(c => c.type === 'credit_card' && c.payment_account_id === acc.payment_account_id)
                              : []
                            const boundBilledTotal =
                              acc.payment_account_bound_billed_total !== undefined && acc.payment_account_bound_billed_total !== null
                                ? Number(acc.payment_account_bound_billed_total)
                                : localBoundCards.reduce((sum, c) => sum + (c.balance || 0), 0) || (acc.balance || 0)
                            const isInsufficient =
                              payBankBalance !== null && boundBilledTotal > 0 && payBankBalance < boundBilledTotal

                            if (acc.payment_account_id && payBankName) {
                              return (
                                <div
                                  style={{
                                    marginTop: 5,
                                    padding: '4px 7px',
                                    borderRadius: 5,
                                    background: isInsufficient ? 'rgba(239, 68, 68, 0.08)' : 'var(--bg-surface)',
                                    border: `1px solid ${isInsufficient ? 'rgba(239, 68, 68, 0.38)' : 'var(--border-color)'}`,
                                    fontSize: '0.72rem',
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'space-between',
                                    flexWrap: 'wrap',
                                    gap: 4,
                                  }}
                                >
                                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--color-blue-text)', fontWeight: 600 }}>
                                    <Landmark size={11} style={{ flexShrink: 0 }} />
                                    <span>
                                      扣款：{payBankName}
                                      {payBankBalance !== null ? ` · 餘額 ${formatCurrency(payBankBalance)}` : ''}
                                    </span>
                                  </span>
                                  {payBankBalance !== null && boundBilledTotal > 0 && (
                                    isInsufficient ? (
                                      <span className="badge badge-danger" style={{ fontSize: '0.64rem', padding: '1px 5px', gap: 2 }}>
                                        <AlertCircle size={10} />
                                        <span>存款不足</span>
                                      </span>
                                    ) : (
                                      <span className="badge badge-success" style={{ fontSize: '0.64rem', padding: '1px 5px', gap: 2 }}>
                                        <CheckCircle2 size={10} />
                                        <span>餘額充足</span>
                                      </span>
                                    )
                                  )}
                                </div>
                              )
                            }

                            if (!isMaskedCard) {
                              return (
                                <div
                                  style={{
                                    marginTop: 4,
                                    fontSize: '0.7rem',
                                    color: 'var(--text-muted)',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: 4,
                                  }}
                                >
                                  <Landmark size={11} style={{ flexShrink: 0 }} />
                                  <span>預設扣款帳戶：未設定</span>
                                </div>
                              )
                            }

                            return null
                          })()}
                        </div>
                      )}

                      {/* 擁有者註記 */}
                      {!isCc && acc.owner_name && (
                        <div className="text-xs text-muted" style={{ marginTop: 4, fontSize: '0.72rem' }}>
                          擁有者：{acc.owner_name}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* 最近明細 */}
          <div className="card">
            <div className="flex items-center justify-between gap-sm" style={{ marginBottom: 16 }}>
              <h2 className="text-xl flex items-center gap-xs" style={{ minWidth: 0 }}>
                <Calendar size={20} color="var(--color-primary)" style={{ flexShrink: 0 }} />
                <span>最近收支明細 ({viewScope === 'household' ? '公帳' : viewScope === 'personal' ? '個人私帳' : '全部'})</span>
              </h2>
              <Link to="/transactions" className="btn btn-ghost btn-sm" style={{ flexShrink: 0 }}>
                查看全部 <ChevronRight size={16} />
              </Link>
            </div>

            {transactions.length === 0 ? (
              <div className="empty-state" style={{ padding: '24px 0' }}>
                <p style={{ color: 'var(--text-muted)' }}>此視角目前尚無收支記錄</p>
                <button className="btn btn-primary btn-sm" style={{ marginTop: 8 }} onClick={() => setShowAddModal(true)}>
                  記一筆帳
                </button>
              </div>
            ) : (
              <div className="tx-list">
                {[...transactions].sort(compareTransactionsNewestFirst).slice(0, 6).map(tx => (
                  <TransactionRow key={tx.id} tx={tx} showDate={true} />
                ))}
              </div>
            )}
          </div>
        </div>

        {/* 右側資訊欄 */}
        <div className="flex-col gap-lg" style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
          {/* 儲蓄目標進度 */}
          <div className="card">
            <div className="flex items-center justify-between gap-sm" style={{ marginBottom: 16 }}>
              <h2 className="text-xl flex items-center gap-xs" style={{ minWidth: 0 }}>
                <PiggyBank size={20} color="var(--color-primary)" style={{ flexShrink: 0 }} />
                <span>儲蓄進度</span>
              </h2>
              <Link to="/goals" className="btn btn-ghost btn-sm" style={{ flexShrink: 0 }}>
                管理 <ChevronRight size={16} />
              </Link>
            </div>

            {goalsList.length === 0 ? (
              <div className="text-sm text-muted" style={{ textAlign: 'center', padding: '16px 0' }}>
                目前未設定儲蓄目標，點擊設定一個旅行或儲蓄目標吧！
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                {goalsList.slice(0, 3).map(goal => (
                  <div key={goal.id}>
                    <div className="flex items-center justify-between text-sm" style={{ marginBottom: 4 }}>
                      <span className="flex items-center gap-xs" style={{ fontWeight: 600 }}>
                        <GoalIcon name={goal.emoji} size={16} style={{ color: 'var(--color-primary)', flexShrink: 0 }} />
                        <span>{goal.name}</span>
                      </span>
                      <span className="text-muted">
                        {formatCurrency(goal.saved_amount)} / {formatCurrency(goal.target_amount)}
                      </span>
                    </div>
                    <ProgressBar value={goal.saved_amount} max={goal.target_amount} height={6} />
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 本月預算把關摘要 (ADR-0046) */}
          <div className="card">
            <div className="flex items-center justify-between gap-sm" style={{ marginBottom: 14 }}>
              <h2 className="text-xl flex items-center gap-xs" style={{ minWidth: 0 }}>
                <Sliders size={20} color="var(--color-primary)" style={{ flexShrink: 0 }} />
                <span>本月預算把關 ({viewScope === 'household' ? '公帳' : viewScope === 'personal' ? '私帳' : '全部'})</span>
              </h2>
              <Link to="/budgets" className="btn btn-ghost btn-sm" style={{ flexShrink: 0 }}>
                管理 <ChevronRight size={16} />
              </Link>
            </div>

            {(() => {
              const effTotal = budgetSummary?.effective_total_budget ?? (balance?.monthlyBudget ?? 0)
              const spentTotal = budgetSummary?.total_spent ?? (balance?.monthSpent ?? 0)
              const remTotal = Math.max(0, effTotal - spentTotal)
              const isOverTotal = effTotal > 0 && spentTotal > effTotal
              const isWarnTotal = effTotal > 0 && !isOverTotal && spentTotal / effTotal >= 0.8

              if (effTotal <= 0 && budgets.length === 0) {
                return (
                  <div className="text-sm text-muted" style={{ textAlign: 'center', padding: '14px 0' }}>
                    <p style={{ marginBottom: 10 }}>尚未設定{viewScope === 'household' ? '家庭公帳' : viewScope === 'personal' ? '個人私帳' : ''}常駐每月預算</p>
                    <Link to="/budgets" className="btn btn-secondary btn-sm">前往設定每月預算</Link>
                  </div>
                )
              }

              return (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                  <div
                    style={{
                      padding: 12,
                      borderRadius: 'var(--radius-sm)',
                      background: isOverTotal
                        ? 'rgba(255, 107, 107, 0.08)'
                        : 'var(--bg-surface-2)',
                      border: `1px solid ${isOverTotal ? 'var(--color-danger)' : 'var(--border-color)'}`,
                    }}
                  >
                    <div className="flex items-center justify-between text-sm" style={{ marginBottom: 4 }}>
                      <span style={{ fontWeight: 700 }}>每月有效總預算</span>
                      <span style={{ fontWeight: 700, color: isOverTotal ? 'var(--color-danger)' : 'var(--text-primary)' }}>
                        {formatCurrency(spentTotal)} / {formatCurrency(effTotal)}
                      </span>
                    </div>
                    <ProgressBar
                      value={spentTotal}
                      max={effTotal || 1}
                      variant={isOverTotal ? 'over' : isWarnTotal ? 'default' : 'safe'}
                      height={7}
                    />
                    <div className="text-xs" style={{ marginTop: 6, color: isOverTotal ? 'var(--color-danger)' : 'var(--text-secondary)', fontWeight: 600 }}>
                      {isOverTotal
                        ? `本月已超支 ${formatCurrency(spentTotal - effTotal)}`
                        : `本月剩餘可花費 ${formatCurrency(remTotal)}（已預留於真實可支配現金）`}
                    </div>
                  </div>

                  {budgets.slice(0, 4).map((b: any) => {
                    const isOver = b.spent > b.amount
                    const isWarn = !isOver && b.amount > 0 && b.spent / b.amount >= 0.8
                    return (
                      <div key={b.category}>
                        <div className="flex items-center justify-between text-sm" style={{ marginBottom: 4 }}>
                          <span className="flex items-center gap-xs" style={{ fontWeight: 600 }}>
                            <CategoryIcon category={b.category} size={15} />
                            <span>{b.category}</span>
                          </span>
                          <span className="text-xs" style={{ color: isOver ? 'var(--color-danger)' : 'var(--text-muted)', fontWeight: isOver ? 700 : 500 }}>
                            {formatCurrency(b.spent)} / {formatCurrency(b.amount)}
                          </span>
                        </div>
                        <ProgressBar
                          value={b.spent}
                          max={b.amount || 1}
                          variant={isOver ? 'over' : isWarn ? 'default' : 'safe'}
                          height={5}
                        />
                      </div>
                    )
                  })}
                </div>
              )
            })()}
          </div>

          {/* 智慧理財提示 */}
          <div className="card" style={{ background: 'var(--bg-surface-2)' }}>
            <h3 className="text-lg flex items-center gap-xs" style={{ marginBottom: 12 }}>
              <Sparkles size={18} color="var(--color-warning)" />
              家庭財務錦囊
            </h3>
            <ul style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', paddingLeft: 18, lineHeight: 1.8 }}>
              <li>
                週期支出：本月預留 <strong>{formatCurrency(balance?.baseRemainingMonthlyFixed ?? Math.max(0, (balance?.monthlyFixed ?? 0) - (balance?.settledMonthlyFixed ?? 0)))}</strong>
                （原每月平均 {formatCurrency(balance?.monthlyFixed ?? 0)}，已扣本月已繳 <strong>{formatCurrency(balance?.settledMonthlyFixed ?? 0)}</strong>），不足平攤 <strong>{formatCurrency(balance?.catchupMonthlyAdd ?? 0)}</strong>。
              </li>
              {(balance?.accumulatedSinkingFund ?? 0) > 0 && (
                <li>
                  一年內長週期帳單（年繳／半年／季／雙月）截至本月底應留存準備金 <strong>{formatCurrency(balance?.accumulatedSinkingFund ?? 0)}</strong>
                  （目前預留金帳戶已存 <strong>{formatCurrency(balance?.reserveBankTotal ?? 0)}</strong>
                  {(balance?.reserveShortfall ?? 0) > 0 ? `，前期缺口 ${formatCurrency(balance?.reserveShortfall ?? 0)} 已平攤至下次繳款前月份` : ''}）。
                </li>
              )}
              {(balance?.monthlyBudget ?? 0) > 0 && (
                <li>
                  本月有效總預算 <strong>{formatCurrency(balance?.monthlyBudget ?? 0)}</strong>，未花完之剩餘額度 <strong>{formatCurrency(balance?.remainingBudget ?? 0)}</strong> 已預留把關。
                </li>
              )}
              <li>
                每月計劃儲蓄金額 <strong>{formatCurrency(balance?.monthlyGoals ?? 0)}</strong>，建議按款項留存。
              </li>
              <li>
                公帳由全體家庭成員共同分攤檢視，個人私帳僅個人專屬可見，彼此保有獨立財務隱私。
              </li>
            </ul>
          </div>
        </div>
      </div>

      {/* 快速記帳彈窗 */}
      {showAddModal && (
        <Modal title="快速記帳" onClose={() => { setShowAddModal(false); setSelectedRecurringId(''); setActivePresetId(null); setSaveAsPreset(false); setIsCategoryManuallyChanged(false); setRecommendationHint(null); }}>
          {submitError && (
            <div style={{ background: 'rgba(255,107,107,0.1)', border: '1px solid var(--color-danger)', borderRadius: 8, padding: '8px 12px', marginBottom: 14, color: 'var(--color-danger)', fontSize: '0.85rem' }}>
              {submitError}
            </div>
          )}
          <form onSubmit={handleQuickAdd} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            {/* 常用記帳選項快捷套用 (ADR-0049) */}
            <QuickPresetChips
              presets={quickPresets}
              activePresetId={activePresetId}
              onSelect={(preset) => {
                const modalAccounts = allAccounts.length > 0 ? allAccounts : accounts
                const applied = applyQuickEntryPreset({ preset, availableAccounts: modalAccounts })
                setSelectedRecurringId('')
                setActivePresetId(preset.id)
                setSubmitError('')
                setIsCategoryManuallyChanged(true)
                setRecommendationHint(null)
                setForm(p => ({
                  ...p,
                  type: applied.type,
                  category: applied.category,
                  is_shared: applied.is_shared,
                  note: applied.note,
                  amount: applied.amount,
                  account_id: applied.account_id,
                }))
                if (applied.shouldFocusAmount) {
                  setTimeout(() => amountInputRef.current?.focus(), 0)
                }
              }}
              onManage={() => setShowPresetsManager(true)}
            />
            {/* 帳本歸屬選擇器 (公帳 / 個人私帳) */}
            <div className="input-group">
              <label className="input-label" style={{ marginBottom: 6, fontWeight: 600 }}>帳本歸屬</label>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <button
                  type="button"
                  className={`btn ${form.is_shared === 1 ? 'btn-primary' : 'btn-secondary'}`}
                  style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, padding: '9px 12px' }}
                  onClick={() => {
                    setSubmitError('');
                    setForm(p => ({ ...p, is_shared: 1 }));
                  }}
                >
                  <Home size={15} />
                  <span>公帳</span>
                </button>
                <button
                  type="button"
                  className={`btn ${form.is_shared === 0 ? 'btn-primary' : 'btn-secondary'}`}
                  style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, padding: '9px 12px' }}
                  onClick={() => {
                    const { nextForm, clearedJointAccount } = applySharedFlagChange(form, 0, accounts);
                    setForm(nextForm);
                    setSubmitError(clearedJointAccount ? JOINT_ACCOUNT_PERSONAL_GUARD_MSG : '');
                  }}
                >
                  <Lock size={15} />
                  <span>私帳</span>
                </button>
              </div>
            </div>

            {/* 類型切換 (收入/支出) */}
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                className={`btn btn-full ${form.type === 'expense' ? 'btn-danger' : 'btn-secondary'}`}
                onClick={() => setForm(p => resetPresetSelectionOnTypeChange(p, 'expense', setSelectedRecurringId))}
              >
                支出
              </button>
              <button
                type="button"
                className={`btn btn-full ${form.type === 'income' ? 'btn-primary' : 'btn-secondary'}`}
                style={form.type === 'income' ? { background: 'var(--color-success)' } : {}}
                onClick={() => setForm(p => resetPresetSelectionOnTypeChange(p, 'income', setSelectedRecurringId))}
              >
                收入
              </button>
            </div>

            {/* 帶入週期項目預設值 */}
            <RecurringPresetSelect
              id="quick-recurring-preset"
              items={recurringItems}
              type={form.type}
              selectedId={selectedRecurringId}
              currentCategory={form.category}
              isCategoryManuallyChanged={isCategoryManuallyChanged}
              historyMemo={historyMemo}
              onApply={(nextId, applied) => {
                setSelectedRecurringId(nextId)
                if (!applied) return
                setForm(p => mergeRecurringPresetIntoForm(p, applied))
                setRecommendationHint(applied.recommendationHint)
              }}
            />

            {/* 金額 */}
            <div className="input-group">
              <label className="input-label">金額 (NT$)</label>
              <input
                ref={amountInputRef}
                id="quick-amount"
                className="input"
                type="number"
                step="1"
                min="1"
                placeholder="例如 150"
                required
                autoFocus
                value={form.amount}
                onChange={e => setForm(p => ({ ...p, amount: e.target.value }))}
              />
            </div>

            {/* 分類 */}
            <div className="input-group">
              <div className="flex items-center justify-between" style={{ marginBottom: 4 }}>
                <label className="input-label" style={{ margin: 0 }}>分類</label>
                {recommendationHint && (
                  <span style={{ fontSize: '0.75rem', color: 'var(--color-primary-dark)', background: 'rgba(255, 107, 107, 0.12)', padding: '2px 8px', borderRadius: 6, fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <Sparkles size={12} />
                    <span>{recommendationHint}</span>
                  </span>
                )}
              </div>
              <select
                id="quick-category"
                className="input"
                value={form.category}
                onChange={e => {
                  setIsCategoryManuallyChanged(true);
                  setRecommendationHint(null);
                  setForm(p => ({ ...p, category: e.target.value }));
                }}
              >
                {CATEGORIES[form.type].map(cat => (
                  <option key={cat} value={cat}>
                    {cat}
                  </option>
                ))}
              </select>
            </div>

            {/* 帳戶選擇 */}
            <div className="input-group">
              <label className="input-label">扣款 / 存入帳戶</label>
              <select
                id="quick-account"
                className="input"
                value={form.account_id}
                onChange={e => setForm(p => ({ ...p, account_id: e.target.value }))}
                required
              >
                <option value="" disabled>-- 請選擇扣款 / 存入帳戶 --</option>
                {filterAccountsForSharedFlag(allAccounts.length > 0 ? allAccounts : accounts, form.is_shared).map(acc => (
                  <option key={acc.id} value={acc.id}>
                    {acc.type === 'cash' ? '現金' : acc.type === 'bank' ? '銀行存款帳戶' : '信用卡'} - {acc.name} ({acc.is_joint === 1 ? '公帳' : '私帳'})
                  </option>
                ))}
              </select>
            </div>

            {/* 收支日期 */}
            <div className="input-group">
              <label className="input-label">收支日期</label>
              <input
                id="quick-date"
                className="input"
                type="date"
                required
                value={form.date}
                onChange={e => setForm(p => ({ ...p, date: e.target.value }))}
              />
            </div>

            {/* 備註 */}
            <div className="input-group">
              <label className="input-label">備註 (選填)</label>
              <input
                id="quick-note"
                className="input"
                type="text"
                placeholder="例如 午餐便當、中油加油、Netflix"
                value={form.note}
                onChange={e => {
                  const newNote = e.target.value;
                  setForm(p => {
                    const next = { ...p, note: newNote };
                    if (!isCategoryManuallyChanged) {
                      const rec = recommendCategory(newNote, p.type, historyMemo);
                      if (rec) {
                        next.category = rec.category;
                        setRecommendationHint(rec.source === 'history' ? `依歷史習慣推薦【${rec.category}】` : `智慧推薦為【${rec.category}】`);
                      } else {
                        setRecommendationHint(null);
                      }
                    }
                    return next;
                  });
                }}
              />
            </div>

            <label
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                fontSize: '0.85rem',
                color: 'var(--text-secondary)',
                cursor: 'pointer',
                userSelect: 'none',
              }}
            >
              <input
                type="checkbox"
                checked={saveAsPreset}
                onChange={e => setSaveAsPreset(e.target.checked)}
                style={{ width: 16, height: 16, cursor: 'pointer' }}
              />
              <span>同時存為常用記帳選項</span>
            </label>

            <button
              id="quick-submit"
              type="submit"
              className="btn btn-primary btn-full btn-lg"
              disabled={submitting}
              style={{ marginTop: 4 }}
            >
              {submitting ? '記錄中...' : '確認記錄'}
            </button>
          </form>
        </Modal>
      )}

      {/* 管理常用記帳選項彈窗 */}
      {showPresetsManager && (
        <QuickPresetsManagerModal
          presets={quickPresets}
          accounts={allAccounts.length > 0 ? allAccounts : accounts}
          onClose={() => setShowPresetsManager(false)}
          onChanged={setQuickPresets}
        />
      )}
    </div>
  )
}
