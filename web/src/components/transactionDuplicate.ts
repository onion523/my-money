import type { Account, Transaction } from '../api/client';
import { applySharedFlagChange } from '../api/jointAccountGuard';

export const SYSTEM_TRANSFER_CATEGORIES = [
  '信用卡還款',
  '內部轉帳',
  'ATM提款',
  '公帳代墊報銷',
] as const;

export function canDuplicateTransaction(tx: Pick<Transaction, 'category'>): boolean {
  return !(SYSTEM_TRANSFER_CATEGORIES as readonly string[]).includes(tx.category);
}

export interface DuplicateTransactionForm {
  account_id: string;
  type: 'expense' | 'income';
  category: string;
  amount: string;
  note: string;
  date: string;
  is_shared: number;
  defer_to_next_statement: number;
}

export function buildDuplicateTransactionForm(
  tx: Transaction,
  availableAccounts: Account[],
  todayStr: string
): DuplicateTransactionForm {
  const isShared = tx.is_shared !== undefined ? tx.is_shared : 1;
  const hasAccessToAccount = availableAccounts.some((acc) => acc.id === tx.account_id);
  const baseForm: DuplicateTransactionForm = {
    account_id: hasAccessToAccount ? tx.account_id : '',
    type: tx.type,
    category: tx.category,
    amount: String(tx.amount),
    note: tx.note || '',
    date: todayStr,
    is_shared: isShared,
    defer_to_next_statement: 0,
  };

  if (isShared === 0 && baseForm.account_id) {
    const { nextForm } = applySharedFlagChange(baseForm, 0, availableAccounts);
    return nextForm;
  }
  return baseForm;
}
