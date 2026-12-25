import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  buildTransactionsFilterUrl,
  parseTransactionsFilterParams,
} from '../src/components/statementCycle';

describe('Transactions URL initial filter (#271)', () => {
  it('builds a /transactions link carrying account and date range', () => {
    expect(buildTransactionsFilterUrl({ account_id: 'acc-1', from: '2026-12-16', to: '2027-01-15' }))
      .toBe('/transactions?account_id=acc-1&from=2026-12-16&to=2027-01-15');
  });

  it('omits empty parts and falls back to bare path', () => {
    expect(buildTransactionsFilterUrl({})).toBe('/transactions');
    expect(buildTransactionsFilterUrl({ account_id: 'acc-1' })).toBe('/transactions?account_id=acc-1');
  });

  it('round-trips through the parser including include_prior_deferred and cycle_statement_date (#279)', () => {
    const url = buildTransactionsFilterUrl({ account_id: 'a b/c', from: '2026-11-16', to: '2026-12-15' });
    const parsed = parseTransactionsFilterParams(new URLSearchParams(url.split('?')[1]));
    expect(parsed).toEqual({ account_id: 'a b/c', from: '2026-11-16', to: '2026-12-15' });

    const priorUrl = buildTransactionsFilterUrl({
      account_id: 'card-1',
      from: '2026-11-16',
      to: '2026-12-15',
      include_prior_deferred: true,
      cycle_statement_date: '2026-12-15',
    });
    expect(priorUrl).toBe('/transactions?account_id=card-1&from=2026-11-16&to=2026-12-15&include_prior_deferred=1&cycle_statement_date=2026-12-15');
    expect(parseTransactionsFilterParams(new URLSearchParams(priorUrl.split('?')[1]))).toEqual({
      account_id: 'card-1',
      from: '2026-11-16',
      to: '2026-12-15',
      include_prior_deferred: true,
      cycle_statement_date: '2026-12-15',
    });
  });

  it('ignores invalid dates and empty account ids', () => {
    const parsed = parseTransactionsFilterParams(
      new URLSearchParams('account_id=&from=2026-13-01&to=not-a-date'),
    );
    expect(parsed).toEqual({});
  });

  it('drops the range when from is after to', () => {
    const parsed = parseTransactionsFilterParams(new URLSearchParams('from=2026-12-20&to=2026-12-01'));
    expect(parsed).toEqual({});
  });

  it('Transactions page consumes URL params and guards accountFilter reset until accounts load', () => {
    const txPage = readFileSync(resolve(__dirname, '../src/pages/Transactions.tsx'), 'utf8');
    expect(txPage).toContain('useSearchParams');
    expect(txPage).toContain('parseTransactionsFilterParams');
    expect(txPage).toContain('if (!hasLoadedContextRef.current) return');
    const modal = readFileSync(resolve(__dirname, '../src/components/AccountStatementModal.tsx'), 'utf8');
    expect(modal).toContain('buildTransactionsFilterUrl');
  });
});
