import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Account, QuickEntryPreset } from '../src/api/client';
import {
  applyQuickEntryPreset,
  buildQuickPresetPayloadFromForm,
  filterQuickPresetsByScope,
} from '../src/components/quickEntryPreset';

const accounts: Account[] = [
  { id: 'cash-personal', user_id: 'u1', name: '現金錢包', type: 'cash', balance: 1000, unbilled: 0, color: '#000', is_joint: 0, created_at: '' },
  { id: 'bank-joint', user_id: 'u1', name: '家庭公基金', type: 'bank', balance: 20000, unbilled: 0, color: '#000', is_joint: 1, created_at: '' },
];

const presets: QuickEntryPreset[] = [
  {
    id: 'p1',
    user_id: 'u1',
    name: '早餐咖啡',
    type: 'expense',
    category: '餐飲',
    amount: 65,
    note: '超商美式',
    is_shared: 0,
    account_id: 'cash-personal',
    account_name: '現金錢包',
    sort_order: 0,
    created_at: '',
  },
  {
    id: 'p2',
    user_id: 'u1',
    name: '超市採買',
    type: 'expense',
    category: '日用品',
    amount: null,
    note: '',
    is_shared: 1,
    account_id: 'bank-joint',
    account_name: '家庭公基金',
    sort_order: 1,
    created_at: '',
  },
  {
    id: 'p3',
    user_id: 'u1',
    name: '被刪帳戶的選項',
    type: 'income',
    category: '獎金',
    amount: 500,
    note: '',
    is_shared: 0,
    account_id: 'deleted-acc',
    account_name: null,
    sort_order: 2,
    created_at: '',
  },
  {
    id: 'p4',
    user_id: 'u1',
    name: '私帳誤綁公帳帳戶',
    type: 'expense',
    category: '娛樂',
    amount: 300,
    note: '',
    is_shared: 0,
    account_id: 'bank-joint',
    account_name: '家庭公基金',
    sort_order: 3,
    created_at: '',
  },
];

describe('quickEntryPreset (ADR-0049)', () => {
  it('filters presets by dashboard scope (all / household / personal)', () => {
    expect(filterQuickPresetsByScope(presets, 'all').map(p => p.id)).toEqual(['p1', 'p2', 'p3', 'p4']);
    expect(filterQuickPresetsByScope(presets, 'household').map(p => p.id)).toEqual(['p2']);
    expect(filterQuickPresetsByScope(presets, 'personal').map(p => p.id)).toEqual(['p1', 'p3', 'p4']);
  });

  it('applies fixed-amount preset with bound account and explicit note', () => {
    const applied = applyQuickEntryPreset({ preset: presets[0], availableAccounts: accounts });
    expect(applied).toEqual({
      type: 'expense',
      category: '餐飲',
      is_shared: 0,
      note: '超商美式',
      amount: '65',
      account_id: 'cash-personal',
      shouldFocusAmount: false,
    });
  });

  it('falls back note to preset name and requests amount focus when amount is null', () => {
    const applied = applyQuickEntryPreset({ preset: presets[1], availableAccounts: accounts });
    expect(applied).toEqual({
      type: 'expense',
      category: '日用品',
      is_shared: 1,
      note: '超市採買',
      amount: '',
      account_id: 'bank-joint',
      shouldFocusAmount: true,
    });
  });

  it('gracefully degrades deleted or disallowed joint account to empty string (explicit account guard)', () => {
    const deletedApplied = applyQuickEntryPreset({ preset: presets[2], availableAccounts: accounts });
    expect(deletedApplied.type).toBe('income');
    expect(deletedApplied.account_id).toBe('');

    const guardApplied = applyQuickEntryPreset({ preset: presets[3], availableAccounts: accounts });
    expect(guardApplied.account_id).toBe('');
  });

  it('builds create payload from transaction form (uses note as name, falls back to category)', () => {
    expect(
      buildQuickPresetPayloadFromForm({
        type: 'expense',
        category: '餐飲',
        amount: '120',
        note: '午餐便當',
        is_shared: 1,
        account_id: 'bank-joint',
      })
    ).toEqual({
      name: '午餐便當',
      type: 'expense',
      category: '餐飲',
      amount: 120,
      note: '午餐便當',
      is_shared: 1,
      account_id: 'bank-joint',
    });

    expect(
      buildQuickPresetPayloadFromForm({
        type: 'expense',
        category: '交通',
        amount: '',
        note: '   ',
        is_shared: 0,
        account_id: '',
      })
    ).toEqual({
      name: '交通',
      type: 'expense',
      category: '交通',
      amount: null,
      note: '',
      is_shared: 0,
      account_id: null,
    });
  });

  it('defaults Dashboard quick preset bar to collapsed without localStorage persistence and centers expense/income buttons in manager modal', () => {
    const readWebFile = (relPath: string) =>
      readFileSync(resolve(process.cwd(), relPath), 'utf8');

    const chipsTsx = readWebFile('src/components/QuickPresetChips.tsx');
    const dashboardTsx = readWebFile('src/pages/Dashboard.tsx');
    const managerTsx = readWebFile('src/components/QuickPresetsManagerModal.tsx');

    // QuickPresetChips supports collapsible + defaultCollapsed without localStorage
    expect(chipsTsx).toContain('collapsible = false');
    expect(chipsTsx).toContain('defaultCollapsed = false');
    expect(chipsTsx).toContain('aria-expanded={!isCollapsed}');
    expect(chipsTsx).not.toContain('localStorage');

    // Dashboard main quick preset bar sets collapsible + defaultCollapsed; modal bar stays expanded
    expect(dashboardTsx).toMatch(/<QuickPresetChips[\s\S]*?collapsible[\s\S]*?defaultCollapsed[\s\S]*?presets=\{filterQuickPresetsByScope/);
    expect(dashboardTsx).toMatch(/\{\/\* 常用記帳選項快捷套用 \(ADR-0049\) \*\/\}\s*<QuickPresetChips\s+presets=\{quickPresets\}/);

    // QuickPresetsManagerModal centers both 支出 and 收入 buttons
    expect(managerTsx).toMatch(/form\.type === 'expense'[\s\S]{0,160}justifyContent:\s*'center'[\s\S]{0,200}支出/);
    expect(managerTsx).toMatch(/form\.type === 'income'[\s\S]{0,160}justifyContent:\s*'center'[\s\S]{0,260}收入/);
  });
});
