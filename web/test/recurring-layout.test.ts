import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const readWebFile = (relPath: string) =>
  readFileSync(resolve(process.cwd(), relPath), 'utf8');

describe('Recurring page anti-cramming layered layout & 2x2 summary grid', () => {
  const recurringTsx = readWebFile('src/pages/Recurring.tsx');
  const skeletonTsx = readWebFile('src/components/Skeleton.tsx');
  const indexCss = readWebFile('src/index.css');

  it('uses dedicated 2x2 .recurring-stats-grid instead of .grid-4 on Recurring page and skeleton', () => {
    expect(recurringTsx).toContain('className="recurring-stats-grid"');
    expect(recurringTsx).not.toContain('className="grid grid-4"');

    const recurringSkeletonSection = skeletonTsx.slice(
      skeletonTsx.indexOf('export function RecurringSkeleton()'),
      skeletonTsx.indexOf('export function GoalsSkeleton()'),
    );
    expect(recurringSkeletonSection).toContain('className="recurring-stats-grid"');
    expect(recurringSkeletonSection).toContain('className="recurring-card-top"');
    expect(recurringSkeletonSection).toContain('className="recurring-card-actions"');
  });

  it('structures recurring item cards into 3 layers and extracts reserve/shortfall notices out of nowrap badges', () => {
    expect(recurringTsx).toContain('className="recurring-card-top"');
    expect(recurringTsx).toContain('className="recurring-card-badges"');
    expect(recurringTsx).toContain('className="recurring-card-notices"');
    expect(recurringTsx).toContain('recurring-card-notice--reserve');
    expect(recurringTsx).toContain('recurring-card-notice--shortfall');
    expect(recurringTsx).toContain('className="recurring-card-meta-item"');
    expect(recurringTsx).toContain('className="recurring-card-actions"');

    // Old horizontal side-by-side wrapper classes must be removed
    expect(recurringTsx).not.toContain('recurring-card-main');
    expect(recurringTsx).not.toContain('recurring-card-side');
  });

  it('defines responsive 2x2 -> 1-col stats grid, column card layout, wrappable notices, and mobile-friendly actions in CSS', () => {
    expect(indexCss).toMatch(/\.recurring-stats-grid\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/s);
    expect(indexCss).toMatch(/\.recurring-card\s*\{[^}]*flex-direction:\s*column/s);
    expect(indexCss).toMatch(/\.recurring-card-notice\s*\{[^}]*white-space:\s*normal/s);
    expect(indexCss).toMatch(/\.recurring-card-actions\s*\{[^}]*flex-wrap:\s*wrap/s);
    expect(indexCss).toMatch(/@media\s*\(max-width:\s*640px\)\s*\{[^}]*\.recurring-stats-grid\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s);
  });

  it('splits recurring reserve displays into separate 本月預留 and 不足平攤 numbers across Recurring and Dashboard', () => {
    const dashboardTsx = readWebFile('src/pages/Dashboard.tsx');

    // Recurring top stat card displays side-by-side dual big numbers
    expect(recurringTsx).toContain('className="stat-split-values"');
    expect(recurringTsx).toContain('<span className="stat-split-label">本月預留</span>');
    expect(recurringTsx).toContain('<span className="stat-split-label">不足平攤</span>');
    expect(recurringTsx).toContain('base_remaining_monthly_expense');
    expect(recurringTsx).toContain('base_remaining_monthly_share');
    expect(recurringTsx).not.toContain('含不足平攤 +');

    // Single item card splits 本月預留 and conditional 不足平攤
    expect(recurringTsx).toContain('本月預留：');
    expect(recurringTsx).toContain('不足平攤：');
    expect(recurringTsx).not.toContain('本月待預留：');

    // Dashboard disposable cash card & financial tips split 本月預留 and 不足平攤
    expect(dashboardTsx).toContain('baseRemainingMonthlyFixed');
    expect(dashboardTsx).toContain('本月預留 ');
    expect(dashboardTsx).toContain('不足平攤 ');
    expect(dashboardTsx).not.toContain('週期待預留');
    expect(dashboardTsx).not.toContain('（含追補 +');

    // CSS defines .stat-split-values
    expect(indexCss).toContain('.stat-split-values');
  });
});
