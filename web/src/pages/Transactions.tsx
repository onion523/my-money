import { Skeleton, TransactionsSkeleton } from '../components/Skeleton'
import { useState, useEffect, useMemo, useRef, useCallback } from 'react'
import { useSearchParams } from 'react-router-dom'
import { txApi, accountsApi, exportApi, householdApi, recurringApi, quickPresetsApi, Transaction, Account, TransactionRangeSummary, RecurringItem, QuickEntryPreset } from '../api/client'
import { useStore } from '../store/useStore'
import { formatCurrency, formatDate, today, thisMonth, CATEGORIES, buildHistoryMemo, recommendCategory, compareTransactionsNewestFirst } from '../components/utils'
import Modal from '../components/Modal'
import ScopeTabBar from '../components/ScopeTabBar'
import TransactionRow from '../components/TransactionRow'
import FormulaTooltip from '../components/FormulaTooltip'
import RecurringPresetSelect from '../components/RecurringPresetSelect'
import QuickPresetChips from '../components/QuickPresetChips'
import QuickPresetsManagerModal from '../components/QuickPresetsManagerModal'
import { mergeRecurringPresetIntoForm, resetPresetSelectionOnTypeChange } from '../components/recurringPreset'
import { applyQuickEntryPreset, buildQuickPresetPayloadFromForm } from '../components/quickEntryPreset'
import { applySharedFlagChange, filterAccountsForSharedFlag, JOINT_ACCOUNT_PERSONAL_GUARD_MSG } from '../api/jointAccountGuard'
import { buildDuplicateTransactionForm, canDuplicateTransaction } from '../components/transactionDuplicate'
import { parseTransactionsFilterParams } from '../components/statementCycle'
import {
  Plus,
  Filter,
  Download,
  Trash2,
  Copy,
  Calendar,
  Search,
  ArrowUpDown,
  Tag,
  Lock,
  CreditCard,
  FileText,
  Home,
  CalendarClock,
  Sparkles,
  ChevronDown,
  ChevronUp,
} from 'lucide-react'

const PAGE_SIZE = 50

export default function Transactions() {
  const { user } = useStore()
  const [searchParams] = useSearchParams()
  const initialUrlFilters = useMemo(() => parseTransactionsFilterParams(searchParams), [])
  const [transactions, setTransactions] = useState<Transaction[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [summary, setSummary] = useState<TransactionRangeSummary | null>(null)
  const [accounts, setAccounts] = useState<Account[]>([])
  const [recurringItems, setRecurringItems] = useState<RecurringItem[]>([])
  const [selectedRecurringId, setSelectedRecurringId] = useState('')
  const [quickPresets, setQuickPresets] = useState<QuickEntryPreset[]>([])
  const [activePresetId, setActivePresetId] = useState<string | null>(null)
  const [showPresetsManager, setShowPresetsManager] = useState(false)
  const [saveAsPreset, setSaveAsPreset] = useState(false)
  const amountInputRef = useRef<HTMLInputElement | null>(null)
  const [myRole, setMyRole] = useState<'admin' | 'member' | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [loadError, setLoadError] = useState(false)
  const [loadMoreError, setLoadMoreError] = useState(false)
  const hasLoadedContextRef = useRef(false)
  const loadRequestRef = useRef(0)
  const loadingMoreRef = useRef(false)
  const transactionsCountRef = useRef(0)
  const sentinelRef = useRef<HTMLDivElement | null>(null)

  // 篩選狀態
  const [categoryFilter, setCategoryFilter] = useState('全部')
  const [accountFilter, setAccountFilter] = useState(initialUrlFilters.account_id ?? 'all')
  const [typeFilter, setTypeFilter] = useState<'all' | 'income' | 'expense'>('all')
  const [scopeFilter, setScopeFilter] = useState<'all' | 'household' | 'personal'>('all')
  const [startDate, setStartDate] = useState(initialUrlFilters.from ?? `${thisMonth()}-01`)
  const [endDate, setEndDate] = useState(initialUrlFilters.to ?? today())
  const [includePriorDeferred, setIncludePriorDeferred] = useState(Boolean(initialUrlFilters.include_prior_deferred))
  const [cycleStatementDate, setCycleStatementDate] = useState<string | undefined>(initialUrlFilters.cycle_statement_date)
  const [keyword, setKeyword] = useState('')
  const [debouncedKeyword, setDebouncedKeyword] = useState('')
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false)

  useEffect(() => {
    transactionsCountRef.current = transactions.length
  }, [transactions.length])

  useEffect(() => {
    if (!keyword.trim()) {
      setDebouncedKeyword('')
      return
    }
    const timer = window.setTimeout(() => {
      setDebouncedKeyword(keyword)
    }, 250)
    return () => window.clearTimeout(timer)
  }, [keyword])

  // Modal 狀態
  const [showModal, setShowModal] = useState(false)
  const [editingTx, setEditingTx] = useState<Transaction | null>(null)
  const [form, setForm] = useState({
    account_id: '',
    type: 'expense' as 'expense' | 'income',
    category: '餐飲',
    amount: '',
    note: '',
    date: today(),
    is_shared: 1, // 1: 公帳, 0: 個人私帳
    defer_to_next_statement: 0,
  })
  const [submitting, setSubmitting] = useState(false)
  const [errorMsg, setErrorMsg] = useState('')
  const [isCategoryManuallyChanged, setIsCategoryManuallyChanged] = useState(false)
  const [recommendationHint, setRecommendationHint] = useState<string | null>(null)

  const historyMemo = useMemo(() => buildHistoryMemo(transactions), [transactions])

  const scopedAccounts = useMemo(() => {
    if (scopeFilter === 'household') {
      return accounts.filter(a => a.is_joint === 1)
    }
    if (scopeFilter === 'personal') {
      return accounts.filter(a => a.is_joint === 0 && (!user || a.user_id === user.id))
    }
    return accounts
  }, [accounts, scopeFilter, user])

  useEffect(() => {
    if (!hasLoadedContextRef.current) return
    if (accountFilter !== 'all') {
      const stillExists = scopedAccounts.some(a => a.id === accountFilter)
      if (!stillExists) {
        setAccountFilter('all')
      }
    }
  }, [scopeFilter, scopedAccounts])

  // 後端篩選參數（類型／分類／帳戶／關鍵字／日期／範疇全部下推後端，ADR 0036）
  const filterParams = useMemo<Record<string, string>>(() => {
    const params: Record<string, string> = {
      from: startDate,
      to: endDate,
      scope: scopeFilter,
    }
    if (accountFilter !== 'all') params.account_id = accountFilter
    if (includePriorDeferred && accountFilter !== 'all' && startDate) {
      params.include_prior_deferred = '1'
      if (cycleStatementDate) params.cycle_statement_date = cycleStatementDate
    }
    if (typeFilter !== 'all') params.type = typeFilter
    if (categoryFilter !== '全部') params.category = categoryFilter
    if (debouncedKeyword.trim()) params.q = debouncedKeyword.trim()
    return params
  }, [startDate, endDate, scopeFilter, accountFilter, includePriorDeferred, cycleStatementDate, typeFilter, categoryFilter, debouncedKeyword])

  // 載入資料（以 cursor 分頁；keepRange 為 true 時就地重載目前已載入的範圍並保留捲動位置）
  // 初次掛載或收支異動後才更新 accounts
  const loadData = async ({ refreshAccounts = false, keepRange = false }: { refreshAccounts?: boolean; keepRange?: boolean } = {}) => {
    const requestId = ++loadRequestRef.current
    try {
      setLoading(true)
      setLoadError(false)
      setLoadMoreError(false)
      const targetCount = keepRange ? Math.max(transactionsCountRef.current, PAGE_SIZE) : PAGE_SIZE
      const isInitialMount = !hasLoadedContextRef.current
      const shouldFetchAccounts = isInitialMount || refreshAccounts

      const fetchRange = async () => {
        const rows: Transaction[] = []
        let cursor: string | null = null
        do {
          const page: { data: Transaction[]; nextCursor: string | null } = await txApi.listPage({
            ...filterParams,
            limit: String(PAGE_SIZE),
            ...(cursor ? { cursor } : {}),
          })
          rows.push(...page.data)
          cursor = page.nextCursor
        } while (cursor && rows.length < targetCount)
        return { rows, cursor }
      }

      const [range, summaryData, accs, householdData, recs, presetsRes] = await Promise.all([
        fetchRange(),
        txApi.summaryRange(filterParams),
        shouldFetchAccounts ? accountsApi.list() : Promise.resolve(null),
        isInitialMount ? householdApi.current().catch(() => null) : Promise.resolve(undefined),
        isInitialMount ? recurringApi.list('all').catch(() => []) : Promise.resolve(undefined),
        isInitialMount ? quickPresetsApi.list().catch(() => []) : Promise.resolve(undefined),
      ])
      if (requestId !== loadRequestRef.current) return
      setTransactions(range.rows)
      setNextCursor(range.cursor)
      setSummary(summaryData)
      if (accs !== null) setAccounts(accs)
      if (householdData !== undefined) {
        setMyRole(householdData?.myRole || null)
      }
      if (recs !== undefined) {
        setRecurringItems(recs)
      }
      if (presetsRes !== undefined) {
        setQuickPresets(presetsRes)
      }
      if (isInitialMount) hasLoadedContextRef.current = true
    } catch (err) {
      if (requestId !== loadRequestRef.current) return
      console.error(err)
      setLoadError(true)
    } finally {
      if (requestId === loadRequestRef.current) setLoading(false)
    }
  }

  // 載入下一頁（無限捲動）
  const loadMore = useCallback(async () => {
    if (!nextCursor || loadingMoreRef.current || loading) return
    const requestId = loadRequestRef.current
    loadingMoreRef.current = true
    setLoadingMore(true)
    setLoadMoreError(false)
    try {
      const page = await txApi.listPage({ ...filterParams, limit: String(PAGE_SIZE), cursor: nextCursor })
      if (requestId !== loadRequestRef.current) return
      setTransactions(prev => {
        const seen = new Set(prev.map(t => t.id))
        return [...prev, ...page.data.filter(t => !seen.has(t.id))]
      })
      setNextCursor(page.nextCursor)
    } catch (err) {
      console.error(err)
      if (requestId === loadRequestRef.current) setLoadMoreError(true)
    } finally {
      loadingMoreRef.current = false
      setLoadingMore(false)
    }
  }, [nextCursor, loading, filterParams])

  // 權限檢查輔助函數 (ADR 0013, ADR 0031)
  const canModifyTx = (tx: Transaction) => {
    if (['信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷'].includes(tx.category)) {
      if (tx.category === '公帳代墊報銷') {
        return (!user || tx.user_id === user.id) || myRole === 'admin'
      }
      return (!user || tx.user_id === user.id) || myRole === 'admin'
    }
    if (tx.is_shared === 0) {
      return !user || tx.user_id === user.id
    }
    // 家庭公開/公帳交易：建立者本人或家庭管理員共治
    return (!user || tx.user_id === user.id) || myRole === 'admin'
  }

  useEffect(() => {
    loadData()
  }, [filterParams])

  // IntersectionObserver 哨兵：提前自動載入下一頁
  useEffect(() => {
    const el = sentinelRef.current
    if (!el || !nextCursor || loading || loadingMore || loadMoreError) return
    const observer = new IntersectionObserver(
      entries => {
        if (entries[0]?.isIntersecting) {
          loadMore()
        }
      },
      { rootMargin: '240px 0px' }
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [nextCursor, loading, loadingMore, loadMoreError, loadMore])

  // 開啟新增 Modal
  const handleOpenAdd = () => {
    setEditingTx(null)
    setForm({
      account_id: '',
      type: 'expense',
      category: '餐飲',
      amount: '',
      note: '',
      date: today(),
      is_shared: 1,
      defer_to_next_statement: 0,
    })
    setIsCategoryManuallyChanged(false)
    setRecommendationHint(null)
    setSelectedRecurringId('')
    setActivePresetId(null)
    setSaveAsPreset(false)
    setErrorMsg('')
    setShowModal(true)
  }

  // 開啟編輯 Modal
  const handleOpenEdit = (tx: Transaction) => {
    setIsCategoryManuallyChanged(true)
    setRecommendationHint(null)
    setEditingTx(tx)
    const isPaired = ['信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷'].includes(tx.category)
    const initialShared = tx.is_shared !== undefined ? tx.is_shared : 1
    const baseForm = {
      account_id: tx.account_id,
      type: tx.type,
      category: tx.category,
      amount: tx.amount.toString(),
      note: tx.note || '',
      date: tx.date,
      is_shared: initialShared,
      defer_to_next_statement: tx.defer_to_next_statement || 0,
    }
    if (!isPaired && initialShared === 0) {
      const { nextForm, clearedJointAccount } = applySharedFlagChange(baseForm, 0, accounts)
      setForm(nextForm)
      setErrorMsg(clearedJointAccount ? JOINT_ACCOUNT_PERSONAL_GUARD_MSG : '')
    } else {
      setForm(baseForm)
      setErrorMsg('')
    }
    setShowModal(true)
  }

  // 複製既有收支為新收支（開啟新增表單並預填欄位，日期預設今天）
  const handleOpenDuplicate = (tx: Transaction) => {
    if (!canDuplicateTransaction(tx)) return
    setEditingTx(null)
    setSelectedRecurringId('')
    setActivePresetId(null)
    setSaveAsPreset(false)
    setIsCategoryManuallyChanged(true)
    setRecommendationHint(null)
    setErrorMsg('')
    setForm(buildDuplicateTransactionForm(tx, accounts, today()))
    setShowModal(true)
  }

  // 提交新增/編輯
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setErrorMsg('')
    if (!form.account_id) {
      setErrorMsg(accounts.length === 0 ? '請先至「帳戶管理」建立至少一個帳戶' : '請選擇扣款或存入帳戶')
      return
    }
    const amt = parseFloat(form.amount)
    if (isNaN(amt) || amt <= 0) {
      setErrorMsg('請輸入有效金額')
      return
    }

    try {
      setSubmitting(true)
      if (editingTx) {
        await txApi.update(editingTx.id, {
          account_id: form.account_id,
          type: form.type,
          category: form.category,
          amount: amt,
          note: form.note.trim(),
          date: form.date,
          is_shared: form.is_shared,
          defer_to_next_statement: form.defer_to_next_statement,
        })
      } else {
        await txApi.create({
          account_id: form.account_id,
          type: form.type,
          category: form.category,
          amount: amt,
          note: form.note.trim(),
          date: form.date,
          is_shared: form.is_shared,
          defer_to_next_statement: form.defer_to_next_statement,
        })
        if (saveAsPreset) {
          const createdPreset = await quickPresetsApi
            .create(buildQuickPresetPayloadFromForm(form))
            .catch(() => null)
          if (createdPreset) {
            setQuickPresets(prev => [...prev, createdPreset])
          }
        }
      }
      setSaveAsPreset(false)
      setActivePresetId(null)
      setShowModal(false)
      loadData({ refreshAccounts: true, keepRange: true })
    } catch (err: any) {
      setErrorMsg(err.message || '操作失敗')
    } finally {
      setSubmitting(false)
    }
  }

  // 刪除收支 (支援成對系統交易連動確認提示, ADR 0031)
  const handleDelete = async (id: string) => {
    const targetTx = transactions.find(t => t.id === id)
    let confirmMsg = '確定要刪除這筆收支紀錄嗎？'
    if (targetTx && ['信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷'].includes(targetTx.category)) {
      if (targetTx.category === '公帳代墊報銷') {
        confirmMsg = '確定要刪除此筆報銷紀錄嗎？刪除後將同時刪除轉出與轉入流水、退回帳戶餘額，並將結清之代墊明細退回待報銷清單。'
      } else {
        confirmMsg = `確定要刪除此筆「${targetTx.category}」紀錄嗎？刪除後將同時移除轉出與轉入雙邊流水並還原帳戶餘額。`
      }
    }
    if (!window.confirm(confirmMsg)) return
    try {
      await txApi.remove(id)
      loadData({ refreshAccounts: true, keepRange: true })
    } catch (err: any) {
      alert(err.message || '刪除失敗')
    }
  }

  // 匯出 CSV
  const handleExportCSV = () => {
    exportApi.csv(startDate, endDate)
  }

  // 篩選已全部下推後端 (ADR 0036)；前端僅維持最新時間優先排序與跨頁同日合併分組
  const sortedTransactions = useMemo(
    () => [...transactions].sort(compareTransactionsNewestFirst),
    [transactions]
  )

  // 按日期分組 (跨頁同一天自動合併於同一日期卡片，每日群組內維持最新記錄時間在最上方)
  const groupedByDate: Record<string, Transaction[]> = {}
  sortedTransactions.forEach(tx => {
    if (!groupedByDate[tx.date]) groupedByDate[tx.date] = []
    groupedByDate[tx.date].push(tx)
  })
  const sortedDates = Object.keys(groupedByDate).sort((a, b) => b.localeCompare(a))

  const daySummaryMap = useMemo(() => {
    const map = new Map<string, { income: number; expense: number }>()
    summary?.by_day?.forEach(d => {
      map.set(d.date, { income: d.income, expense: d.expense })
    })
    return map
  }, [summary])

  // 頂部收支總額與符合筆數以後端區間彙總 (summary/range) 為準，不受已載入頁數影響
  const totalCount = summary ? summary.count : sortedTransactions.length
  const totalIncome = summary
    ? summary.total_income
    : sortedTransactions.filter(t => t.type === 'income').reduce((s, t) => s + t.amount, 0)
  const totalExpense = summary
    ? summary.total_expense
    : sortedTransactions.filter(t => t.type === 'expense').reduce((s, t) => s + t.amount, 0)

  const activeFilterCount =
    (typeFilter !== 'all' ? 1 : 0) +
    (categoryFilter !== '全部' ? 1 : 0) +
    (accountFilter !== 'all' ? 1 : 0) +
    (startDate !== `${thisMonth()}-01` || endDate !== today() ? 1 : 0)

  return (
    <div className="fade-in">
      {/* 標題與操作按鈕 */}
      <div className="page-header-row">
        <div>
          <h1 className="page-title flex items-center gap-xs">
            <FileText size={26} color="var(--color-primary)" />
            <span>收支明細</span>
          </h1>
          <p className="page-subtitle">追蹤與管理所有個人與家庭收支明細、快速篩選與匯出</p>
        </div>
        <div className="header-actions">
          <button id="btn-export-csv" className="btn btn-secondary" onClick={handleExportCSV}>
            <Download size={16} />
            <span>匯出 CSV</span>
          </button>
          <button id="btn-add-tx" className="btn btn-primary" onClick={handleOpenAdd}>
            <Plus size={18} />
            <span>記一筆</span>
          </button>
        </div>
      </div>

      {/* 篩選工具列 */}
      <div className="card tx-filter-card" style={{ marginBottom: 20 }}>
        {/* 帳本範疇切換 (全部 / 公帳 / 私帳) */}
        <div style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          marginBottom: 14,
          paddingBottom: 12,
          borderBottom: '1px solid var(--border-color)',
          flexWrap: 'wrap'
        }}>
          <ScopeTabBar scope={scopeFilter} onChange={setScopeFilter} style={{ marginBottom: 0 }} />
        </div>

        {/* 常駐搜尋框 + 行動端進階篩選收合鈕 */}
        <div className="tx-filter-primary-row">
          <div className="tx-search-box">
            <Search size={16} className="tx-search-icon" />
            <input
              className="input tx-search-input"
              type="text"
              placeholder="搜尋備註、分類、帳戶或記帳人..."
              value={keyword}
              onChange={e => setKeyword(e.target.value)}
            />
          </div>
          <button
            type="button"
            id="btn-toggle-mobile-filters"
            className={`btn ${mobileFiltersOpen || activeFilterCount > 0 ? 'btn-primary' : 'btn-secondary'} tx-mobile-filter-toggle`}
            onClick={() => setMobileFiltersOpen(prev => !prev)}
          >
            <Filter size={15} />
            <span>篩選</span>
            {activeFilterCount > 0 && (
              <span className="tx-filter-badge">{activeFilterCount}</span>
            )}
            {mobileFiltersOpen ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
          </button>
        </div>

        {/* 進階篩選面板 (桌面常駐展開，手機預設收合) */}
        <div className={`tx-advanced-filters ${mobileFiltersOpen ? 'open' : ''}`}>
          {/* 日期範圍 */}
          <div className="input-group">
            <label className="input-label flex items-center gap-xs">
              <Calendar size={14} /> 起始日期
            </label>
            <input
              className="input"
              type="date"
              value={startDate}
              onChange={e => setStartDate(e.target.value)}
            />
          </div>

          <div className="input-group">
            <label className="input-label flex items-center gap-xs">
              <Calendar size={14} /> 結束日期
            </label>
            <input
              className="input"
              type="date"
              value={endDate}
              onChange={e => setEndDate(e.target.value)}
            />
          </div>

          {/* 類型篩選 */}
          <div className="input-group">
            <label className="input-label flex items-center gap-xs">
              <ArrowUpDown size={14} /> 收支類型
            </label>
            <select
              className="input"
              value={typeFilter}
              onChange={e => setTypeFilter(e.target.value as any)}
            >
              <option value="all">全部類型</option>
              <option value="expense">僅支出</option>
              <option value="income">僅收入</option>
            </select>
          </div>

          {/* 分類篩選 */}
          <div className="input-group">
            <label className="input-label flex items-center gap-xs">
              <Tag size={14} /> 分類
            </label>
            <select
              className="input"
              value={categoryFilter}
              onChange={e => setCategoryFilter(e.target.value)}
            >
              <option value="全部">全部分類</option>
              {Array.from(new Set([...CATEGORIES.expense, ...CATEGORIES.income])).map(c => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
          </div>

          {/* 帳戶篩選 */}
          <div className="input-group tx-filter-account-group">
            <label className="input-label flex items-center gap-xs">
              <CreditCard size={14} /> 帳戶
            </label>
            <select
              id="filter-account"
              className="input"
              value={accountFilter}
              onChange={e => {
                setAccountFilter(e.target.value)
                if (e.target.value === 'all') {
                  setIncludePriorDeferred(false)
                  setCycleStatementDate(undefined)
                }
              }}
            >
              <option value="all">全部帳戶</option>
              {scopedAccounts.map(acc => (
                <option key={acc.id} value={acc.id}>
                  [{acc.is_joint === 1 ? '公帳' : '私帳'}] {acc.name} ({acc.type === 'cash' ? '現金' : acc.type === 'bank' ? '銀行存款帳戶' : '信用卡'})
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* 篩選結果加總橫條 */}
        <div className="tx-summary-strip">
          <div className="tx-summary-count" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span>篩選筆數：<strong>{totalCount}</strong> 筆</span>
            {includePriorDeferred && accountFilter !== 'all' && (
              <span
                className="badge"
                style={{
                  background: 'rgba(245, 158, 11, 0.16)',
                  color: 'var(--color-amber-text)',
                  border: '1px solid rgba(245, 158, 11, 0.35)',
                  fontSize: '0.72rem',
                  padding: '2px 8px',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                }}
              >
                <span>含上期延入</span>
                <button
                  type="button"
                  aria-label="移除含上期延入篩選"
                  onClick={() => {
                    setIncludePriorDeferred(false)
                    setCycleStatementDate(undefined)
                  }}
                  style={{
                    background: 'none',
                    border: 'none',
                    color: 'inherit',
                    cursor: 'pointer',
                    padding: 0,
                    lineHeight: 1,
                    fontWeight: 700,
                    fontSize: '0.82rem',
                  }}
                >
                  ×
                </button>
              </span>
            )}
          </div>
          <div className="tx-summary-metrics">
            <div className="tx-summary-metric">
              <span className="tx-summary-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                <span>總收入</span>
                <FormulaTooltip
                  label="檢視篩選結果總收入計算公式"
                  formula="當前篩選條件下所有正項（+ 收入）紀錄全部加總"
                  calculation={`篩選範圍全部收入合計 = +${formatCurrency(totalIncome)}`}
                />
              </span>
              <strong style={{ color: 'var(--color-success)' }}>+{formatCurrency(totalIncome)}</strong>
            </div>
            <div className="tx-summary-metric">
              <span className="tx-summary-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                <span>總支出</span>
                <FormulaTooltip
                  label="檢視篩選結果總支出計算公式"
                  formula="當前篩選條件下所有負項（- 支出）紀錄全部加總"
                  calculation={`篩選範圍全部支出合計 = -${formatCurrency(totalExpense)}`}
                />
              </span>
              <strong style={{ color: 'var(--color-danger)' }}>-{formatCurrency(totalExpense)}</strong>
            </div>
            <div className="tx-summary-metric">
              <span className="tx-summary-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                <span>淨收支</span>
                <FormulaTooltip
                  label="檢視篩選結果淨收支計算公式"
                  formula="篩選結果總收入（所有 + 項）－ 篩選結果總支出（所有 - 項）"
                  calculation={`${formatCurrency(totalIncome)} - ${formatCurrency(totalExpense)} = ${formatCurrency(totalIncome - totalExpense)}`}
                />
              </span>
              <strong style={{ color: totalIncome - totalExpense >= 0 ? 'var(--color-success)' : 'var(--color-danger)' }}>
                {formatCurrency(totalIncome - totalExpense)}
              </strong>
            </div>
          </div>
        </div>
      </div>

      {/* 收支清單 (依日期分組 + 無限捲動分頁載入) */}
      {loading && transactions.length === 0 ? (
        <TransactionsSkeleton />
      ) : loadError && transactions.length === 0 ? (
        <div className="card empty-state">
          <h3>載入收支明細失敗</h3>
          <p style={{ fontSize: '0.875rem', marginBottom: 16 }}>請檢查網路連線後重試</p>
          <button className="btn btn-primary" onClick={() => loadData()}>
            重試載入
          </button>
        </div>
      ) : sortedDates.length === 0 ? (
        <div className="card empty-state">
          <div className="emoji"><Search size={40} /></div>
          <h3>沒有符合條件的明細</h3>
          <p style={{ fontSize: '0.875rem', marginBottom: 16 }}>試著調整篩選條件，或新增第一筆收支</p>
          <button className="btn btn-primary" onClick={handleOpenAdd}>
            <Plus size={16} /> 記一筆
          </button>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {sortedDates.map(dateStr => {
            const dayTxs = groupedByDate[dateStr]
            const dayStat = daySummaryMap.get(dateStr)
            const dayIncome = dayStat
              ? dayStat.income
              : dayTxs.filter(t => t.type === 'income').reduce((s, t) => s + t.amount, 0)
            const dayExpense = dayStat
              ? dayStat.expense
              : dayTxs.filter(t => t.type === 'expense').reduce((s, t) => s + t.amount, 0)

            return (
              <div key={dateStr} className="card tx-day-card">
                {/* 日期標題欄 */}
                <div className="flex items-center justify-between" style={{ paddingBottom: 10, borderBottom: '1px solid var(--border-color)', marginBottom: 8 }}>
                  <div className="flex items-center gap-xs" style={{ fontWeight: 600, fontSize: '0.95rem' }}>
                    <Calendar size={16} color="var(--color-primary)" />
                    <span>{formatDate(dateStr)}</span>
                  </div>
                  <div className="flex gap-sm text-xs text-muted">
                    {dayIncome > 0 && <span style={{ color: 'var(--color-success)' }}>+{formatCurrency(dayIncome)}</span>}
                    {dayExpense > 0 && <span style={{ color: 'var(--color-danger)' }}>-{formatCurrency(dayExpense)}</span>}
                  </div>
                </div>

                {/* 當日明細列表 */}
                <div className="tx-list">
                  {dayTxs.map(tx => {
                    const editable = canModifyTx(tx)
                    const duplicable = canDuplicateTransaction(tx)
                    return (
                      <TransactionRow
                        key={tx.id}
                        tx={tx}
                        showDate={false}
                        isPriorDeferred={Boolean(includePriorDeferred && startDate && tx.date < startDate)}
                        onClick={editable ? () => handleOpenEdit(tx) : undefined}
                        actions={
                          duplicable || editable ? (
                            <>
                              {duplicable && (
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-sm tx-action-btn"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    handleOpenDuplicate(tx)
                                  }}
                                  title="複製為新收支"
                                  aria-label="複製為新收支"
                                >
                                  <Copy size={15} />
                                </button>
                              )}
                              {editable && (
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-sm tx-action-btn danger"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    handleDelete(tx.id)
                                  }}
                                  title="刪除"
                                  aria-label="刪除"
                                >
                                  <Trash2 size={15} />
                                </button>
                              )}
                            </>
                          ) : null
                        }
                      />
                    )
                  })}
                </div>
              </div>
            )
          })}

          {/* 無限捲動哨兵元素 */}
          <div ref={sentinelRef} data-testid="tx-scroll-sentinel" style={{ height: 1 }} />

          {/* 分頁載入中底部骨架 */}
          {loadingMore && (
            <div className="card" data-testid="tx-load-more-skeleton">
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                {[1, 2].map(row => (
                  <div key={row} className="flex items-center justify-between gap-3" style={{ padding: '8px 0' }}>
                    <div className="flex items-center gap-3" style={{ minWidth: 0, flex: 1 }}>
                      <Skeleton variant="circle" width={36} height={36} />
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <Skeleton variant="text" width="55%" height={16} style={{ marginBottom: 6 }} />
                        <Skeleton variant="text" width="75%" height={12} />
                      </div>
                    </div>
                    <Skeleton variant="text" width={68} height={18} style={{ flexShrink: 0 }} />
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* 分頁載入失敗重試 */}
          {loadMoreError && !loadingMore && (
            <div className="card" style={{ textAlign: 'center', padding: '14px 16px' }}>
              <span className="text-muted" style={{ fontSize: '0.875rem', marginRight: 12 }}>載入更多明細失敗</span>
              <button type="button" className="btn btn-secondary btn-sm" onClick={loadMore}>
                重試
              </button>
            </div>
          )}

          {/* 全部載完結尾提示 */}
          {!nextCursor && !loading && !loadingMore && (
            <div
              data-testid="tx-end-of-list"
              className="text-muted"
              style={{ textAlign: 'center', fontSize: '0.82rem', padding: '8px 0 4px' }}
            >
              已顯示全部 {totalCount} 筆
            </div>
          )}
        </div>
      )}

      {/* 新增/編輯 Modal */}
      {showModal && (() => {
        const isEditingPaired = Boolean(editingTx && ['信用卡還款', '內部轉帳', 'ATM提款', '公帳代墊報銷'].includes(editingTx.category))
        return (
          <Modal
            title={isEditingPaired ? `編輯${editingTx?.category}紀錄` : editingTx ? '編輯收支紀錄' : '新增收支紀錄'}
            onClose={() => setShowModal(false)}
          >
            {errorMsg && (
              <div style={{ background: 'rgba(255,107,107,0.1)', border: '1px solid var(--color-danger)', borderRadius: 8, padding: '8px 12px', marginBottom: 14, color: 'var(--color-danger)', fontSize: '0.85rem' }}>
                {errorMsg}
              </div>
            )}
            {isEditingPaired && (
              <div style={{
                background: 'rgba(59, 130, 246, 0.08)',
                border: '1px solid rgba(59, 130, 246, 0.25)',
                borderRadius: 8,
                padding: '10px 12px',
                marginBottom: 14,
                fontSize: '0.82rem',
                color: 'var(--text-primary)',
                lineHeight: 1.5,
              }}>
                <div style={{ fontWeight: 600, color: '#3b82f6', marginBottom: 2 }}>
                  成對移轉紀錄連動中
                </div>
                修改金額或日期將自動同步轉出與轉入兩端紀錄。若帳戶選擇錯誤，請刪除該紀錄後重新記帳。
              </div>
            )}
            <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              {/* 常用記帳選項快捷套用（僅新增模式顯示，ADR-0049） */}
              {!editingTx && (
                <QuickPresetChips
                  presets={quickPresets}
                  activePresetId={activePresetId}
                  onSelect={(preset) => {
                    const applied = applyQuickEntryPreset({ preset, availableAccounts: accounts })
                    setSelectedRecurringId('')
                    setActivePresetId(preset.id)
                    setErrorMsg('')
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
              )}

              {/* 公帳 / 個人私帳 切換 */}
              <div className="input-group">
                <label className="input-label" style={{ fontWeight: 600, marginBottom: 6 }}>帳本歸屬</label>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                  <button
                    type="button"
                    className={`btn ${form.is_shared === 1 ? 'btn-primary' : 'btn-secondary'}`}
                    style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, padding: '8px 12px', opacity: isEditingPaired ? 0.6 : 1, cursor: isEditingPaired ? 'not-allowed' : 'pointer' }}
                    disabled={isEditingPaired}
                    onClick={() => {
                      if (isEditingPaired) return
                      setErrorMsg('')
                      setForm(p => ({ ...p, is_shared: 1 }))
                    }}
                  >
                    <Home size={15} />
                    <span>公帳</span>
                  </button>
                  <button
                    type="button"
                    className={`btn ${form.is_shared === 0 ? 'btn-primary' : 'btn-secondary'}`}
                    style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, padding: '8px 12px', opacity: isEditingPaired ? 0.6 : 1, cursor: isEditingPaired ? 'not-allowed' : 'pointer' }}
                    disabled={isEditingPaired}
                    onClick={() => {
                      if (isEditingPaired) return
                      const { nextForm, clearedJointAccount } = applySharedFlagChange(form, 0, accounts)
                      setForm(nextForm)
                      setErrorMsg(clearedJointAccount ? JOINT_ACCOUNT_PERSONAL_GUARD_MSG : '')
                    }}
                  >
                    <Lock size={15} />
                    <span>私帳</span>
                  </button>
                </div>
              </div>

              {/* 收支類型 */}
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className={`btn btn-full ${form.type === 'expense' ? 'btn-danger' : 'btn-secondary'}`}
                  style={{ opacity: isEditingPaired ? 0.6 : 1, cursor: isEditingPaired ? 'not-allowed' : 'pointer' }}
                  disabled={isEditingPaired}
                  onClick={() => { if (!isEditingPaired) setForm(p => resetPresetSelectionOnTypeChange(p, 'expense', setSelectedRecurringId)) }}
                >
                  支出
                </button>
                <button
                  type="button"
                  className={`btn btn-full ${form.type === 'income' ? 'btn-primary' : 'btn-secondary'}`}
                  style={{ opacity: isEditingPaired ? 0.6 : 1, cursor: isEditingPaired ? 'not-allowed' : 'pointer', ...(form.type === 'income' ? { background: 'var(--color-success)' } : {}) }}
                  disabled={isEditingPaired}
                  onClick={() => { if (!isEditingPaired) setForm(p => resetPresetSelectionOnTypeChange(p, 'income', setSelectedRecurringId)) }}
                >
                  收入
                </button>
              </div>

              {/* 帶入週期項目預設值（僅新增模式顯示） */}
              {!editingTx && (
                <RecurringPresetSelect
                  id="tx-recurring-preset"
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
              )}

              {/* 金額 */}
              <div className="input-group">
                <label className="input-label">金額 (NT$)</label>
                <input
                  ref={amountInputRef}
                  className="input"
                  type="number"
                  step="1"
                  min="1"
                  placeholder="例如 100"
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
                  className="input"
                  value={form.category}
                  disabled={isEditingPaired}
                  style={isEditingPaired ? { opacity: 0.7, cursor: 'not-allowed' } : {}}
                  onChange={e => {
                    setIsCategoryManuallyChanged(true);
                    setRecommendationHint(null);
                    setForm(p => ({ ...p, category: e.target.value }));
                  }}
                >
                  {isEditingPaired && !CATEGORIES[form.type].includes(form.category) && (
                    <option value={form.category}>{form.category}</option>
                  )}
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
                  className="input"
                  value={form.account_id}
                  disabled={isEditingPaired}
                  style={isEditingPaired ? { opacity: 0.7, cursor: 'not-allowed' } : {}}
                  onChange={e => setForm(p => ({ ...p, account_id: e.target.value }))}
                  required
                >
                  <option value="" disabled>-- 請選擇扣款 / 存入帳戶 --</option>
                  {accounts.every(a => a.id !== form.account_id) && form.account_id && (
                    <option value={form.account_id}>
                      {editingTx?.account_name || '原關聯帳戶'}
                    </option>
                  )}
                  {(isEditingPaired ? accounts : filterAccountsForSharedFlag(accounts, form.is_shared)).map(acc => (
                    <option key={acc.id} value={acc.id}>
                      {acc.type === 'cash' ? '現金' : acc.type === 'bank' ? '銀行存款帳戶' : '信用卡'} - {acc.name} ({acc.is_joint === 1 ? '公帳' : '私帳'})
                    </option>
                  ))}
                </select>
              </div>

            {/* 信用卡專屬：列入下期帳單勾選 */}
            {(() => {
              const selectedAcc = accounts.find(a => a.id === form.account_id)
              const isCreditCard = selectedAcc?.type === 'credit_card'
              if (!isCreditCard || (form.type !== 'expense' && form.type !== 'income')) return null

              return (
                <div
                  style={{
                    background: form.defer_to_next_statement === 1 ? 'rgba(245, 158, 11, 0.08)' : 'var(--bg-surface-2)',
                    border: form.defer_to_next_statement === 1 ? '1px solid #F59E0B' : '1px solid var(--border-color)',
                    borderRadius: 'var(--radius-md, 8px)',
                    padding: '10px 14px',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    cursor: 'pointer',
                    transition: 'all 0.2s ease',
                  }}
                  onClick={() => setForm(p => ({ ...p, defer_to_next_statement: p.defer_to_next_statement === 1 ? 0 : 1 }))}
                >
                  <div>
                    <div style={{ fontWeight: 600, fontSize: '0.9rem', display: 'flex', alignItems: 'center', gap: 6 }}>
                      <CalendarClock size={16} color="#D97706" />
                      <span>列入下期帳單</span>
                      {form.defer_to_next_statement === 1 && (
                        <span className="badge" style={{ background: '#F59E0B', color: '#fff', fontSize: '0.7rem', padding: '1px 6px' }}>
                          遞延結算
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-muted" style={{ marginTop: 2 }}>
                      {form.type === 'expense'
                        ? '適用於商家延遲請款或跨結帳日刷卡，本期出帳作業時自動保留於未出帳'
                        : '適用於店家延遲刷退或跨期退款折抵，本期出帳作業時自動保留於未出帳'}
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={form.defer_to_next_statement === 1}
                    onChange={e => setForm(p => ({ ...p, defer_to_next_statement: e.target.checked ? 1 : 0 }))}
                    style={{ width: 18, height: 18, cursor: 'pointer' }}
                  />
                </div>
              )
            })()}

            {/* 收支日期 */}
            <div className="input-group">
              <label className="input-label">收支日期</label>
              <input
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
                className="input"
                type="text"
                placeholder="例如 午餐、中油加油、Netflix"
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

            {!editingTx && (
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
            )}

            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 4 }}>
              {editingTx && canDuplicateTransaction(editingTx) && (
                <button
                  type="button"
                  className="btn btn-secondary btn-lg"
                  disabled={submitting}
                  onClick={() => handleOpenDuplicate(editingTx)}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}
                >
                  <Copy size={16} />
                  <span>複製為新收支</span>
                </button>
              )}
              <button
                type="submit"
                className="btn btn-primary btn-full btn-lg"
                disabled={submitting}
              >
                {submitting ? '儲存中...' : (editingTx ? '儲存修改' : '確認新增')}
              </button>
            </div>
          </form>
        </Modal>
      )
    })()}

      {/* 管理常用記帳選項彈窗 */}
      {showPresetsManager && (
        <QuickPresetsManagerModal
          presets={quickPresets}
          accounts={accounts}
          onClose={() => setShowPresetsManager(false)}
          onChanged={setQuickPresets}
        />
      )}
    </div>
  )
}
