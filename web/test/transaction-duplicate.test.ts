import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Account, Transaction } from '../src/api/client';
import {
  buildDuplicateTransactionForm,
  canDuplicateTransaction,
  SYSTEM_TRANSFER_CATEGORIES,
} from '../src/components/transactionDuplicate';

const accounts: Account[] = [
  { id: 'acc-personal', user_id: 'u1', name: '薪轉戶', type: 'bank', balance: 50000, unbilled: 0, color: '#000', is_joint: 0, created_at: '' },
  { id: 'acc-joint', user_id: 'u1', name: '家庭公基金', type: 'bank', balance: 30000, unbilled: 0, color: '#000', is_joint: 1, created_at: '' },
];

const makeTx = (overrides: Partial<Transaction> = {}): Transaction => ({
  id: 'tx-1',
  user_id: 'u1',
  account_id: 'acc-personal',
  type: 'expense',
  category: '餐飲',
  amount: 165,
  note: '拉麵午餐',
  date: '2026-11-20',
  is_shared: 0,
  defer_to_next_statement: 1,
  created_at: '2026-11-20 04:30:00',
  ...overrides,
});

describe('Transaction click-to-edit & duplicate helpers', () => {
  it('blocks duplication for all 4 paired system transfer categories and allows normal categories', () => {
    for (const cat of SYSTEM_TRANSFER_CATEGORIES) {
      expect(canDuplicateTransaction({ category: cat })).toBe(false);
    }
    expect(canDuplicateTransaction({ category: '餐飲' })).toBe(true);
    expect(canDuplicateTransaction({ category: '薪資' })).toBe(true);
  });

  it('pre-fills new transaction form with today date, reset defer flag, and original accessible account', () => {
    const form = buildDuplicateTransactionForm(makeTx(), accounts, '2026-12-19');
    expect(form).toEqual({
      account_id: 'acc-personal',
      type: 'expense',
      category: '餐飲',
      amount: '165',
      note: '拉麵午餐',
      date: '2026-12-19',
      is_shared: 0,
      defer_to_next_statement: 0,
    });
  });

  it('clears account_id when original account is inaccessible (e.g. partner personal card) or violates personal joint-account guard', () => {
    const partnerCardTx = makeTx({ account_id: 'partner-private-card', is_shared: 1 });
    expect(buildDuplicateTransactionForm(partnerCardTx, accounts, '2026-12-19').account_id).toBe('');

    const personalOnJointTx = makeTx({ account_id: 'acc-joint', is_shared: 0 });
    expect(buildDuplicateTransactionForm(personalOnJointTx, accounts, '2026-12-19').account_id).toBe('');
  });

  it('wires full-card click-to-edit on Transactions.tsx, removes redundant edit button, and provides dual copy entry points', () => {
    const rowSrc = readFileSync(resolve(__dirname, '../src/components/TransactionRow.tsx'), 'utf8');
    const txPageSrc = readFileSync(resolve(__dirname, '../src/pages/Transactions.tsx'), 'utf8');

    expect(rowSrc).toContain('tx-item--clickable');
    expect(rowSrc).toContain('onClick={(e) => e.stopPropagation()}');

    expect(txPageSrc).toContain('onClick={editable ? () => handleOpenEdit(tx) : undefined}');
    expect(txPageSrc).toContain('handleOpenDuplicate(tx)');
    expect(txPageSrc).toContain('handleOpenDuplicate(editingTx)');
    expect(txPageSrc).toContain('複製為新收支');
    expect(txPageSrc).not.toContain('<Edit2 ');
  });
});
