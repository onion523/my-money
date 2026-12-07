import type { Account, QuickEntryPreset, QuickEntryPresetPayload } from '../api/client';
import { filterAccountsForSharedFlag } from '../api/jointAccountGuard';

export interface QuickEntryPresetApplication {
  type: 'expense' | 'income';
  category: string;
  is_shared: number;
  note: string;
  amount: string;
  account_id: string;
  shouldFocusAmount: boolean;
}

export function filterQuickPresetsByScope(
  presets: QuickEntryPreset[],
  scope: 'all' | 'household' | 'personal'
): QuickEntryPreset[] {
  if (scope === 'household') {
    return presets.filter(p => p.is_shared === 1);
  }
  if (scope === 'personal') {
    return presets.filter(p => p.is_shared === 0);
  }
  return presets;
}

/**
 * 套用使用者主動點選之常用記帳選項 (ADR-0049)：
 * - 帶入 type、category、is_shared、note（留空時以名稱代入）
 * - amount 有值時帶入，留空時清空並回傳 shouldFocusAmount = true
 * - account_id 僅在「該帳戶存在於符合公私帳規則之可用帳戶清單中」時帶入，否則維持空字串防呆降級
 */
export function applyQuickEntryPreset({
  preset,
  availableAccounts,
}: {
  preset: QuickEntryPreset;
  availableAccounts: Account[];
}): QuickEntryPresetApplication {
  const isShared = preset.is_shared === 1 ? 1 : 0;
  const allowedAccounts = filterAccountsForSharedFlag(availableAccounts, isShared);
  const validAccountId =
    preset.account_id && allowedAccounts.some(a => a.id === preset.account_id)
      ? preset.account_id
      : '';

  const hasAmount = preset.amount !== null && preset.amount !== undefined && Number.isFinite(Number(preset.amount)) && Number(preset.amount) > 0;

  return {
    type: preset.type,
    category: preset.category,
    is_shared: isShared,
    note: (preset.note || '').trim() || preset.name,
    amount: hasAmount ? String(preset.amount) : '',
    account_id: validAccountId,
    shouldFocusAmount: !hasAmount,
  };
}

export function buildQuickPresetPayloadFromForm(form: {
  type: 'expense' | 'income';
  category: string;
  amount: string;
  note: string;
  is_shared: number;
  account_id: string;
}): QuickEntryPresetPayload {
  const trimmedNote = form.note.trim();
  const parsedAmount = Number(form.amount);
  return {
    name: trimmedNote || form.category,
    type: form.type,
    category: form.category,
    amount: Number.isFinite(parsedAmount) && parsedAmount > 0 ? parsedAmount : null,
    note: trimmedNote,
    is_shared: form.is_shared === 1 ? 1 : 0,
    account_id: form.account_id || null,
  };
}
