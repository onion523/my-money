import { FamilySkeleton } from '../components/Skeleton'
import { useState, useEffect } from 'react'
import { useStore } from '../store/useStore'
import { householdApi, getCachedData, HouseholdData, HouseholdMember, HouseholdAdvance, accountsApi, Account, txApi, HouseholdReimbursementItem } from '../api/client'
import { formatCurrency, today, formatLocalDate, formatTxDateTime } from '../components/utils'
import Modal from '../components/Modal'
import FormulaTooltip from '../components/FormulaTooltip'
import {
  Users,
  UserPlus,
  Shield,
  User,
  Copy,
  Check,
  LogOut,
  Trash2,
  Edit2,
  Home,
  Sparkles,
  Info,
  Calendar,
  Mail,
  DollarSign,
  CheckCircle2,
  ArrowRightLeft,
  Wallet,
  ChevronDown,
  ChevronUp,
  Receipt,
  History,
  Lightbulb,
  CreditCard,
  RotateCcw
} from 'lucide-react'

export default function Family() {
  const { user } = useStore()
  const [data, setData] = useState<HouseholdData | null>(null)
  const [loading, setLoading] = useState(true)
  const [errorMsg, setErrorMsg] = useState('')
  const [copied, setCopied] = useState(false)

  // Modals
  const [showInviteModal, setShowInviteModal] = useState(false)
  const [inviteCode, setInviteCode] = useState('')
  const [inviteExpires, setInviteExpires] = useState('')

  // Create household form
  const [createName, setCreateName] = useState('')
  const [creating, setCreating] = useState(false)

  // Join household form
  const [joinCode, setJoinCode] = useState('')
  const [joining, setJoining] = useState(false)
  // 代墊與報銷狀態
  const [advances, setAdvances] = useState<HouseholdAdvance[]>([])
  const [jointAccounts, setJointAccounts] = useState<Account[]>([])
  const [allAccounts, setAllAccounts] = useState<Account[]>([])
  const [expandedMemberIds, setExpandedMemberIds] = useState<Record<string, boolean>>({})
  const [reimburseModalTarget, setReimburseModalTarget] = useState<any | null>(null)
  const [reimburseForm, setReimburseForm] = useState({
    from_account_id: '',
    to_account_id: '',
    amount: '',
    date: today(),
    note: '',
  })
  const [selectedAdvanceIds, setSelectedAdvanceIds] = useState<string[]>([])
  const [reimbursing, setReimbursing] = useState(false)
  const [reimburseError, setReimburseError] = useState('')
  const [memberAdvanceTabs, setMemberAdvanceTabs] = useState<Record<string, 'pending' | 'settled'>>({})
  const [unlinkingId, setUnlinkingId] = useState<string | null>(null)
  const [inlineSelectedIds, setInlineSelectedIds] = useState<Record<string, string[]>>({})
  const [markingSettled, setMarkingSettled] = useState(false)
  const [editingReimb, setEditingReimb] = useState<{
    id: string;
    account_id?: string;
    amount: string;
    date: string;
    note: string;
    userName: string;
  } | null>(null)
  const [editingReimbLoading, setEditingReimbLoading] = useState(false)
  const [editingReimbError, setEditingReimbError] = useState('')
  const [deletingReimbId, setDeletingReimbId] = useState<string | null>(null)
  const [historyOffset, setHistoryOffset] = useState(0)
  const [loadingMoreHistory, setLoadingMoreHistory] = useState(false)

  const handleDeleteReimbursement = async (reimbId: string) => {
    if (!window.confirm('確定要刪除此筆報銷紀錄嗎？刪除後將同時刪除轉出與轉入流水、退回帳戶餘額，並將結清之代墊明細退回待報銷清單。')) return
    try {
      setDeletingReimbId(reimbId)
      await txApi.remove(reimbId)
      await loadData()
    } catch (err: any) {
      alert(err.message || '刪除報銷紀錄失敗')
    } finally {
      setDeletingReimbId(null)
    }
  }

  const handleOpenEditReimb = (item: HouseholdReimbursementItem, userName: string) => {
    setEditingReimb({
      id: item.id,
      account_id: item.account_id,
      amount: String(item.amount),
      date: item.date,
      note: item.note || '',
      userName,
    })
    setEditingReimbError('')
  }

  const handleSaveEditReimb = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!editingReimb) return
    const amt = parseFloat(editingReimb.amount)
    if (isNaN(amt) || amt <= 0) {
      setEditingReimbError('請輸入大於 0 的有效金額')
      return
    }
    if (!editingReimb.date) {
      setEditingReimbError('請選擇日期')
      return
    }

    try {
      setEditingReimbLoading(true)
      setEditingReimbError('')
      await txApi.update(editingReimb.id, {
        amount: amt,
        date: editingReimb.date,
        note: editingReimb.note.trim(),
        account_id: editingReimb.account_id || '',
        category: '公帳代墊報銷',
        type: 'income',
        is_shared: 0,
      })
      setEditingReimb(null)
      await loadData()
    } catch (err: any) {
      setEditingReimbError(err.message || '修改報銷紀錄失敗')
    } finally {
      setEditingReimbLoading(false)
    }
  }

  const toggleInlineSelect = (userId: string, itemId: string) => {
    setInlineSelectedIds(prev => {
      const curr = prev[userId] || []
      const next = curr.includes(itemId) ? curr.filter(id => id !== itemId) : [...curr, itemId]
      return { ...prev, [userId]: next }
    })
  }

  const toggleInlineSelectAll = (userId: string, allItemIds: string[]) => {
    setInlineSelectedIds(prev => {
      const curr = prev[userId] || []
      const next = curr.length === allItemIds.length ? [] : [...allItemIds]
      return { ...prev, [userId]: next }
    })
  }

  const handleInlineMarkSettled = async (adv: HouseholdAdvance) => {
    const ids = inlineSelectedIds[adv.user_id] || []
    if (ids.length === 0) return
    if (!window.confirm(`確定要將勾選的 ${ids.length} 筆公帳代墊項目直接標記為「已額外處理完成」並移出待報銷清單嗎？\n（此操作不會從家庭共同基金扣款或產生轉帳紀錄，移出後仍可於「已結清明細」退回）`)) {
      return
    }
    try {
      setMarkingSettled(true)
      const res = await householdApi.markAdvancesSettled({
        target_user_id: adv.user_id,
        advance_ids: ids,
      })
      setInlineSelectedIds(prev => ({ ...prev, [adv.user_id]: [] }))
      await loadData()
      alert(res?.message || '已將勾選項目移出待報銷清單！')
    } catch (err: any) {
      alert(err.message || '標記已額外處理失敗')
    } finally {
      setMarkingSettled(false)
    }
  }

  const handleMarkSettledInModal = async () => {
    if (!reimburseModalTarget) return
    if (selectedAdvanceIds.length === 0) {
      setReimburseError('請至少勾選一筆要標記已額外處理的代墊明細')
      return
    }
    if (!window.confirm(`確定要將勾選的 ${selectedAdvanceIds.length} 筆公帳代墊項目直接標記為「已額外處理完成」並移出待報銷清單嗎？\n（此操作不會從家庭共同基金扣款或產生轉帳紀錄，移出後仍可於「已結清明細」退回）`)) {
      return
    }
    try {
      setMarkingSettled(true)
      setReimburseError('')
      const res = await householdApi.markAdvancesSettled({
        target_user_id: reimburseModalTarget.user_id,
        advance_ids: selectedAdvanceIds,
      })
      setReimburseModalTarget(null)
      await loadData()
      alert(res?.message || '已將勾選項目移出待報銷清單！')
    } catch (err: any) {
      setReimburseError(err.message || '標記已額外處理失敗')
    } finally {
      setMarkingSettled(false)
    }
  }

  const handleUnlinkAdvance = async (itemId: string) => {
    if (!window.confirm('確定要將此筆代墊收支解除結清，退回「待報銷代墊明細」清單嗎？')) return
    try {
      setUnlinkingId(itemId)
      const res = await householdApi.unlinkAdvance(itemId)
      await loadData()
      alert(res?.message || '已成功解除結清並退回待報銷明細！')
    } catch (err: any) {
      alert(err.message || '解除結清失敗')
    } finally {
      setUnlinkingId(null)
    }
  }

  const handleLoadMoreHistory = async () => {
    if (loadingMoreHistory) return
    const nextOffset = historyOffset + 50
    try {
      setLoadingMoreHistory(true)
      const more = await householdApi.advances({ history_limit: 50, history_offset: nextOffset })
      if (Array.isArray(more)) {
        const moreByUser = new Map(more.map(m => [m.user_id, m]))
        setAdvances(prev => prev.map(adv => {
          const next = moreByUser.get(adv.user_id)
          if (!next) return adv
          const existingSettledIds = new Set((adv.settled_items || []).map(i => i.id))
          const appendedSettled = (next.settled_items || []).filter(i => !existingSettledIds.has(i.id))
          const existingReimbIds = new Set((adv.reimbursement_items || []).map(i => i.id))
          const appendedReimb = (next.reimbursement_items || []).filter(i => !existingReimbIds.has(i.id))
          return {
            ...adv,
            settled_items: [...(adv.settled_items || []), ...appendedSettled],
            settled_total: next.settled_total ?? adv.settled_total,
            settled_has_more: next.settled_has_more,
            reimbursement_items: [...(adv.reimbursement_items || []), ...appendedReimb],
            reimbursement_total: next.reimbursement_total ?? adv.reimbursement_total,
            reimbursement_has_more: next.reimbursement_has_more,
          }
        }))
        setHistoryOffset(nextOffset)
      }
    } catch (err: any) {
      alert(err.message || '載入更多歷史紀錄失敗')
    } finally {
      setLoadingMoreHistory(false)
    }
  }

  const loadData = async () => {
    const cachedHousehold = getCachedData<HouseholdData>('/households/current')
    const cachedAdvances = getCachedData<HouseholdAdvance[]>('/households/advances')
    const cachedAccs = getCachedData<Account[]>('/accounts')
    const hasWarmCache = Boolean(cachedHousehold && cachedAdvances)
    if (cachedHousehold) {
      setData(cachedHousehold)
      if (cachedHousehold.activeInvitation) {
        setInviteCode(cachedHousehold.activeInvitation.code)
        setInviteExpires(cachedHousehold.activeInvitation.expires_at)
      }
    }
    if (cachedAdvances) setAdvances(cachedAdvances)
    if (cachedAccs) {
      setAllAccounts(cachedAccs)
      setJointAccounts(cachedAccs.filter(a => a.is_joint === 1 && (a.type === 'bank' || a.type === 'cash')))
    }
    if (hasWarmCache) setLoading(false)

    try {
      if (!hasWarmCache) setLoading(true)
      const [res, advList, accs] = await Promise.all([
        householdApi.current(),
        householdApi.advances(),
        accountsApi.list()
      ])
      setData(res)
      setAdvances(advList || [])
      setHistoryOffset(0)
      setAllAccounts(accs || [])
      setJointAccounts((accs || []).filter(a => a.is_joint === 1 && (a.type === 'bank' || a.type === 'cash')))
      if (res.activeInvitation) {
        setInviteCode(res.activeInvitation.code)
        setInviteExpires(res.activeInvitation.expires_at)
      }
    } catch (err: any) {
      setErrorMsg(err.message || '無法載入家庭資料')
    } finally {
      setLoading(false)
    }
  }

  const toggleExpand = (userId: string) => {
    setExpandedMemberIds(prev => ({
      ...prev,
      [userId]: !prev[userId]
    }))
  }

  useEffect(() => {
    loadData()
  }, [])

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!createName.trim()) return
    try {
      setCreating(true)
      await householdApi.create(createName.trim())
      setCreateName('')
      await loadData()
    } catch (err: any) {
      alert(err.message || '建立家庭群組失敗')
    } finally {
      setCreating(false)
    }
  }

  const computeAdvancesNet = (items: any[], ids: string[]) =>
    items
      .filter((it: any) => ids.includes(it.id))
      .reduce((s: number, it: any) => s + (it.type === 'income' ? -Number(it.amount || 0) : Number(it.amount || 0)), 0)

  const syncReimburseAmountAndNote = (items: any[], nextIds: string[], userName: string) => {
    const net = computeAdvancesNet(items, nextIds)
    const disburseDefault = `家庭共同基金撥款報銷 ${userName} 代墊公帳`
    const returnDefault = `${userName} 繳回公帳收入／退款至家庭共同基金`
    setReimburseForm(p => {
      const nextNote = (p.note === disburseDefault || p.note === returnDefault || !p.note)
        ? (net < 0 ? returnDefault : disburseDefault)
        : p.note
      return { ...p, amount: Math.abs(net).toString(), note: nextNote }
    })
  }

  const handleOpenReimburse = (adv: any) => {
    setReimburseModalTarget(adv)
    const items = adv.advance_items || []
    const allIds = items.map((it: any) => it.id)
    setSelectedAdvanceIds(allIds)

    const totalNet = computeAdvancesNet(items, allIds)

    setReimburseForm({
      from_account_id: jointAccounts[0]?.id || '',
      to_account_id: adv.receiving_accounts?.[0]?.id || '',
      amount: Math.abs(totalNet).toString(),
      date: today(),
      note: totalNet < 0
        ? `${adv.user_name} 繳回公帳收入／退款至家庭共同基金`
        : `家庭共同基金撥款報銷 ${adv.user_name} 代墊公帳`,
    })
    setReimburseError('')
  }

  const toggleSelectAdvance = (id: string) => {
    if (!reimburseModalTarget) return
    const items = reimburseModalTarget.advance_items || []
    let nextIds: string[]
    if (selectedAdvanceIds.includes(id)) {
      nextIds = selectedAdvanceIds.filter(x => x !== id)
    } else {
      nextIds = [...selectedAdvanceIds, id]
    }
    setSelectedAdvanceIds(nextIds)
    syncReimburseAmountAndNote(items, nextIds, reimburseModalTarget.user_name)
  }

  const toggleSelectAllAdvances = () => {
    if (!reimburseModalTarget) return
    const items = reimburseModalTarget.advance_items || []
    if (selectedAdvanceIds.length === items.length) {
      setSelectedAdvanceIds([])
      setReimburseForm(p => ({ ...p, amount: '0' }))
    } else {
      const allIds = items.map((it: any) => it.id)
      setSelectedAdvanceIds(allIds)
      syncReimburseAmountAndNote(items, allIds, reimburseModalTarget.user_name)
    }
  }

  const toggleSelectAccount = (accName: string) => {
    if (!reimburseModalTarget) return
    const items = reimburseModalTarget.advance_items || []
    const accItems = items.filter((it: any) => (it.account_name || '個人帳戶') === accName)
    const accIds = accItems.map((it: any) => it.id)
    const isAllAccSelected = accIds.length > 0 && accIds.every((id: string) => selectedAdvanceIds.includes(id))

    let nextIds: string[]
    if (isAllAccSelected) {
      nextIds = selectedAdvanceIds.filter((id: string) => !accIds.includes(id))
    } else {
      nextIds = Array.from(new Set([...selectedAdvanceIds, ...accIds]))
    }
    setSelectedAdvanceIds(nextIds)
    syncReimburseAmountAndNote(items, nextIds, reimburseModalTarget.user_name)
  }

  const selectOnlyAccount = (accName: string) => {
    if (!reimburseModalTarget) return
    const items = reimburseModalTarget.advance_items || []
    const accItems = items.filter((it: any) => (it.account_name || '個人帳戶') === accName)
    const accIds = accItems.map((it: any) => it.id)
    setSelectedAdvanceIds(accIds)
    syncReimburseAmountAndNote(items, accIds, reimburseModalTarget.user_name)
  }

  const selectedAdvancesNet = reimburseModalTarget
    ? computeAdvancesNet(reimburseModalTarget.advance_items || [], selectedAdvanceIds)
    : 0
  const isReturnMode = selectedAdvancesNet < 0
  const isZeroNet = selectedAdvanceIds.length > 0 && selectedAdvancesNet === 0
  const isReturnBlockedByOwner = isReturnMode && user?.id !== reimburseModalTarget?.user_id

  const handleReimburseSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!reimburseModalTarget) return
    setReimburseError('')

    const { from_account_id, to_account_id, amount, date, note } = reimburseForm
    const amt = parseFloat(amount)
    if (isReturnBlockedByOwner) {
      setReimburseError('反向繳回共同基金須由該成員本人操作（不可動支他人個人私帳帳戶）')
      return
    }
    if (!from_account_id || !to_account_id || isNaN(amt) || amt <= 0) {
      setReimburseError(isReturnMode ? '請選擇個人扣款帳戶、共同基金收款帳戶並確認繳回金額大於 0' : '請選擇撥款公帳、收款帳戶並確認報銷金額大於 0')
      return
    }

    if (selectedAdvanceIds.length === 0) {
      setReimburseError('請至少勾選一筆要結清的代墊明細')
      return
    }

    try {
      setReimbursing(true)
      const res = await householdApi.reimburse({
        target_user_id: reimburseModalTarget.user_id,
        from_account_id: isReturnMode ? to_account_id : from_account_id,
        to_account_id: isReturnMode ? from_account_id : to_account_id,
        amount: amt,
        date,
        note,
        advance_ids: selectedAdvanceIds,
        direction: isReturnMode ? 'return' : 'disburse',
      })
      setReimburseModalTarget(null)
      await loadData()
      alert(res?.message || (isReturnMode ? '繳回共同基金成功！' : '撥款報銷成功！'))
    } catch (err: any) {
      setReimburseError(err.message || (isReturnMode ? '繳回失敗' : '報銷失敗'))
    } finally {
      setReimbursing(false)
    }
  }

  const handleJoin = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!joinCode.trim()) return
    try {
      setJoining(true)
      await householdApi.join(joinCode.trim())
      setJoinCode('')
      await loadData()
    } catch (err: any) {
      alert(err.message || '加入家庭群組失敗，請確認邀請碼是否正確')
    } finally {
      setJoining(false)
    }
  }

  const handleGenerateInvite = async () => {
    try {
      const res = await householdApi.invite()
      setInviteCode(res.code)
      setInviteExpires(res.expires_at)
      setShowInviteModal(true)
    } catch (err: any) {
      alert(err.message || '無法產生邀請碼')
    }
  }

  const handleCopyCode = () => {
    if (!inviteCode) return
    navigator.clipboard.writeText(inviteCode)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  const handleLeave = async () => {
    if (!confirm('確定要退出這個家庭群組嗎？退出後將無法查看此家庭的家庭群組帳本。')) return
    try {
      await householdApi.leave()
      await loadData()
    } catch (err: any) {
      alert(err.message || '退出失敗')
    }
  }

  const handleRemoveMember = async (member: HouseholdMember) => {
    if (!confirm(`確定要將成員「${member.name}」移出家庭群組嗎？`)) return
    try {
      await householdApi.removeMember(member.user_id)
      await loadData()
    } catch (err: any) {
      alert(err.message || '移除成員失敗')
    }
  }

  if (loading) {
    return <FamilySkeleton />
  }

  const hasHousehold = !!data?.household

  return (
    <div className="fade-in">
      {/* 標題與說明 */}
      <div className="page-header-row">
        <div>
          <h1 className="page-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span>家庭協同管理</span>
            <Users size={24} style={{ color: 'var(--color-primary)' }} />
          </h1>
          <p className="page-subtitle">與伴侶或家人共同管理即時資金、分擔開支與追蹤儲蓄進度</p>
        </div>
        {hasHousehold && (
          <div className="header-actions">
            <button id="btn-invite-family" className="btn btn-primary" onClick={handleGenerateInvite}>
              <UserPlus size={18} />
              <span>邀請新成員</span>
            </button>
          </div>
        )}
      </div>

      {errorMsg && (
        <div className="badge badge-over" style={{ padding: '10px 14px', marginBottom: 16, display: 'block' }}>
          {errorMsg}
        </div>
      )}

      {!hasHousehold ? (
        /* 尚未建立或加入家庭群組 */
        <div className="grid grid-2" style={{ gap: 24 }}>
          {/* 建立家庭群組 */}
          <div className="card">
            <div className="flex items-center gap-3" style={{ marginBottom: 16 }}>
              <div style={{
                width: 44, height: 44, borderRadius: 12,
                background: 'var(--gradient-card)', display: 'flex',
                alignItems: 'center', justifyContent: 'center', color: '#FF6B6B', flexShrink: 0
              }}>
                <Home size={24} />
              </div>
              <div>
                <h3 style={{ fontSize: '1.2rem', fontWeight: 700 }}>建立新家庭群組帳本</h3>
                <p className="text-sm" style={{ color: 'var(--text-muted)' }}>創建專屬空間並邀請另一半或家人加入</p>
              </div>
            </div>

            <form onSubmit={handleCreate}>
              <div className="form-group">
                <label className="form-label">家庭名稱</label>
                <input
                  type="text"
                  className="input"
                  placeholder="例如：溫馨小家庭、洋蔥小窩"
                  value={createName}
                  onChange={(e) => setCreateName(e.target.value)}
                  required
                />
              </div>
              <button type="submit" className="btn btn-primary" style={{ width: '100%', marginTop: 8 }} disabled={creating}>
                <Sparkles size={18} />
                <span>{creating ? '建立中...' : '立即建立家庭群組'}</span>
              </button>
            </form>
          </div>

          {/* 加入已有家庭 */}
          <div className="card">
            <div className="flex items-center gap-3" style={{ marginBottom: 16 }}>
              <div style={{
                width: 44, height: 44, borderRadius: 12,
                background: 'var(--gradient-card-blue)', display: 'flex',
                alignItems: 'center', justifyContent: 'center', color: '#4A90E2', flexShrink: 0
              }}>
                <UserPlus size={24} />
              </div>
              <div>
                <h3 style={{ fontSize: '1.2rem', fontWeight: 700 }}>輸入邀請碼加入</h3>
                <p className="text-sm" style={{ color: 'var(--text-muted)' }}>輸入家人分享給你的 6~8 碼家庭邀請碼</p>
              </div>
            </div>

            <form onSubmit={handleJoin}>
              <div className="form-group">
                <label className="form-label">家庭邀請碼</label>
                <input
                  type="text"
                  className="input"
                  placeholder="例如：FAM-EULQ"
                  value={joinCode}
                  onChange={(e) => setJoinCode(e.target.value)}
                  style={{ textTransform: 'uppercase', letterSpacing: 2, fontWeight: 700 }}
                  required
                />
              </div>
              <button type="submit" className="btn btn-secondary" style={{ width: '100%', marginTop: 8 }} disabled={joining}>
                <Users size={18} />
                <span>{joining ? '驗證加入中...' : '加入家庭帳本'}</span>
              </button>
            </form>
          </div>
        </div>
      ) : (
        /* 已在家庭中 */
        <div>
          {/* 家庭資訊橫幅 */}
          <div className="card" style={{
            marginBottom: 24,
            background: 'var(--gradient-card)',
            border: '1px solid rgba(255,138,138,0.2)'
          }}>
            <div className="flex items-center justify-between" style={{ flexWrap: 'wrap', gap: 16 }}>
              <div className="flex items-center gap-3">
                <div style={{
                  width: 48, height: 48, borderRadius: 14,
                  background: 'var(--bg-surface)', display: 'flex',
                  alignItems: 'center', justifyContent: 'center',
                  color: 'var(--color-primary)', boxShadow: 'var(--shadow-sm)', flexShrink: 0
                }}>
                  <Home size={24} />
                </div>
                <div>
                  <div className="flex items-center gap-2" style={{ flexWrap: 'wrap' }}>
                    <h2 style={{ fontSize: '1.35rem', fontWeight: 800 }}>{data.household?.name}</h2>
                    <span className="badge badge-default" style={{ fontSize: '0.75rem', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      {data.myRole === 'admin' ? <><Shield size={12} /> 家庭管理員</> : <><User size={12} /> 家庭群組成員</>}
                    </span>
                  </div>
                  <p className="text-sm" style={{ color: 'var(--text-muted)', marginTop: 4 }}>
                    共有 {data.members.length} 位成員共同協同記帳中
                  </p>
                </div>
              </div>

              <div className="family-banner-actions">
                {data.myRole === 'admin' && (
                  <button className="btn btn-secondary" onClick={handleGenerateInvite}>
                    <UserPlus size={16} />
                    <span>邀請碼</span>
                  </button>
                )}
                <button className="btn btn-ghost" style={{ color: 'var(--color-danger)' }} onClick={handleLeave}>
                  <LogOut size={16} />
                  <span>離開家庭群組</span>
                </button>
              </div>
            </div>
          </div>

          
          {/* 家庭公帳代墊與報銷中心 */}
          <div className="card" style={{ marginBottom: 24 }}>
            <div className="flex items-center justify-between" style={{ marginBottom: 16 }}>
              <div>
                <h3 style={{ fontSize: '1.2rem', fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6 }}>
                  <DollarSign size={20} color="var(--color-primary)" />
                  家庭公帳代墊與報銷中心
                </h3>
                <p className="text-sm" style={{ color: 'var(--text-secondary)', marginTop: 2 }}>
                  即時統計各成員掏個人錢包或信用卡為家庭代墊的公帳，支援從共同基金一鍵撥款報銷平帳！
                </p>
              </div>
            </div>

            {advances.length === 0 ? (
              <div style={{ textAlign: 'center', padding: '32px 16px', color: 'var(--text-secondary)' }}>
                <Info size={28} style={{ display: 'block', margin: '0 auto 8px', opacity: 0.6 }} />
                <div style={{ fontWeight: 600, fontSize: '0.95rem' }}>暫無公帳代墊款紀錄</div>
                <div className="text-xs" style={{ marginTop: 4 }}>
                  當家庭群組成員使用個人私帳、私卡或個人現金錢包支付公帳支出時，系統將自動在此產生待報銷代墊款。
                </div>
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                {advances.map(adv => {
                  const isExpanded = !!expandedMemberIds[adv.user_id]
                  const advanceItems = adv.advance_items || []
                  const settledItems = adv.settled_items || []
                  const reimbItems = adv.reimbursement_items || []
                  const currentAdvTab = memberAdvanceTabs[adv.user_id] || 'pending'

                  return (
                    <div
                      key={adv.user_id}
                      style={{
                        borderRadius: 12,
                        background: adv.pending_reimburse > 0 ? 'rgba(255, 138, 138, 0.05)' : 'var(--bg-surface-2)',
                        border: adv.pending_reimburse > 0 ? '1px solid rgba(255, 138, 138, 0.3)' : '1px solid var(--border-color)',
                        overflow: 'hidden',
                        transition: 'all 0.2s ease'
                      }}
                    >
                      {/* 頂部成員代墊概覽 */}
                      <div
                        style={{
                          padding: '16px',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          flexWrap: 'wrap',
                          gap: 12
                        }}
                      >
                        <div>
                          <div className="flex items-center gap-2" style={{ flexWrap: 'wrap' }}>
                            <span style={{ fontWeight: 700, fontSize: '1.05rem' }}>{adv.user_name}</span>
                            {adv.pending_reimburse > 0 ? (
                              <span className="badge badge-danger">有待請款代墊</span>
                            ) : (
                              <span className="badge badge-success">
                                <CheckCircle2 size={12} style={{ display: 'inline', marginRight: 2 }} />
                                已全數結清
                              </span>
                            )}
                          </div>
                          <div className="family-adv-submeta text-xs">
                            <span>累計公帳墊付：{formatCurrency(adv.total_advanced)}</span>
                            <span className="meta-sep">·</span>
                            <span>已獲撥款報銷：{formatCurrency(adv.total_reimbursed)}</span>
                            {Number(adv.unlinked_reimbursed || 0) > 0 && (
                              <>
                                <span className="meta-sep">·</span>
                                <span style={{ color: 'var(--color-primary)', fontWeight: 600 }}>
                                  溢撥預收：{formatCurrency(adv.unlinked_reimbursed || 0)}
                                </span>
                              </>
                            )}
                          </div>
                        </div>

                        <div className="family-adv-actions">
                          <div className="family-adv-amount-box">
                            <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                              <span>待報銷總額</span>
                              <FormulaTooltip
                                label={`檢視 ${adv.user_name} 待報銷總額計算公式`}
                                formula="待報銷明細中所有未結清之個人公帳支出 － 未結清公帳退款"
                                calculation={
                                  Number(adv.unlinked_reimbursed || 0) > 0
                                    ? `未結清代墊支出 － 退款 = ${formatCurrency(adv.pending_reimburse)}（另有公帳溢撥預收款 ${formatCurrency(adv.unlinked_reimbursed || 0)} 未抵扣）`
                                    : `未結清代墊支出 － 退款 = ${formatCurrency(adv.pending_reimburse)}`
                                }
                              />
                            </div>
                            <div style={{
                              fontSize: '1.35rem',
                              fontWeight: 800,
                              color: adv.pending_reimburse > 0 ? 'var(--color-danger)' : 'var(--color-success)'
                            }}>
                              {formatCurrency(adv.pending_reimburse)}
                            </div>
                          </div>

                          <div className="family-adv-btn-group">
                            {advanceItems.length > 0 && (data.myRole === 'admin' || user?.id === adv.user_id) && (
                              <button
                                className="btn btn-primary"
                                onClick={() => handleOpenReimburse(adv)}
                                style={{ padding: '7px 14px', fontSize: '0.9rem' }}
                              >
                                <ArrowRightLeft size={15} style={{ marginRight: 4 }} />
                                {adv.pending_reimburse > 0
                                  ? '報銷沖帳'
                                  : adv.pending_reimburse < 0
                                    ? '繳回共同基金'
                                    : '結清沖帳'}
                              </button>
                            )}

                            <button
                              type="button"
                              className="btn btn-secondary"
                              onClick={() => toggleExpand(adv.user_id)}
                              style={{ padding: '7px 12px', fontSize: '0.85rem', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 4 }}
                            >
                              {isExpanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                              {isExpanded ? '收起明細' : '查看代墊明細'}
                              <span style={{
                                background: 'var(--bg-surface)',
                                border: '1px solid var(--border-color)',
                                borderRadius: 10,
                                padding: '1px 6px',
                                fontSize: '0.75rem',
                                marginLeft: 2
                              }}>
                                {advanceItems.length}
                              </span>
                            </button>
                          </div>
                        </div>
                      </div>

                      {/* 就地展開明細區塊 */}
                      {isExpanded && (
                        <div style={{
                          borderTop: '1px solid var(--border-color)',
                          background: 'rgba(0, 0, 0, 0.02)',
                          padding: '14px 16px'
                        }}>
                          {/* 分頁按鈕：待報銷明細 vs 已結清明細 */}
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14 }}>
                            <button
                              type="button"
                              className={`btn btn-sm ${currentAdvTab === 'pending' ? 'btn-primary' : 'btn-secondary'}`}
                              onClick={() => setMemberAdvanceTabs(prev => ({ ...prev, [adv.user_id]: 'pending' }))}
                              style={{ padding: '5px 12px', fontSize: '0.82rem', display: 'flex', alignItems: 'center', gap: 5 }}
                            >
                              <Receipt size={14} />
                              待報銷明細 ({advanceItems.length})
                            </button>
                            <button
                              type="button"
                              className={`btn btn-sm ${currentAdvTab === 'settled' ? 'btn-primary' : 'btn-secondary'}`}
                              onClick={() => setMemberAdvanceTabs(prev => ({ ...prev, [adv.user_id]: 'settled' }))}
                              style={{ padding: '5px 12px', fontSize: '0.82rem', display: 'flex', alignItems: 'center', gap: 5 }}
                            >
                              <CheckCircle2 size={14} />
                              已結清明細 ({settledItems.length})
                            </button>
                          </div>

                          {/* 1. 待報銷代墊明細清單 */}
                          {currentAdvTab === 'pending' && (() => {
                            const canManageAdv = data?.myRole === 'admin' || user?.id === adv.user_id
                            const myInlineSelected = inlineSelectedIds[adv.user_id] || []
                            const allAdvIds = advanceItems.map(it => it.id)
                            const isAllInlineSelected = advanceItems.length > 0 && myInlineSelected.length === advanceItems.length

                            return (
                              <div style={{ marginBottom: 20 }}>
                                <div className="family-pending-batch-header" style={{ marginBottom: 10 }}>
                                  <div>
                                    <h4 style={{ fontSize: '0.92rem', fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6, margin: 0 }}>
                                      <Receipt size={16} color="var(--color-primary)" />
                                      個人待報銷代墊明細 ({advanceItems.length} 筆)
                                    </h4>
                                    <span className="text-xs" style={{ color: 'var(--text-secondary)', display: 'block', marginTop: 2 }}>
                                      僅計入自個人私帳、私卡或現金錢包支付且尚未報銷之公帳（含退款抵扣）
                                    </span>
                                  </div>
                                  {canManageAdv && advanceItems.length > 0 && (
                                    <div className="family-pending-batch-actions">
                                      <button
                                        type="button"
                                        className="btn btn-secondary btn-sm"
                                        style={{ padding: '5px 10px', fontSize: '0.78rem' }}
                                        onClick={() => toggleInlineSelectAll(adv.user_id, allAdvIds)}
                                      >
                                        {isAllInlineSelected ? '取消全選' : '全選'}
                                      </button>
                                      <button
                                        type="button"
                                        className="btn btn-primary btn-sm"
                                        style={{
                                          padding: '5px 10px',
                                          fontSize: '0.78rem',
                                          display: 'inline-flex',
                                          alignItems: 'center',
                                          justifyContent: 'center',
                                          gap: 4,
                                          flex: 1,
                                          opacity: myInlineSelected.length === 0 ? 0.55 : 1,
                                        }}
                                        disabled={myInlineSelected.length === 0 || markingSettled}
                                        onClick={() => handleInlineMarkSettled(adv)}
                                        title="將勾選之公帳代墊項目直接標記為已額外處理完成並移出待報銷清單（不動支共同基金扣款）"
                                      >
                                        <CheckCircle2 size={13} />
                                        <span>
                                          {markingSettled
                                            ? '處理中...'
                                            : `已額外處理・移出清單${myInlineSelected.length > 0 ? ` (${myInlineSelected.length} 筆)` : ''}`}
                                        </span>
                                      </button>
                                    </div>
                                  )}
                                </div>

                                {advanceItems.length === 0 ? (
                                  <div className="text-xs text-secondary" style={{ padding: '12px 14px', background: 'var(--bg-surface-2)', borderRadius: 8 }}>
                                    目前無待報銷之代墊紀錄（已結清款項移至「已結清明細」分頁，可隨時查驗）。
                                  </div>
                                ) : (
                                  <div className="family-breakdown-table">
                                    <div className="family-breakdown-header advance-cols">
                                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                        {canManageAdv && (
                                          <input
                                            type="checkbox"
                                            checked={isAllInlineSelected}
                                            onChange={() => toggleInlineSelectAll(adv.user_id, allAdvIds)}
                                            style={{ cursor: 'pointer', accentColor: 'var(--color-success)' }}
                                          />
                                        )}
                                        <span>消費日期</span>
                                      </div>
                                      <div>類別與備註</div>
                                      <div>墊付扣款帳戶</div>
                                      <div style={{ textAlign: 'right' }}>代墊金額</div>
                                    </div>
                                    {advanceItems.map(item => {
                                      const isChecked = myInlineSelected.includes(item.id)
                                      return (
                                        <div
                                          key={item.id}
                                          className="family-breakdown-row advance-cols"
                                          onClick={() => {
                                            if (canManageAdv) toggleInlineSelect(adv.user_id, item.id)
                                          }}
                                          style={{
                                            cursor: canManageAdv ? 'pointer' : 'default',
                                            background: isChecked ? 'rgba(85, 197, 149, 0.12)' : undefined,
                                            border: isChecked ? '1px solid rgba(85, 197, 149, 0.35)' : undefined,
                                          }}
                                        >
                                          <div className="fb-cell-date" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                            {canManageAdv && (
                                              <input
                                                type="checkbox"
                                                checked={isChecked}
                                                onChange={() => {}}
                                                style={{ cursor: 'pointer', accentColor: 'var(--color-success)', flexShrink: 0 }}
                                              />
                                            )}
                                            <span>{formatTxDateTime(item.date, item.created_at)}</span>
                                          </div>
                                          <div className="fb-cell-main">
                                            <span style={{ fontWeight: 600, marginRight: 6 }}>{item.category}</span>
                                            {item.type === 'income' && (
                                              <span className="badge" style={{ background: 'rgba(16, 185, 129, 0.15)', color: '#10b981', fontSize: '0.68rem', padding: '1px 5px', marginRight: 4 }}>
                                                公帳退款
                                              </span>
                                            )}
                                            {item.note && <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>{item.note}</span>}
                                          </div>
                                          <div className="fb-cell-account">
                                            <span>{item.account_name}</span>
                                            {item.account_type === 'credit_card' && (
                                              <span
                                                className="badge"
                                                style={{
                                                  fontSize: '0.68rem',
                                                  padding: '1px 5px',
                                                  marginLeft: 5,
                                                  background: item.is_billed === 1
                                                    ? 'rgba(99, 102, 241, 0.15)'
                                                    : 'rgba(245, 158, 11, 0.15)',
                                                  color: item.is_billed === 1
                                                    ? 'var(--color-indigo-text)'
                                                    : 'var(--color-amber-text)',
                                                  fontWeight: 600,
                                                  border: `1px solid ${item.is_billed === 1 ? 'rgba(99, 102, 241, 0.3)' : 'rgba(245, 158, 11, 0.3)'}`,
                                                }}
                                              >
                                                {item.defer_to_next_statement === 1 ? '延至下期' : item.is_billed === 1 ? '已出帳' : '未出帳'}
                                              </span>
                                            )}
                                          </div>
                                          <div
                                            className="fb-cell-amount"
                                            style={{ color: item.type === 'income' ? 'var(--color-success)' : 'var(--color-danger)' }}
                                          >
                                            {item.type === 'income' ? '-' : ''}{formatCurrency(item.amount)}
                                          </div>
                                        </div>
                                      )
                                    })}
                                  </div>
                                )}
                              </div>
                            )
                          })()}

                          {/* 1.2 已結清代墊明細清單 */}
                          {currentAdvTab === 'settled' && (
                            <div style={{ marginBottom: 20 }}>
                              <div className="flex items-center justify-between" style={{ marginBottom: 10, flexWrap: 'wrap', gap: 4 }}>
                                <h4 style={{ fontSize: '0.92rem', fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6, margin: 0 }}>
                                  <CheckCircle2 size={16} color="var(--color-success)" />
                                  個人已結清代墊明細 ({settledItems.length}{adv.settled_total && adv.settled_total > settledItems.length ? ` / ${adv.settled_total}` : ''} 筆)
                                </h4>
                                <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                                  已由家庭共同基金撥款報銷或標記已額外處理完成之代墊紀錄
                                </span>
                              </div>

                              {settledItems.length === 0 ? (
                                <div className="text-xs text-secondary" style={{ padding: '12px 14px', background: 'var(--bg-surface-2)', borderRadius: 8 }}>
                                  目前無已結清之代墊消費紀錄。
                                </div>
                              ) : (
                                <div className="family-breakdown-table">
                                  <div className="family-breakdown-header settled-cols">
                                    <div>消費日期</div>
                                    <div>類別與備註</div>
                                    <div>墊付扣款帳戶</div>
                                    <div style={{ textAlign: 'right' }}>已結清金額</div>
                                    <div style={{ textAlign: 'right' }}>操作</div>
                                  </div>
                                  {settledItems.map(item => (
                                    <div key={item.id} className="family-breakdown-row settled-cols">
                                      <div className="fb-cell-date">{formatTxDateTime(item.date, item.created_at)}</div>
                                      <div className="fb-cell-main">
                                        <span style={{ fontWeight: 600, marginRight: 6 }}>{item.category}</span>
                                        {item.reimbursement_id === 'EXTERNAL_SETTLED' ? (
                                          <span
                                            className="badge"
                                            style={{
                                              background: 'rgba(99, 102, 241, 0.15)',
                                              color: 'var(--color-indigo-text)',
                                              border: '1px solid rgba(99, 102, 241, 0.3)',
                                              fontSize: '0.68rem',
                                              padding: '1px 5px',
                                              marginRight: 4,
                                              fontWeight: 600,
                                            }}
                                          >
                                            已額外處理
                                          </span>
                                        ) : (
                                          <span
                                            className="badge"
                                            style={{
                                              background: 'rgba(16, 185, 129, 0.15)',
                                              color: 'var(--color-success)',
                                              fontSize: '0.68rem',
                                              padding: '1px 5px',
                                              marginRight: 4,
                                              fontWeight: 600,
                                            }}
                                          >
                                            共同基金撥款
                                          </span>
                                        )}
                                        {item.type === 'income' && (
                                          <span className="badge" style={{ background: 'rgba(16, 185, 129, 0.15)', color: '#10b981', fontSize: '0.68rem', padding: '1px 5px', marginRight: 4 }}>
                                            公帳退款
                                          </span>
                                        )}
                                        {item.note && <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>{item.note}</span>}
                                      </div>
                                      <div className="fb-cell-account">
                                        <span>{item.account_name}</span>
                                        {item.account_type === 'credit_card' && (
                                          <span
                                            className="badge"
                                            style={{
                                              fontSize: '0.68rem',
                                              padding: '1px 5px',
                                              marginLeft: 5,
                                              background: item.is_billed === 1
                                                ? 'rgba(99, 102, 241, 0.15)'
                                                : 'rgba(245, 158, 11, 0.15)',
                                              color: item.is_billed === 1
                                                ? 'var(--color-indigo-text)'
                                                : 'var(--color-amber-text)',
                                              fontWeight: 600,
                                              border: `1px solid ${item.is_billed === 1 ? 'rgba(99, 102, 241, 0.3)' : 'rgba(245, 158, 11, 0.3)'}`,
                                            }}
                                          >
                                            {item.defer_to_next_statement === 1 ? '延至下期' : item.is_billed === 1 ? '已出帳' : '未出帳'}
                                          </span>
                                        )}
                                      </div>
                                      <div
                                        className="fb-cell-amount"
                                        style={{ color: item.type === 'income' ? 'var(--color-success)' : 'var(--text-primary)', fontWeight: 600 }}
                                      >
                                        {item.type === 'income' ? '-' : ''}{formatCurrency(item.amount)}
                                      </div>
                                      <div className="fb-cell-action">
                                        {(data?.myRole === 'admin' || user?.id === adv.user_id) && (
                                          <button
                                            type="button"
                                            className="btn btn-secondary btn-sm"
                                            style={{ padding: '3px 8px', fontSize: '0.75rem', height: '24px', display: 'flex', alignItems: 'center', gap: 3 }}
                                            disabled={unlinkingId === item.id}
                                            onClick={() => handleUnlinkAdvance(item.id)}
                                            title="將此筆代墊收支解除結清，退回待報銷清單"
                                          >
                                            <RotateCcw size={12} />
                                            {unlinkingId === item.id ? '處理中' : '退回'}
                                          </button>
                                        )}
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              )}
                              {adv.settled_has_more && (
                                <div style={{ textAlign: 'center', marginTop: 10 }}>
                                  <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    disabled={loadingMoreHistory}
                                    onClick={handleLoadMoreHistory}
                                  >
                                    {loadingMoreHistory ? '載入中...' : `載入更多已結清明細（尚餘 ${(adv.settled_total || 0) - settledItems.length} 筆）`}
                                  </button>
                                </div>
                              )}
                            </div>
                          )}

                          {/* 2. 歷史撥款報銷沖帳紀錄 */}
                          <div>
                            <div className="flex items-center justify-between" style={{ marginBottom: 10, flexWrap: 'wrap', gap: 4 }}>
                              <h4 style={{ fontSize: '0.92rem', fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6, margin: 0 }}>
                                <History size={16} color="var(--color-success)" />
                                共同基金撥款沖帳紀錄 ({reimbItems.length}{adv.reimbursement_total && adv.reimbursement_total > reimbItems.length ? ` / ${adv.reimbursement_total}` : ''} 筆)
                              </h4>
                              <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                                從家庭共同基金撥回該成員個人帳戶之已報銷紀錄
                              </span>
                            </div>

                            {reimbItems.length === 0 ? (
                              <div className="text-xs text-secondary" style={{ padding: '12px 14px', background: 'var(--bg-surface-2)', borderRadius: 8 }}>
                                尚未有自共同基金撥款報銷之歷史沖帳紀錄。
                              </div>
                            ) : (
                              <div className="family-breakdown-table">
                                <div className="family-breakdown-header reimb-cols">
                                  <div>撥款日期</div>
                                  <div>撥入收款帳戶</div>
                                  <div>說明備註</div>
                                  <div style={{ textAlign: 'right' }}>已沖銷金額</div>
                                  <div style={{ textAlign: 'right' }}>操作</div>
                                </div>
                                {reimbItems.map(item => (
                                  <div key={item.id} className="family-breakdown-row reimb-cols">
                                    <div className="fb-cell-date">{formatTxDateTime(item.date, item.created_at)}</div>
                                    <div className="fb-cell-account" style={{ fontWeight: 600 }}>{item.account_name}</div>
                                    <div className="fb-cell-main">
                                      <span className="text-xs" style={{ color: 'var(--text-secondary)', display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                        {(item.direction === 'return' || item.type === 'expense') && (
                                          <span className="badge" style={{ background: 'rgba(245, 158, 11, 0.15)', color: 'var(--color-amber-text)', fontSize: '0.68rem', padding: '1px 6px' }}>
                                            繳回共同基金
                                          </span>
                                        )}
                                        <span>{item.note || ((item.direction === 'return' || item.type === 'expense') ? '繳回公帳款項至家庭基金' : '撥款報銷代墊款')}</span>
                                      </span>
                                    </div>
                                    <div
                                      className="fb-cell-amount"
                                      style={{ color: (item.direction === 'return' || item.type === 'expense') ? 'var(--color-amber-text)' : 'var(--color-success)' }}
                                    >
                                      {(item.direction === 'return' || item.type === 'expense') ? '-' : '+'}{formatCurrency(item.amount)}
                                    </div>
                                    <div className="fb-cell-action">
                                      {(data?.myRole === 'admin' || user?.id === adv.user_id) && (
                                        <div style={{ display: 'flex', gap: 4 }}>
                                          <button
                                            type="button"
                                            className="btn btn-ghost btn-sm tx-action-btn"
                                            style={{ padding: '3px 6px', height: '24px' }}
                                            onClick={() => handleOpenEditReimb(item, adv.user_name)}
                                            title="編輯報銷紀錄"
                                          >
                                            <Edit2 size={13} />
                                          </button>
                                          <button
                                            type="button"
                                            className="btn btn-ghost btn-sm tx-action-btn danger"
                                            style={{ padding: '3px 6px', height: '24px' }}
                                            disabled={deletingReimbId === item.id}
                                            onClick={() => handleDeleteReimbursement(item.id)}
                                            title="刪除報銷紀錄（還原餘額並退回代墊明細）"
                                          >
                                            <Trash2 size={13} />
                                          </button>
                                        </div>
                                      )}
                                    </div>
                                  </div>
                                ))}
                              </div>
                            )}
                            {adv.reimbursement_has_more && (
                              <div style={{ textAlign: 'center', marginTop: 10 }}>
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  disabled={loadingMoreHistory}
                                  onClick={handleLoadMoreHistory}
                                >
                                  {loadingMoreHistory ? '載入中...' : `載入更多報銷紀錄（尚餘 ${(adv.reimbursement_total || 0) - reimbItems.length} 筆）`}
                                </button>
                              </div>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>

          {/* 成員列表 */}
          <div className="card">
            <h3 style={{ fontSize: '1.1rem', fontWeight: 700, marginBottom: 16 }}>家庭群組成員名冊</h3>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {data.members.map((member) => (
                <div
                  key={member.id}
                  className="family-member-card"
                >
                  <div className="family-member-top">
                    <div className="family-member-identity">
                      <div
                        className="family-member-avatar"
                        style={{
                          background: member.role === 'admin' ? '#FFD4A0' : '#A8D8EA',
                        }}
                      >
                        {member.name.slice(0, 1).toUpperCase()}
                      </div>
                      <div className="flex items-center gap-2" style={{ flexWrap: 'wrap', minWidth: 0 }}>
                        <span style={{ fontWeight: 600 }}>{member.name}</span>
                        {member.role === 'admin' ? (
                          <span className="badge badge-default" style={{ fontSize: '0.7rem', padding: '2px 7px' }}>
                            <Shield size={12} style={{ display: 'inline', marginRight: 2 }} /> 管理員
                          </span>
                        ) : (
                          <span className="badge badge-default" style={{ fontSize: '0.7rem', padding: '2px 7px' }}>
                            <User size={12} style={{ display: 'inline', marginRight: 2 }} /> 成員
                          </span>
                        )}
                      </div>
                    </div>

                    {data.myRole === 'admin' && member.role !== 'admin' && (
                      <button
                        className="btn btn-ghost btn-sm"
                        style={{ color: 'var(--color-danger)', flexShrink: 0 }}
                        onClick={() => handleRemoveMember(member)}
                        title="移出家庭群組"
                      >
                        <Trash2 size={16} />
                        <span className="text-xs">移除</span>
                      </button>
                    )}
                  </div>

                  <div className="family-member-meta text-xs">
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
                      <Mail size={12} style={{ flexShrink: 0 }} />
                      <span>{member.email}</span>
                    </span>
                    <span className="meta-sep">•</span>
                    <span>加入時間：{formatLocalDate(member.joined_at)}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* 邀請碼 Modal */}
      {showInviteModal && (
        <Modal title="邀請家庭群組成員加入" onClose={() => setShowInviteModal(false)}>
          <div style={{ textAlign: 'center', padding: '10px 0' }}>
            <p className="text-sm" style={{ color: 'var(--text-muted)', marginBottom: 16 }}>
              請將以下邀請碼分享給你的家人，對方登入網站後至「家庭協同」輸入即可加入家庭帳本：
            </p>

            <div style={{
              background: 'var(--bg-surface-2)',
              border: '2px dashed var(--color-primary)',
              borderRadius: 'var(--radius-lg)',
              padding: '16px 20px',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexWrap: 'wrap',
              maxWidth: '100%',
              gap: 14,
              marginBottom: 16
            }}>
              <span style={{ fontSize: '1.8rem', fontWeight: 800, letterSpacing: 4, color: 'var(--color-primary-dark)' }}>
                {inviteCode}
              </span>
              <button className="btn btn-primary btn-sm" onClick={handleCopyCode}>
                {copied ? <Check size={16} /> : <Copy size={16} />}
                <span>{copied ? '已複製！' : '複製'}</span>
              </button>
            </div>

            <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
              此邀請碼有效期限至：{inviteExpires ? new Date(inviteExpires).toLocaleString('zh-TW') : '7 天後'}
            </div>
          </div>
        </Modal>
      )}

      {/* 共同基金雙向報銷沖帳 Modal */}
      {reimburseModalTarget && (
        <Modal
          maxWidth={720}
          onClose={() => setReimburseModalTarget(null)}
          title={isReturnMode
            ? `由 ${reimburseModalTarget.user_name} 繳回公帳款項至共同基金`
            : `從共同基金撥款報銷給 ${reimburseModalTarget.user_name}`}
        >
          <form onSubmit={handleReimburseSubmit}>
            {reimburseError && <div className="alert alert-danger" style={{ marginBottom: 14 }}>{reimburseError}</div>}

            <div style={{
              background: isReturnMode ? 'rgba(245, 158, 11, 0.12)' : 'rgba(59, 130, 246, 0.12)',
              border: isReturnMode ? '1px solid rgba(245, 158, 11, 0.35)' : '1px solid rgba(59, 130, 246, 0.3)',
              borderRadius: 8,
              padding: '10px 14px',
              marginBottom: 16,
              fontSize: '0.85rem',
              color: isReturnMode ? 'var(--color-amber-text)' : 'var(--color-blue-text)'
            }}>
              <Lightbulb size={15} style={{ display: 'inline', verticalAlign: 'middle', marginRight: 4 }} />
              {isReturnMode
                ? `目前勾選之公帳收入／退款大於代墊支出（淨額 ${formatCurrency(selectedAdvancesNet)}），已自動切換為「繳回共同基金」模式，將從個人帳戶轉回家庭共同基金並結清勾選明細。`
                : '勾選本次要報銷沖帳的代墊項目（公帳退款／收入將作為負項計入淨額），系統將自動加總並從家庭共同基金撥入個人帳戶，結清之項目將從待報銷清單中移出！'}
            </div>

            {/* 待報銷代墊明細勾選清單（依墊付帳戶分組、支援單筆與整戶勾選） */}
            <div className="form-group" style={{ marginBottom: 18 }}>
              <div className="flex items-center justify-between" style={{ marginBottom: 8, flexWrap: 'wrap', gap: 6 }}>
                <label className="form-label" style={{ margin: 0, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Receipt size={16} color="var(--color-primary)" />
                  <span>勾選本次要結清的代墊明細 (共 {(reimburseModalTarget.advance_items || []).length} 筆)</span>
                </label>
                {(reimburseModalTarget.advance_items || []).length > 0 && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    style={{ padding: '2px 8px', fontSize: '0.8rem' }}
                    onClick={toggleSelectAllAdvances}
                  >
                    {selectedAdvanceIds.length === (reimburseModalTarget.advance_items || []).length ? '取消全選' : '全選'}
                  </button>
                )}
              </div>

              {(reimburseModalTarget.advance_items || []).length === 0 ? (
                <div className="text-xs text-secondary" style={{ padding: '10px 12px', background: 'var(--bg-surface-2)', borderRadius: 8 }}>
                  查無待報銷之代墊明細
                </div>
              ) : (() => {
                const groupedAdvances = (reimburseModalTarget.advance_items || []).reduce((acc: Record<string, { account_type: string; items: any[] }>, it: any) => {
                  const accName = it.account_name || '個人帳戶';
                  if (!acc[accName]) {
                    acc[accName] = { account_type: it.account_type || 'other', items: [] };
                  }
                  acc[accName].items.push(it);
                  return acc;
                }, {} as Record<string, { account_type: string; items: any[] }>);

                const accNames = Object.keys(groupedAdvances);

                return (
                  <div style={{
                    maxHeight: 'min(320px, 42vh)',
                    overflowY: 'auto',
                    border: '1px solid var(--border-color)',
                    borderRadius: 8,
                    background: 'var(--bg-surface-2)',
                    padding: '8px'
                  }}>
                    {accNames.map(accName => {
                      const group = groupedAdvances[accName];
                      const groupIds = group.items.map((it: any) => it.id);
                      const isAllGroupSelected = groupIds.length > 0 && groupIds.every((id: string) => selectedAdvanceIds.includes(id));
                      const isSomeGroupSelected = groupIds.some((id: string) => selectedAdvanceIds.includes(id));
                      const groupSubtotal = group.items.reduce((s: number, it: any) => s + (it.type === 'income' ? -it.amount : it.amount), 0);

                      return (
                        <div
                          key={accName}
                          style={{
                            marginBottom: 10,
                            border: '1px solid var(--border-color)',
                            borderRadius: 8,
                            background: 'var(--bg-surface)',
                            overflow: 'hidden'
                          }}
                        >
                          {/* 帳戶分組標題列 */}
                          <div
                            style={{
                              padding: '8px 10px',
                              background: 'var(--bg-surface-2)',
                              borderBottom: '1px solid var(--border-color)',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 8,
                              flexWrap: 'wrap'
                            }}
                          >
                            <div
                              onClick={() => toggleSelectAccount(accName)}
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                gap: 8,
                                cursor: 'pointer',
                                userSelect: 'none'
                              }}
                            >
                              <input
                                type="checkbox"
                                checked={isAllGroupSelected}
                                ref={el => {
                                  if (el) el.indeterminate = isSomeGroupSelected && !isAllGroupSelected;
                                }}
                                onChange={() => {}}
                                style={{ cursor: 'pointer', accentColor: 'var(--color-success)', flexShrink: 0 }}
                              />
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                                {group.account_type === 'credit_card' ? (
                                  <CreditCard size={15} color="var(--color-primary)" />
                                ) : (
                                  <Wallet size={15} color="var(--color-primary)" />
                                )}
                                <strong style={{ fontSize: '0.88rem' }}>{accName}</strong>
                              </span>
                              <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                                ({group.items.length} 筆 · 小計 {formatCurrency(groupSubtotal)})
                              </span>
                            </div>

                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              style={{ padding: '2px 8px', fontSize: '0.75rem', height: '24px' }}
                              onClick={(e) => {
                                e.stopPropagation();
                                selectOnlyAccount(accName);
                              }}
                            >
                              僅選此帳戶
                            </button>
                          </div>

                          {/* 帳戶內明細清單 */}
                          <div style={{ padding: '4px 6px' }}>
                            {group.items.map((it: any) => {
                              const isChecked = selectedAdvanceIds.includes(it.id);
                              return (
                                <div
                                  key={it.id}
                                  onClick={() => toggleSelectAdvance(it.id)}
                                  style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'space-between',
                                    padding: '7px 10px',
                                    borderRadius: 6,
                                    cursor: 'pointer',
                                    marginBottom: 2,
                                    background: isChecked ? 'rgba(85, 197, 149, 0.12)' : 'transparent',
                                    border: isChecked ? '1px solid rgba(85, 197, 149, 0.4)' : '1px solid transparent',
                                    transition: 'all 0.15s ease'
                                  }}
                                >
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                                    <input
                                      type="checkbox"
                                      checked={isChecked}
                                      onChange={() => {}}
                                      style={{ cursor: 'pointer', accentColor: 'var(--color-success)', flexShrink: 0 }}
                                    />
                                    <div style={{ fontSize: '0.82rem', minWidth: 0 }}>
                                      <div style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                        <span>{it.category}</span>
                                        {it.type === 'income' && (
                                          <span className="badge" style={{ background: 'rgba(16, 185, 129, 0.15)', color: 'var(--color-success)', fontSize: '0.68rem', padding: '1px 5px' }}>
                                            公帳退款
                                          </span>
                                        )}
                                        {it.note && <span className="text-muted" style={{ fontWeight: 400 }}>· {it.note}</span>}
                                      </div>
                                      <div className="text-xs text-secondary" style={{ marginTop: 2, display: 'flex', alignItems: 'center', gap: 6 }}>
                                        <span>{it.date}</span>
                                        {it.account_type === 'credit_card' && (
                                          <span
                                            className="badge"
                                            style={{
                                              fontSize: '0.65rem',
                                              padding: '0px 4px',
                                              background: it.is_billed === 1
                                                ? 'rgba(99, 102, 241, 0.15)'
                                                : 'rgba(245, 158, 11, 0.15)',
                                              color: it.is_billed === 1
                                                ? 'var(--color-indigo-text)'
                                                : 'var(--color-amber-text)',
                                              fontWeight: 600,
                                              border: `1px solid ${it.is_billed === 1 ? 'rgba(99, 102, 241, 0.3)' : 'rgba(245, 158, 11, 0.3)'}`,
                                            }}
                                          >
                                            {it.defer_to_next_statement === 1 ? '延至下期' : it.is_billed === 1 ? '已出帳' : '未出帳'}
                                          </span>
                                        )}
                                      </div>
                                    </div>
                                  </div>
                                  <div style={{
                                    fontWeight: 700,
                                    fontSize: '0.9rem',
                                    color: it.type === 'income' ? 'var(--color-success)' : 'var(--color-danger)',
                                    whiteSpace: 'nowrap',
                                    marginLeft: 8
                                  }}>
                                    {it.type === 'income' ? '-' : ''}{formatCurrency(it.amount)}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                );
              })()}
              <div className="text-xs flex items-center justify-between" style={{ marginTop: 6, color: 'var(--text-secondary)', flexWrap: 'wrap', gap: 6 }}>
                <span>已勾選：<strong>{selectedAdvanceIds.length}</strong> 筆</span>
                <span>
                  勾選項目合計：
                  <strong style={{
                    color: isReturnMode ? 'var(--color-amber-text)' : 'var(--color-success)',
                    fontSize: '0.95rem',
                    marginLeft: 4
                  }}>
                    {formatCurrency(selectedAdvancesNet)}
                  </strong>
                  {isReturnMode && (
                    <span style={{ marginLeft: 6, color: 'var(--color-amber-text)', fontWeight: 600 }}>
                      （應繳回共同基金 {formatCurrency(Math.abs(selectedAdvancesNet))}）
                    </span>
                  )}
                  {isZeroNet && (
                    <span style={{ marginLeft: 6, color: 'var(--text-secondary)' }}>
                      （正負剛好相抵，可直接點「已額外處理」移出）
                    </span>
                  )}
                </span>
              </div>
              <div
                style={{
                  marginTop: 10,
                  padding: '8px 12px',
                  borderRadius: 8,
                  background: 'var(--bg-surface-2)',
                  border: '1px dashed var(--border-color)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: 8,
                }}
              >
                <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                  若勾選項目已於場外結清或透過「繳家庭代墊」還款，可直接移出清單（不動支共同基金扣款）：
                </span>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  style={{
                    padding: '4px 10px',
                    fontSize: '0.8rem',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    color: 'var(--color-indigo-text)',
                    borderColor: 'rgba(99, 102, 241, 0.35)',
                    background: 'rgba(99, 102, 241, 0.1)',
                  }}
                  disabled={selectedAdvanceIds.length === 0 || markingSettled || reimbursing}
                  onClick={handleMarkSettledInModal}
                >
                  <CheckCircle2 size={14} />
                  <span>{markingSettled ? '移出處理中...' : `已額外處理・移出清單 (${selectedAdvanceIds.length} 筆)`}</span>
                </button>
              </div>
            </div>

            {isReturnBlockedByOwner && (
              <div className="alert alert-danger" style={{ marginBottom: 14, fontSize: '0.84rem' }}>
                反向繳回共同基金將從 {reimburseModalTarget.user_name} 的個人私帳帳戶扣款，依私帳主權規範僅限 {reimburseModalTarget.user_name} 本人操作（或使用「已額外處理・移出清單」）。
              </div>
            )}

            {isReturnMode ? (
              <>
                <div className="form-group">
                  <label className="form-label">繳回扣款帳戶 ({reimburseModalTarget.user_name} 的個人帳戶/皮夾)</label>
                  <select
                    className="input"
                    value={reimburseForm.to_account_id}
                    onChange={e => setReimburseForm(p => ({ ...p, to_account_id: e.target.value }))}
                    required
                  >
                    <option value="" disabled>-- 請選擇扣款個人帳戶 --</option>
                    {(reimburseModalTarget.receiving_accounts || []).map((a: any) => (
                      <option key={a.id} value={a.id}>
                        {a.type === 'cash' ? '現金' : '銀行'} - {a.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="form-group">
                  <label className="form-label">收款公帳 (家庭共同基金)</label>
                  <select
                    className="input"
                    value={reimburseForm.from_account_id}
                    onChange={e => setReimburseForm(p => ({ ...p, from_account_id: e.target.value }))}
                    required
                  >
                    <option value="" disabled>-- 請選擇家庭共同基金帳戶 --</option>
                    {jointAccounts.map(j => (
                      <option key={j.id} value={j.id}>
                        {j.name} (目前家庭共同基金餘額: {formatCurrency(j.balance)})
                      </option>
                    ))}
                  </select>
                </div>
              </>
            ) : (
              <>
                <div className="form-group">
                  <label className="form-label">撥款公帳 (家庭共同基金)</label>
                  <select
                    className="input"
                    value={reimburseForm.from_account_id}
                    onChange={e => setReimburseForm(p => ({ ...p, from_account_id: e.target.value }))}
                    required
                  >
                    <option value="" disabled>-- 請選擇家庭共同基金帳戶 --</option>
                    {jointAccounts.map(j => (
                      <option key={j.id} value={j.id}>
                        {j.name} (目前家庭共同基金餘額: {formatCurrency(j.balance)})
                      </option>
                    ))}
                  </select>
                </div>

                <div className="form-group">
                  <label className="form-label">撥入收款帳戶 ({reimburseModalTarget.user_name} 的個人帳戶/皮夾)</label>
                  <select
                    className="input"
                    value={reimburseForm.to_account_id}
                    onChange={e => setReimburseForm(p => ({ ...p, to_account_id: e.target.value }))}
                    required
                  >
                    <option value="" disabled>-- 請選擇收款個人帳戶 --</option>
                    {(reimburseModalTarget.receiving_accounts || []).map((a: any) => (
                      <option key={a.id} value={a.id}>
                        {a.type === 'cash' ? '現金' : '銀行'} - {a.name}
                      </option>
                    ))}
                  </select>
                </div>
              </>
            )}

            <div className="grid grid-2 gap-sm">
              <div className="form-group">
                <label className="form-label">{isReturnMode ? '繳回金額 (NT$)' : '報銷金額 (NT$)'}</label>
                <input
                  type="number"
                  step="any"
                  min="1"
                  className="input"
                  value={reimburseForm.amount}
                  onChange={e => setReimburseForm(p => ({ ...p, amount: e.target.value }))}
                  required
                />
              </div>
              <div className="form-group">
                <label className="form-label">{isReturnMode ? '繳回日期' : '撥款日期'}</label>
                <input
                  type="date"
                  className="input"
                  value={reimburseForm.date}
                  onChange={e => setReimburseForm(p => ({ ...p, date: e.target.value }))}
                  required
                />
              </div>
            </div>

            <div className="form-group">
              <label className="form-label">備註</label>
              <input
                type="text"
                className="input"
                value={reimburseForm.note}
                onChange={e => setReimburseForm(p => ({ ...p, note: e.target.value }))}
              />
            </div>

            <div className="reimb-modal-footer">
              <button type="button" className="btn btn-secondary" onClick={() => setReimburseModalTarget(null)}>
                取消
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={selectedAdvanceIds.length === 0 || markingSettled || reimbursing}
                onClick={handleMarkSettledInModal}
                style={{
                  color: 'var(--color-indigo-text)',
                  borderColor: 'rgba(99, 102, 241, 0.35)',
                }}
              >
                {markingSettled ? '移出處理中...' : '已額外處理 (僅移出清單)'}
              </button>
              <button
                type="submit"
                className="btn btn-primary reimb-submit-btn"
                disabled={reimbursing || markingSettled || isZeroNet || isReturnBlockedByOwner}
              >
                {reimbursing
                  ? (isReturnMode ? '繳回處理中...' : '撥款報銷中...')
                  : (isReturnMode ? '確認繳回共同基金' : '確認撥款沖帳')}
              </button>
            </div>
          </form>
        </Modal>
      )}

      {/* 編輯報銷紀錄 Modal (ADR 0031) */}
      {editingReimb && (
        <Modal
          title={`編輯【${editingReimb.userName}】的報銷紀錄`}
          onClose={() => setEditingReimb(null)}
        >
          {editingReimbError && (
            <div style={{ background: 'rgba(255,107,107,0.1)', border: '1px solid var(--color-danger)', borderRadius: 8, padding: '8px 12px', marginBottom: 14, color: 'var(--color-danger)', fontSize: '0.85rem' }}>
              {editingReimbError}
            </div>
          )}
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
            修改金額或日期將自動同步家庭共同基金支出與成員收款帳戶存入金額。
            若金額低於已結清代墊明細合計，系統將提示先解除部分項目報銷。
          </div>
          <form onSubmit={handleSaveEditReimb} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div className="input-group">
              <label className="input-label">報銷金額 (NT$)</label>
              <input
                className="input"
                type="number"
                step="1"
                min="1"
                required
                autoFocus
                value={editingReimb.amount}
                onChange={e => setEditingReimb(p => p ? ({ ...p, amount: e.target.value }) : null)}
              />
            </div>
            <div className="input-group">
              <label className="input-label">撥款日期</label>
              <input
                className="input"
                type="date"
                required
                value={editingReimb.date}
                onChange={e => setEditingReimb(p => p ? ({ ...p, date: e.target.value }) : null)}
              />
            </div>
            <div className="input-group">
              <label className="input-label">說明備註</label>
              <input
                className="input"
                type="text"
                value={editingReimb.note}
                placeholder="例如 撥款報銷代墊款"
                onChange={e => setEditingReimb(p => p ? ({ ...p, note: e.target.value }) : null)}
              />
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, marginTop: 10 }}>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setEditingReimb(null)}
                disabled={editingReimbLoading}
              >
                取消
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={editingReimbLoading}
              >
                {editingReimbLoading ? '儲存中...' : '儲存修改'}
              </button>
            </div>
          </form>
        </Modal>
      )}

    </div>
  )
}