import { useState } from 'react';
import { ChevronDown, ChevronUp, Plus, Settings2, Zap } from 'lucide-react';
import type { QuickEntryPreset } from '../api/client';
import { formatCurrency } from './utils';

interface QuickPresetChipsProps {
  presets: QuickEntryPreset[];
  activePresetId?: string | null;
  onSelect: (preset: QuickEntryPreset) => void;
  onManage: () => void;
  emptyLabel?: string;
  collapsible?: boolean;
  defaultCollapsed?: boolean;
}

export default function QuickPresetChips({
  presets,
  activePresetId,
  onSelect,
  onManage,
  emptyLabel = '尚未設定常用記帳選項',
  collapsible = false,
  defaultCollapsed = false,
}: QuickPresetChipsProps) {
  const [collapsed, setCollapsed] = useState(Boolean(collapsible && defaultCollapsed));
  const isCollapsed = collapsible && collapsed;

  return (
    <div
      style={{
        background: 'var(--bg-surface-2)',
        border: '1px solid var(--border-color)',
        borderRadius: 'var(--radius-md, 10px)',
        padding: '10px 12px',
      }}
    >
      <div
        className="flex items-center justify-between gap-xs"
        style={{ marginBottom: !isCollapsed && presets.length > 0 ? 8 : 0 }}
      >
        {collapsible ? (
          <button
            type="button"
            aria-expanded={!isCollapsed}
            onClick={() => setCollapsed(prev => !prev)}
            style={{
              background: 'transparent',
              border: 'none',
              padding: 0,
              cursor: 'pointer',
              fontSize: '0.8rem',
              fontWeight: 600,
              color: 'var(--text-secondary)',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
            }}
          >
            <Zap size={14} color="var(--color-primary)" />
            <span>常用記帳選項</span>
            <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)', fontWeight: 500 }}>
              ({presets.length})
            </span>
            {isCollapsed ? (
              <ChevronDown size={15} color="var(--text-muted)" />
            ) : (
              <ChevronUp size={15} color="var(--text-muted)" />
            )}
          </button>
        ) : (
          <span
            style={{
              fontSize: '0.8rem',
              fontWeight: 600,
              color: 'var(--text-secondary)',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
            }}
          >
            <Zap size={14} color="var(--color-primary)" />
            <span>常用記帳選項</span>
          </span>
        )}
        <button
          type="button"
          className="btn btn-secondary"
          style={{ padding: '3px 9px', fontSize: '0.75rem', display: 'inline-flex', alignItems: 'center', gap: 4 }}
          onClick={onManage}
        >
          {presets.length > 0 ? (
            <>
              <Settings2 size={13} />
              <span>管理常用</span>
            </>
          ) : (
            <>
              <Plus size={13} />
              <span>設定常用</span>
            </>
          )}
        </button>
      </div>

      {!isCollapsed && (
        presets.length === 0 ? (
          <div className="text-xs text-muted" style={{ marginTop: 4 }}>
            {emptyLabel}
          </div>
        ) : (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {presets.map((preset) => {
              const isActive = activePresetId === preset.id;
              const isIncome = preset.type === 'income';
              const accentColor = isIncome ? 'var(--color-success)' : 'var(--color-danger)';
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => onSelect(preset)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    padding: '5px 10px',
                    borderRadius: 999,
                    fontSize: '0.8rem',
                    fontWeight: 500,
                    cursor: 'pointer',
                    border: isActive
                      ? `1.5px solid ${accentColor}`
                      : '1px solid var(--border-color)',
                    background: isActive
                      ? isIncome
                        ? 'rgba(85, 197, 149, 0.14)'
                        : 'rgba(255, 107, 107, 0.14)'
                      : 'var(--bg-surface)',
                    color: 'var(--text-primary)',
                    transition: 'all 0.15s ease',
                  }}
                  title={`${isIncome ? '收入' : '支出'} · ${preset.category}${preset.account_name ? ` · ${preset.account_name}` : ''}`}
                >
                  <span
                    style={{
                      width: 7,
                      height: 7,
                      borderRadius: '50%',
                      background: accentColor,
                      flexShrink: 0,
                    }}
                  />
                  <span>{preset.name}</span>
                  {preset.amount != null && (
                    <span style={{ color: accentColor, fontWeight: 600, fontSize: '0.76rem' }}>
                      {isIncome ? '+' : ''}{formatCurrency(preset.amount)}
                    </span>
                  )}
                  <span
                    style={{
                      fontSize: '0.68rem',
                      color: 'var(--text-muted)',
                      background: 'var(--bg-surface-2)',
                      padding: '0 5px',
                      borderRadius: 4,
                    }}
                  >
                    {preset.is_shared === 1 ? '公' : '私'}
                  </span>
                </button>
              );
            })}
          </div>
        )
      )}
    </div>
  );
}
