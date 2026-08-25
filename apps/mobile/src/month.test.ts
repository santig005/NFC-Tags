/**
 * The grid's shape and its bounds.
 *
 * Bounds first: they are the part with a decision behind them. The grid reaches
 * back to the earliest habit creation and never forward past today — no
 * arbitrary horizon. Further back would draw days that were never asked for
 * anything; further forward would offer to edit a day that has not happened.
 */

import { describe, expect, it } from 'vitest';
import {
  addMonths,
  boundsFor,
  canGoBack,
  canGoForward,
  lastDayOf,
  monthCells,
  rangeFor,
  weekdayOf,
} from './month';

describe('laying out a month', () => {
  it('pads the first day under its weekday', () => {
    // 2026-08-01 is a Saturday, so a Monday-first grid needs five blanks.
    const cells = monthCells('2026-08');
    expect(cells.slice(0, 5).every((cell) => cell.localDate === null)).toBe(true);
    expect(cells[5]?.localDate).toBe('2026-08-01');
  });

  it('is always whole weeks, so the grid does not change height', () => {
    // A grid that reflows as you page through it makes you re-find the day you
    // were looking at.
    for (const month of ['2026-01', '2026-02', '2026-08', '2027-02']) {
      expect(monthCells(month).length % 7).toBe(0);
    }
  });

  it('holds every day of the month and no more', () => {
    const dates = monthCells('2026-08')
      .map((cell) => cell.localDate)
      .filter((date): date is string => date !== null);

    expect(dates).toHaveLength(31);
    expect(dates[0]).toBe('2026-08-01');
    expect(dates.at(-1)).toBe('2026-08-31');
  });

  it('knows a leap February from an ordinary one', () => {
    expect(lastDayOf('2028-02')).toBe('2028-02-29');
    expect(lastDayOf('2026-02')).toBe('2026-02-28');
  });

  it('rolls December into January without a special case', () => {
    expect(lastDayOf('2026-12')).toBe('2026-12-31');
    expect(addMonths('2026-12', 1)).toBe('2027-01');
    expect(addMonths('2026-01', -1)).toBe('2025-12');
  });

  it('counts weekdays the way days_of_week does', () => {
    // ISO: Monday is 1 and Sunday is 7, not 0.
    expect(weekdayOf('2026-08-03')).toBe(1);
    expect(weekdayOf('2026-08-09')).toBe(7);
  });
});

describe('how far the grid may be walked', () => {
  it('reaches back to the first thing recorded and no further', () => {
    const bounds = boundsFor('2026-03-14', '2026-08-06');

    expect(bounds.earliest).toBe('2026-03');
    expect(canGoBack('2026-03', bounds)).toBe(false);
    expect(canGoBack('2026-04', bounds)).toBe(true);
  });

  it('never goes past the month today is in', () => {
    const bounds = boundsFor('2026-03-14', '2026-08-06');

    expect(canGoForward('2026-08', bounds)).toBe(false);
    expect(canGoForward('2026-07', bounds)).toBe(true);
  });

  it('shows this month alone when nothing has been recorded', () => {
    // Nothing to walk into. A phone that has never logged anything has no
    // history, whatever its habits claim about when they were created.
    const bounds = boundsFor(null, '2026-08-06');

    expect(bounds).toEqual({ earliest: '2026-08', latest: '2026-08' });
    expect(canGoBack('2026-08', bounds)).toBe(false);
    expect(canGoForward('2026-08', bounds)).toBe(false);
  });

  it('does not let an entry dated in the future open a month ahead', () => {
    // A clock that ran fast, or a snapshot from a machine whose clock did.
    const bounds = boundsFor('2027-01-01', '2026-08-06');
    expect(bounds.earliest).toBe('2026-08');
    expect(canGoForward('2026-08', bounds)).toBe(false);
  });
});

describe('what a month has to be computed over', () => {
  it('stops at today rather than running to the end of the month', () => {
    // Days that have not happened have nothing to roll up, and generating them
    // would materialise windows for a future nobody has lived.
    expect(rangeFor('2026-08', '2026-08-06')).toEqual({ from: '2026-08-01', to: '2026-08-06' });
  });

  it('covers a past month whole', () => {
    expect(rangeFor('2026-07', '2026-08-06')).toEqual({ from: '2026-07-01', to: '2026-07-31' });
  });
});
