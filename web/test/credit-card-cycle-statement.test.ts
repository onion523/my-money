import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getCycleRange, summarizeCardCycle } from '../src/components/statementCycle';

describe('Credit card cycle statement helpers (#272)', () => {
  describe('getCycleRange', () => {
    it('returns the in-progress cycle after statement day across year boundary', () => {
      expect(getCycleRange(15, 0, '2026-12-20')).toEqual({
        from: '2026-12-16',
        to: '2027-01-15',
        isCurrent: true,
        isCalendarFallback: false,
      });
    });

    it('includes statement day itself in the cycle ending on that day', () => {
      expect(getCycleRange(15, 0, '2026-12-15')).toEqual({
        from: '2026-11-16',
        to: '2026-12-15',
        isCurrent: true,
        isCalendarFallback: false,
      });
    });

    it('returns the cycle ending this month when before statement day', () => {
      expect(getCycleRange(15, 0, '2026-12-10')).toEqual({
        from: '2026-11-16',
        to: '2026-12-15',
        isCurrent: true,
        isCalendarFallback: false,
      });
    });

    it('steps backward cleanly with negative offsets and clamps positive offsets to 0', () => {
      expect(getCycleRange(15, -1, '2026-12-20')).toEqual({
        from: '2026-11-16',
        to: '2026-12-15',
        isCurrent: false,
        isCalendarFallback: false,
      });
      expect(getCycleRange(15, -2, '2026-12-20')).toEqual({
        from: '2026-10-16',
        to: '2026-11-15',
        isCurrent: false,
        isCalendarFallback: false,
      });
      expect(getCycleRange(15, 3, '2026-12-20')).toEqual({
        from: '2026-12-16',
        to: '2027-01-15',
        isCurrent: true,
        isCalendarFallback: false,
      });
    });

    it('clamps statement day 31 to month end in February without skipping days', () => {
      expect(getCycleRange(31, 0, '2026-02-28')).toEqual({
        from: '2026-02-01',
        to: '2026-02-28',
        isCurrent: true,
        isCalendarFallback: false,
      });
      expect(getCycleRange(31, 0, '2026-03-01')).toEqual({
        from: '2026-03-01',
        to: '2026-03-31',
        isCurrent: true,
        isCalendarFallback: false,
      });
    });

    it('falls back to calendar month when statement day is missing', () => {
      expect(getCycleRange(null, 0, '2026-12-20')).toEqual({
        from: '2026-12-01',
        to: '2026-12-31',
        isCurrent: true,
        isCalendarFallback: true,
      });
      expect(getCycleRange(undefined, -1, '2026-01-10')).toEqual({
        from: '2025-12-01',
        to: '2025-12-31',
        isCurrent: false,
        isCalendarFallback: true,
      });
    });
  });

  describe('summarizeCardCycle', () => {
    it('splits spend, refund, and repayment and computes net = spend - refund', () => {
      const summary = summarizeCardCycle([
        { type: 'expense', category: '餐飲', amount: 1200 },
        { type: 'expense', category: '購物', amount: 800 },
        { type: 'income', category: '購物', amount: 300 },
        { type: 'income', category: '信用卡還款', amount: 5000 },
      ]);
      expect(summary).toEqual({
        spend: 2000,
        spendCount: 2,
        refund: 300,
        refundCount: 1,
        net: 1700,
        repayment: 5000,
        repaymentCount: 1,
        priorDeferredCount: 0,
        priorDeferredNet: 0,
        deferredOutCount: 0,
        deferredOutNet: 0,
      });
    });

    it('includes prior-cycle deferred items and excludes current-cycle deferred-out items (#279)', () => {
      const summary = summarizeCardCycle(
        [
          { type: 'expense', category: '餐飲', amount: 800, date: '2026-11-20', defer_to_next_statement: 1, is_billed: 0 },
          { type: 'expense', category: '購物', amount: 1500, date: '2026-12-18', defer_to_next_statement: 0, is_billed: 0 },
          { type: 'expense', category: '旅遊', amount: 3000, date: '2026-12-20', defer_to_next_statement: 1, is_billed: 0 },
          { type: 'income', category: '購物', amount: 200, date: '2026-12-21', defer_to_next_statement: 0, is_billed: 0 },
        ],
        '2026-12-16',
      );
      expect(summary).toEqual({
        spend: 2300,
        spendCount: 2,
        refund: 200,
        refundCount: 1,
        net: 2100,
        repayment: 0,
        repaymentCount: 0,
        priorDeferredCount: 1,
        priorDeferredNet: 800,
        deferredOutCount: 1,
        deferredOutNet: 3000,
      });
    });

    it('handles empty list', () => {
      expect(summarizeCardCycle([])).toEqual({
        spend: 0,
        spendCount: 0,
        refund: 0,
        refundCount: 0,
        net: 0,
        repayment: 0,
        repaymentCount: 0,
        priorDeferredCount: 0,
        priorDeferredNet: 0,
        deferredOutCount: 0,
        deferredOutNet: 0,
      });
    });
  });

  describe('Accounts.tsx button placement & privacy boundary', () => {
    it('renders the 本期明細 button outside the canOperateCard guard', () => {
      const accountsSrc = readFileSync(resolve(__dirname, '../src/pages/Accounts.tsx'), 'utf8');
      const idxBtn = accountsSrc.indexOf('本期明細');
      expect(idxBtn).toBeGreaterThan(-1);
      // Look at the window around the unbilled header actions
      const unbilledIdx = accountsSrc.indexOf("isMasked ? '未出帳公帳代墊' : '未出帳（累計消費）'");
      expect(unbilledIdx).toBeGreaterThan(-1);
      const snippet = accountsSrc.slice(unbilledIdx, unbilledIdx + 1200);
      expect(snippet).toContain('本期明細');
      // Verify the button is NOT inside the {canOperateCard(card) && ( ... )} block
      const canOperateStart = snippet.indexOf('{canOperateCard(card) && (');
      const btnPos = snippet.indexOf('本期明細');
      expect(canOperateStart).toBeGreaterThan(-1);
      expect(btnPos).toBeGreaterThan(-1);
      // Either button comes before canOperateCard or after canOperateCard's closing )}
      const isBeforeGuard = btnPos < canOperateStart;
      const closingOfGuard = snippet.indexOf(')}', snippet.indexOf('出帳作業'));
      const isAfterGuard = closingOfGuard > -1 && btnPos > closingOfGuard;
      expect(isBeforeGuard || isAfterGuard).toBe(true);
    });
  });
});
