import { useState } from 'react';
import { ArrowDown, ArrowUp, Edit2, Home, Lock, Plus, Trash2, Zap } from 'lucide-react';
import Modal from './Modal';
import {
  quickPresetsApi,
  type Account,
  type QuickEntryPreset,
} from '../api/client';
import { CATEGORIES, formatCurrency } from './utils';
import {
  applySharedFlagChange,
  filterAccountsForSharedFlag,
  JOINT_ACCOUNT_PERSONAL_GUARD_MSG,
} from '../api/jointAccountGuard';

interface QuickPresetsManagerModalProps {
  presets: QuickEntryPreset[];
  accounts: Account[];
  onClose: () => void;
  onChanged: (nextPresets: QuickEntryPreset[]) => void;
}

const emptyForm = {
  name: '',
  type: 'expense' as 'expense' | 'income',
  category: '餐飲',
  amount: '',
  note: '',
  is_shared: 1,
  account_id: '',
};

export default function QuickPresetsManagerModal({
  presets,
  accounts,
  onClose,
  onChanged,
}: QuickPresetsManagerModalProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState(emptyForm);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState('');

  const resetForm = () => {
    setEditingId(null);
    setForm(emptyForm);
    setError('');
  };

  const startEdit = (preset: QuickEntryPreset) => {
    setEditingId(preset.id);
    setError('');
    setForm({
      name: preset.name,
      type: preset.type,
      category: preset.category,
      amount: preset.amount != null ? String(preset.amount) : '',
      note: preset.note || '',
      is_shared: preset.is_shared === 1 ? 1 : 0,
      account_id: preset.account_id || '',
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = form.name.trim();
    if (!trimmedName) {
      setError('請填寫常用選項名稱');
      return;
    }

    let parsedAmount: number | null = null;
    if (form.amount.trim() !== '') {
      const n = Number(form.amount);
      if (!Number.isFinite(n) || n <= 0) {
        setError('預設金額必須為大於 0 的數字，或留空');
        return;
      }
      parsedAmount = n;
    }

    setSaving(true);
    setError('');
    try {
      const payload = {
        name: trimmedName,
        type: form.type,
        category: form.category,
        amount: parsedAmount,
        note: form.note.trim(),
        is_shared: form.is_shared,
        account_id: form.account_id || null,
      };
      if (editingId) {
        const updated = await quickPresetsApi.update(editingId, payload);
        onChanged(presets.map(p => (p.id === editingId ? updated : p)));
      } else {
        const created = await quickPresetsApi.create(payload);
        onChanged([...presets, created]);
      }
      resetForm();
    } catch (err: any) {
      setError(err?.message || '儲存失敗，請稍後再試');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    setBusyId(id);
    setError('');
    try {
      await quickPresetsApi.delete(id);
      if (editingId === id) resetForm();
      onChanged(presets.filter(p => p.id !== id));
    } catch (err: any) {
      setError(err?.message || '刪除失敗');
    } finally {
      setBusyId(null);
    }
  };

  const handleMove = async (index: number, direction: -1 | 1) => {
    const targetIndex = index + direction;
    if (targetIndex < 0 || targetIndex >= presets.length) return;
    const next = [...presets];
    const [moved] = next.splice(index, 1);
    next.splice(targetIndex, 0, moved);
    onChanged(next);
    try {
      await quickPresetsApi.reorder(next.map(p => p.id));
    } catch (err: any) {
      setError(err?.message || '調整排序失敗');
      onChanged(presets);
    }
  };

  const allowedAccounts = filterAccountsForSharedFlag(accounts, form.is_shared);

  return (
    <Modal title="管理常用記帳選項" onClose={onClose}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        {error && (
          <div
            style={{
              background: 'rgba(255,107,107,0.1)',
              border: '1px solid var(--color-danger)',
              borderRadius: 8,
              padding: '8px 12px',
              color: 'var(--color-danger)',
              fontSize: '0.85rem',
            }}
          >
            {error}
          </div>
        )}

        {/* 新增 / 編輯表單 */}
        <form
          onSubmit={handleSubmit}
          style={{
            background: 'var(--bg-surface-2)',
            border: '1px solid var(--border-color)',
            borderRadius: 10,
            padding: 12,
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <div className="flex items-center justify-between">
            <span style={{ fontWeight: 600, fontSize: '0.9rem', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <Zap size={15} color="var(--color-primary)" />
              <span>{editingId ? '編輯常用選項' : '新增常用選項'}</span>
            </span>
            {editingId && (
              <button type="button" className="btn btn-secondary" style={{ padding: '2px 8px', fontSize: '0.75rem' }} onClick={resetForm}>
                取消編輯
              </button>
            )}
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <button
              type="button"
              className={`btn ${form.is_shared === 1 ? 'btn-primary' : 'btn-secondary'}`}
              style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5, padding: '7px 10px', fontSize: '0.85rem' }}
              onClick={() => {
                setError('');
                setForm(p => ({ ...p, is_shared: 1 }));
              }}
            >
              <Home size={14} />
              <span>公帳</span>
            </button>
            <button
              type="button"
              className={`btn ${form.is_shared === 0 ? 'btn-primary' : 'btn-secondary'}`}
              style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 5, padding: '7px 10px', fontSize: '0.85rem' }}
              onClick={() => {
                const { nextForm, clearedJointAccount } = applySharedFlagChange(form, 0, accounts);
                setForm(nextForm);
                setError(clearedJointAccount ? JOINT_ACCOUNT_PERSONAL_GUARD_MSG : '');
              }}
            >
              <Lock size={14} />
              <span>私帳</span>
            </button>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <button
              type="button"
              className={`btn ${form.type === 'expense' ? 'btn-danger' : 'btn-secondary'}`}
              style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '7px 10px', fontSize: '0.85rem' }}
              onClick={() => setForm(p => ({ ...p, type: 'expense', category: CATEGORIES.expense[0] }))}
            >
              支出
            </button>
            <button
              type="button"
              className={`btn ${form.type === 'income' ? 'btn-primary' : 'btn-secondary'}`}
              style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '7px 10px', fontSize: '0.85rem', ...(form.type === 'income' ? { background: 'var(--color-success)' } : {}) }}
              onClick={() => setForm(p => ({ ...p, type: 'income', category: CATEGORIES.income[0] }))}
            >
              收入
            </button>
          </div>

          <div className="input-group" style={{ margin: 0 }}>
            <label className="input-label">選項名稱</label>
            <input
              className="input"
              type="text"
              placeholder="例如 早餐咖啡、超市採買、加油"
              required
              value={form.name}
              onChange={e => setForm(p => ({ ...p, name: e.target.value }))}
            />
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <div className="input-group" style={{ margin: 0 }}>
              <label className="input-label">分類</label>
              <select
                className="input"
                value={form.category}
                onChange={e => setForm(p => ({ ...p, category: e.target.value }))}
              >
                {CATEGORIES[form.type].map(cat => (
                  <option key={cat} value={cat}>{cat}</option>
                ))}
              </select>
            </div>
            <div className="input-group" style={{ margin: 0 }}>
              <label className="input-label">預設金額 (選填)</label>
              <input
                className="input"
                type="number"
                step="1"
                min="1"
                placeholder="留空每次輸入"
                value={form.amount}
                onChange={e => setForm(p => ({ ...p, amount: e.target.value }))}
              />
            </div>
          </div>

          <div className="input-group" style={{ margin: 0 }}>
            <label className="input-label">常用扣款 / 存入帳戶 (選填)</label>
            <select
              className="input"
              value={form.account_id}
              onChange={e => setForm(p => ({ ...p, account_id: e.target.value }))}
            >
              <option value="">-- 不綁定帳戶（每次手動選） --</option>
              {allowedAccounts.map(acc => (
                <option key={acc.id} value={acc.id}>
                  {acc.type === 'cash' ? '現金' : acc.type === 'bank' ? '銀行存款帳戶' : '信用卡'} - {acc.name} ({acc.is_joint === 1 ? '公帳' : '私帳'})
                </option>
              ))}
            </select>
          </div>

          <div className="input-group" style={{ margin: 0 }}>
            <label className="input-label">預設備註 (選填，留空帶入選項名稱)</label>
            <input
              className="input"
              type="text"
              placeholder="例如 7-11 中杯美式"
              value={form.note}
              onChange={e => setForm(p => ({ ...p, note: e.target.value }))}
            />
          </div>

          <button type="submit" className="btn btn-primary btn-full" disabled={saving}>
            <Plus size={15} />
            <span>{saving ? '儲存中...' : editingId ? '儲存修改' : '加入常用選項'}</span>
          </button>
        </form>

        {/* 既有清單 */}
        <div>
          <div style={{ fontSize: '0.82rem', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 8 }}>
            我的常用選項（{presets.length} 項，僅本人可見）
          </div>
          {presets.length === 0 ? (
            <div className="text-sm text-muted" style={{ textAlign: 'center', padding: '16px 0' }}>
              尚未建立任何常用記帳選項，請從上方表單新增。
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 280, overflowY: 'auto' }}>
              {presets.map((preset, index) => (
                <div
                  key={preset.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    padding: '8px 10px',
                    borderRadius: 8,
                    border: editingId === preset.id ? '1.5px solid var(--color-primary)' : '1px solid var(--border-color)',
                    background: 'var(--bg-surface)',
                  }}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <span
                        className={`badge ${preset.type === 'income' ? 'badge-income' : 'badge-expense'}`}
                        style={{ fontSize: '0.7rem', padding: '1px 6px' }}
                      >
                        {preset.type === 'income' ? '收入' : '支出'}
                      </span>
                      <span style={{ fontWeight: 600, fontSize: '0.9rem' }}>{preset.name}</span>
                      <span className="badge" style={{ fontSize: '0.7rem', padding: '1px 6px' }}>
                        {preset.is_shared === 1 ? '公帳' : '私帳'}
                      </span>
                    </div>
                    <div className="text-xs text-muted" style={{ marginTop: 3 }}>
                      {preset.category}
                      {' · '}
                      {preset.amount != null ? formatCurrency(preset.amount) : '金額每次輸入'}
                      {' · '}
                      {preset.account_name ? `帳戶：${preset.account_name}` : '不綁定帳戶'}
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      style={{ padding: '4px 6px' }}
                      disabled={index === 0}
                      title="上移"
                      onClick={() => handleMove(index, -1)}
                    >
                      <ArrowUp size={13} />
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      style={{ padding: '4px 6px' }}
                      disabled={index === presets.length - 1}
                      title="下移"
                      onClick={() => handleMove(index, 1)}
                    >
                      <ArrowDown size={13} />
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      style={{ padding: '4px 6px' }}
                      title="編輯"
                      onClick={() => startEdit(preset)}
                    >
                      <Edit2 size={13} />
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      style={{ padding: '4px 6px', color: 'var(--color-danger)' }}
                      disabled={busyId === preset.id}
                      title="刪除"
                      onClick={() => handleDelete(preset.id)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
