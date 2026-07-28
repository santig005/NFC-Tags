import { describe, it, expect } from 'vitest';
import { evaluateReminders } from './reminders.js';
import { generateWindows } from './windows/generate.js';
import { toInstant, DAY_MS } from './time.js';
import { TZ_NO_DST, gym, materialise } from './__fixtures__/habits.js';
import type { Habit, HabitWindow } from './types.js';

const DATE = '2026-07-28';
const MONDAY = '2026-07-27';
const at = (time: string, date = DATE): number => toInstant(date, time, TZ_NO_DST);

/**
 * The shape the optional daily habits take: something worth doing, with no
 * particular hour, that should produce one gentle nudge in the evening if it
 * has not happened yet.
 */
const reading: Habit = {
  id: 'habit-reading',
  key: 'reading',
  type: 'deadline',
  unit: 'minutes',
  schedule: { kind: 'deadline', opens_at: '06:00', due_at: '23:59' },
  reminders: { at: ['20:00'], offsets_minutes: [], max_per_window: 1 },
};

function windowsFor(habit: Habit, localDate = DATE): HabitWindow[] {
  return materialise(generateWindows({ habit, localDate, timezone: TZ_NO_DST }), habit);
}

const evaluate = (habit: Habit, windows: HabitWindow[], now: number, extra = {}) =>
  evaluateReminders({ habit, windows, now, timezone: TZ_NO_DST, today: DATE, ...extra });

describe('absolute reminder times', () => {
  it('stays silent all day until the configured hour', () => {
    const windows = windowsFor(reading);
    expect(evaluate(reading, windows, at('09:00'))).toBeNull();
    expect(evaluate(reading, windows, at('19:59'))).toBeNull();
  });

  it('nudges exactly at the configured hour', () => {
    const reminder = evaluate(reading, windowsFor(reading), at('20:00'));
    expect(reminder).toMatchObject({ habit_key: 'reading', offset_minutes: null });
  });

  it('reads as a heads-up, not as overdue, when the deadline is still ahead', () => {
    expect(evaluate(reading, windowsFor(reading), at('20:00'))?.reason).toBe('due_soon');
  });

  it('says nothing once it has been done', () => {
    const windows = windowsFor(reading).map((window) => ({
      ...window,
      status: 'satisfied' as const,
    }));
    expect(evaluate(reading, windows, at('20:00'))).toBeNull();
  });

  it('does not repeat after the nudge has gone out', () => {
    const windows = windowsFor(reading).map((window) => ({ ...window, reminders_sent: 1 }));
    expect(evaluate(reading, windows, at('20:30'))).toBeNull();
  });

  it('walks several times in order', () => {
    const habit: Habit = {
      ...reading,
      reminders: { at: ['20:00', '22:00'], offsets_minutes: [], max_per_window: 2 },
    };

    expect(evaluate(habit, windowsFor(habit), at('20:00'))).not.toBeNull();
    const afterFirst = windowsFor(habit).map((window) => ({ ...window, reminders_sent: 1 }));
    expect(evaluate(habit, afterFirst, at('20:30'))).toBeNull();
    expect(evaluate(habit, afterFirst, at('22:00'))).not.toBeNull();
  });

  it('sorts configured times regardless of the order they were written', () => {
    const habit: Habit = {
      ...reading,
      reminders: { at: ['22:00', '20:00'], offsets_minutes: [], max_per_window: 2 },
    };
    expect(evaluate(habit, windowsFor(habit), at('20:00'))).not.toBeNull();
  });

  it('still respects quiet hours', () => {
    const reminder = evaluate(reading, windowsFor(reading), at('20:00'), {
      quietHours: { from: '19:00', to: '07:00' },
    });
    expect(reminder).toBeNull();
  });
});

describe('quota anchoring', () => {
  it('uses the configured time to plan the day ahead', () => {
    // "Tell me at 05:30 so I know today is a gym day."
    const habit: Habit = {
      ...gym,
      reminders: { at: ['05:30'], offsets_minutes: [], max_per_day: 1 },
    };
    const windows = materialise(
      generateWindows({ habit, localDate: MONDAY, timezone: TZ_NO_DST }),
      habit,
    );

    const evaluateAt = (time: string) =>
      evaluateReminders({
        habit,
        windows,
        now: at(time, MONDAY),
        timezone: TZ_NO_DST,
        today: MONDAY,
        lastNudgeAt: at(time, MONDAY) - 5 * DAY_MS,
      });

    expect(evaluateAt('05:00')).toBeNull();
    expect(evaluateAt('05:30')).toMatchObject({ reason: 'quota_pace' });
    // The default 18:00 anchor no longer applies once a time is configured.
    expect(evaluateAt('18:00')).toBeNull();
  });
});
