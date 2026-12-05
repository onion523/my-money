import { describe, expect, it } from 'vitest';
import { applySharedFlagChange, filterAccountsForSharedFlag } from '../src/api/jointAccountGuard';

describe('jointAccountGuard (#260)', () => {
  const accounts = [
    { id: 'joint-bank', name: '共同基金', is_joint: 1 },
    { id: 'joint-card', name: '家庭卡', is_joint: 1 },
    { id: 'personal-bank', name: '個人活存', is_joint: 0 },
    { id: 'personal-cash', name: '個人現金', is_joint: 0 },
  ];

  it('hides all joint accounts when is_shared = 0 and shows all when is_shared = 1', () => {
    expect(filterAccountsForSharedFlag(accounts, 0).map(a => a.id)).toEqual(['personal-bank', 'personal-cash']);
    expect(filterAccountsForSharedFlag(accounts, 1).map(a => a.id)).toEqual([
      'joint-bank',
      'joint-card',
      'personal-bank',
      'personal-cash',
    ]);
  });

  it('clears selected joint account when switching to personal (explicit account selection)', () => {
    const result = applySharedFlagChange({ is_shared: 1, account_id: 'joint-bank' }, 0, accounts);
    expect(result.clearedJointAccount).toBe(true);
    expect(result.nextForm).toEqual({ is_shared: 0, account_id: '' });
  });

  it('keeps selected personal account when switching to personal', () => {
    const result = applySharedFlagChange({ is_shared: 1, account_id: 'personal-bank' }, 0, accounts);
    expect(result.clearedJointAccount).toBe(false);
    expect(result.nextForm).toEqual({ is_shared: 0, account_id: 'personal-bank' });
  });
});
