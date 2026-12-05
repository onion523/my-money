export const JOINT_ACCOUNT_PERSONAL_GUARD_MSG =
  '家庭公用帳戶禁止記錄為私帳，已清空帳戶選取，請改選個人私帳帳戶或切換為公帳';

export function filterAccountsForSharedFlag<T extends { id: string; is_joint?: number }>(
  accounts: T[],
  isShared: number
): T[] {
  if (isShared === 0) {
    return accounts.filter(a => Number(a.is_joint) !== 1);
  }
  return accounts;
}

export function applySharedFlagChange<T extends { is_shared: number; account_id: string }>(
  form: T,
  nextIsShared: number,
  accounts: Array<{ id: string; is_joint?: number }>
): { nextForm: T; clearedJointAccount: boolean } {
  if (nextIsShared === 0 && form.account_id) {
    const selected = accounts.find(a => a.id === form.account_id);
    if (selected && Number(selected.is_joint) === 1) {
      return {
        nextForm: { ...form, is_shared: 0, account_id: '' },
        clearedJointAccount: true,
      };
    }
  }
  return {
    nextForm: { ...form, is_shared: nextIsShared },
    clearedJointAccount: false,
  };
}
