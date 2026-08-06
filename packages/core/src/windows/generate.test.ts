import { describe, it, expect } from 'vitest';
import { generateWindows, previousWindowDate } from './generate.js';
import { toInstant, MINUTE_MS } from '../time.js';
import {
  TZ_NO_DST,
  TZ_WITH_DST,
  bedsheets,
  caffeine,
  gym,
  hydration,
  medication,
  windDown,
} from '../__fixtures__/habits.js';
import type { Habit } from '../types.js';

const DATE = '2026-07-28'; // a Tuesday
const at = (time: string): number => toInstant(DATE, time, TZ_NO_DST);

describe('distributed schedules', () => {
  it('splits the goal into evenly spaced windows', () => {
    const windows = generateWindows({ habit: hydration, localDate: DATE, timezone: TZ_NO_DST });

    expect(windows).toHaveLength(5);
    expect(windows.map((w) => w.expected_value)).toEqual([500, 500, 500, 500, 500]);
    expect(windows.map((w) => w.due_at)).toEqual([
      at('09:36'),
      at('12:12'),
      at('14:48'),
      at('17:24'),
      at('20:00'),
    ]);
    expect(windows[0]?.opens_at).toBe(at('07:00'));
  });

  it('leaves no gaps between consecutive windows', () => {
    const windows = generateWindows({ habit: hydration, localDate: DATE, timezone: TZ_NO_DST });
    for (let i = 1; i < windows.length; i += 1) {
      expect(windows[i]?.opens_at).toBe(windows[i - 1]?.due_at);
    }
  });

  it('puts the remainder in the last window so expectations sum to the target', () => {
    const habit: Habit = { ...hydration, target_value: 2200 };
    const windows = generateWindows({ habit, localDate: DATE, timezone: TZ_NO_DST });

    expect(windows).toHaveLength(5);
    expect(windows.at(-1)?.expected_value).toBe(200);
    const total = windows.reduce((sum, w) => sum + (w.expected_value ?? 0), 0);
    expect(total).toBe(2200);
  });

  it('resolves a "wake" start against the supplied wake time', () => {
    const habit: Habit = {
      ...hydration,
      schedule: { kind: 'distributed', start: 'wake', end: '20:00' },
    };
    const windows = generateWindows({
      habit,
      localDate: DATE,
      timezone: TZ_NO_DST,
      wakeTime: '09:00',
    });
    expect(windows[0]?.opens_at).toBe(at('09:00'));
  });

  it('falls back to a single window when there is no step to divide by', () => {
    const habit: Habit = { ...hydration, step_value: null };
    const windows = generateWindows({ habit, localDate: DATE, timezone: TZ_NO_DST });
    expect(windows).toHaveLength(1);
    expect(windows[0]?.expected_value).toBe(2500);
  });

  it('absorbs a daylight saving transition instead of drifting', () => {
    // 2026-03-08 is 23 hours long in New York; the window boundaries must still
    // land on the intended wall-clock times.
    const windows = generateWindows({
      habit: hydration,
      localDate: '2026-03-08',
      timezone: TZ_WITH_DST,
    });
    expect(windows[0]?.opens_at).toBe(toInstant('2026-03-08', '07:00', TZ_WITH_DST));
    expect(windows.at(-1)?.due_at).toBe(toInstant('2026-03-08', '20:00', TZ_WITH_DST));
  });
});

describe('deadline schedules', () => {
  it('produces one window', () => {
    const windows = generateWindows({ habit: windDown, localDate: DATE, timezone: TZ_NO_DST });
    expect(windows).toEqual([
      {
        index: 0,
        local_date: DATE,
        opens_at: at('20:00'),
        due_at: at('21:30'),
        expected_value: null,
      },
    ]);
  });

  it('rolls a deadline past midnight into the next day', () => {
    const habit: Habit = {
      ...windDown,
      schedule: { kind: 'deadline', opens_at: '22:00', due_at: '01:00' },
    };
    const windows = generateWindows({ habit, localDate: DATE, timezone: TZ_NO_DST });
    expect(windows[0]?.due_at).toBe(toInstant('2026-07-29', '01:00', TZ_NO_DST));
    expect(windows[0]?.due_at).toBeGreaterThan(windows[0]!.opens_at);
  });
});

describe('fixed-time schedules', () => {
  it('creates one window per time, ordered, each expiring after the grace period', () => {
    const windows = generateWindows({ habit: medication, localDate: DATE, timezone: TZ_NO_DST });

    expect(windows).toHaveLength(2);
    expect(windows[0]?.opens_at).toBe(at('08:00'));
    expect(windows[0]?.due_at).toBe(at('08:00') + 60 * MINUTE_MS);
    expect(windows[1]?.opens_at).toBe(at('20:00'));
    expect(windows.map((w) => w.expected_value)).toEqual([1, 1]);
  });

  it('sorts times regardless of how they were configured', () => {
    const habit: Habit = {
      ...medication,
      schedule: { kind: 'fixed_times', times: ['20:00', '08:00'], grace_minutes: 30 },
    };
    const windows = generateWindows({ habit, localDate: DATE, timezone: TZ_NO_DST });
    expect(windows[0]?.opens_at).toBeLessThan(windows[1]!.opens_at);
  });
});

describe('limit schedules', () => {
  it('covers the whole day with the ceiling as the expectation', () => {
    const windows = generateWindows({
      habit: caffeine,
      localDate: DATE,
      timezone: TZ_NO_DST,
      dayStart: '04:00',
    });
    expect(windows).toHaveLength(1);
    expect(windows[0]?.expected_value).toBe(2);
    expect(windows[0]?.opens_at).toBe(at('04:00'));
    expect(windows[0]?.due_at).toBe(toInstant('2026-07-29', '04:00', TZ_NO_DST));
  });
});

describe('periodic schedules', () => {
  it('is due when it has never been completed', () => {
    const windows = generateWindows({ habit: bedsheets, localDate: DATE, timezone: TZ_NO_DST });
    expect(windows).toHaveLength(1);
    expect(windows[0]?.opens_at).toBe(at('10:00'));
  });

  it('stays silent until the interval has elapsed', () => {
    const windows = generateWindows({
      habit: bedsheets,
      localDate: DATE,
      timezone: TZ_NO_DST,
      lastCompletedDate: '2026-07-25',
    });
    expect(windows).toEqual([]);
  });

  it('comes due once the interval has elapsed, and stays due after', () => {
    const onTime = generateWindows({
      habit: bedsheets,
      localDate: DATE,
      timezone: TZ_NO_DST,
      lastCompletedDate: '2026-07-21',
    });
    const overdue = generateWindows({
      habit: bedsheets,
      localDate: DATE,
      timezone: TZ_NO_DST,
      lastCompletedDate: '2026-07-10',
    });
    expect(onTime).toHaveLength(1);
    expect(overdue).toHaveLength(1);
  });

  it('never lets a later completion decide an earlier day', () => {
    // The shape of goals-that-evolve §5.1. The anchor is meant to be the last
    // completion *before* the day being generated; a caller that hands over the
    // globally latest one hands over a future date for every day but the last.
    //
    // Silence is what made it invisible: `daysBetween` goes negative, which is
    // shorter than any interval, so the day reports the habit as not applicable
    // — indistinguishable from the legitimate "not due yet", and a real event
    // logged that day has no window to land in.
    const windows = generateWindows({
      habit: bedsheets,
      localDate: DATE,
      timezone: TZ_NO_DST,
      lastCompletedDate: '2026-08-04',
    });

    expect(windows).toHaveLength(1);
  });

  it('does not erase the window of the day it was completed on', () => {
    // The same guard's other half, and the one that bites hardest: materialising
    // a past day that *was* done would otherwise generate no window for it, so
    // the completion it is named after would have nowhere to live.
    const windows = generateWindows({
      habit: bedsheets,
      localDate: DATE,
      timezone: TZ_NO_DST,
      lastCompletedDate: DATE,
    });

    expect(windows).toHaveLength(1);
  });
});

describe('applicability', () => {
  it('produces nothing on excluded weekdays', () => {
    const habit: Habit = { ...hydration, days_of_week: [6, 7] };
    expect(generateWindows({ habit, localDate: DATE, timezone: TZ_NO_DST })).toEqual([]);
  });

  it('produces nothing for an inactive habit', () => {
    const habit: Habit = { ...hydration, active: false };
    expect(generateWindows({ habit, localDate: DATE, timezone: TZ_NO_DST })).toEqual([]);
  });
});

describe('previousWindowDate', () => {
  it('steps back one day for a day-scoped habit', () => {
    expect(previousWindowDate(hydration, DATE)).toBe('2026-07-27');
  });

  it('steps back a whole week for a weekly quota', () => {
    // DATE is a Tuesday, so this week's window is filed under Monday the 27th.
    expect(previousWindowDate(gym, DATE)).toBe('2026-07-20');
  });

  it('lands on the same period from any day within it', () => {
    const week = ['2026-07-27', '2026-07-30', '2026-08-02'].map((date) =>
      previousWindowDate(gym, date),
    );
    expect(new Set(week)).toEqual(new Set(['2026-07-20']));
  });

  it('honours a week that does not start on Monday', () => {
    const habit: Habit = {
      ...gym,
      schedule: { kind: 'quota', period: 'week', target_count: 3, week_starts_on: 7 },
    };
    // With weeks starting on Sunday, DATE belongs to the week of the 26th.
    expect(previousWindowDate(habit, DATE)).toBe('2026-07-19');
  });

  it('steps back one calendar month for a monthly quota', () => {
    const habit: Habit = {
      ...gym,
      schedule: { kind: 'quota', period: 'month', target_count: 8 },
    };
    expect(previousWindowDate(habit, DATE)).toBe('2026-06-01');
    // Across a year boundary, and from a month shorter than the one before it.
    expect(previousWindowDate(habit, '2026-01-15')).toBe('2025-12-01');
    expect(previousWindowDate(habit, '2026-03-31')).toBe('2026-02-01');
  });
});
