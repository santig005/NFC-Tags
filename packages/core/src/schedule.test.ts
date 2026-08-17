/**
 * Planning reminders instead of asking about them.
 *
 * The server can poll; a phone cannot. Its process is dead most of the day, so
 * what survives is an alarm registered with the system — which means every
 * decision has to be made once, ahead of time, and be right without anything
 * being awake at the moment it fires.
 */

import { describe, expect, it } from 'vitest';
import { hydration, materialise, TZ_NO_DST, windDown } from './__fixtures__/habits.js';
import { planReminders } from './schedule.js';
import { toInstant } from './time.js';
import type { Habit, HabitWindow } from './types.js';
import { generateWindows } from './windows/generate.js';

const DATE = '2026-07-28';
const at = (time: string, date = DATE): number => toInstant(date, time, TZ_NO_DST);

const withReminders = (habit: Habit, reminders: Habit['reminders']): Habit => ({
  ...habit,
  reminders,
});

function windowsOf(habit: Habit, localDate = DATE): HabitWindow[] {
  return materialise(generateWindows({ habit, localDate, timezone: TZ_NO_DST }), habit);
}

const plan = (habit: Habit, now: number, over: Record<string, unknown> = {}) =>
  planReminders({
    habit,
    windows: windowsOf(habit),
    now,
    timezone: TZ_NO_DST,
    localDate: DATE,
    today: DATE,
    ...over,
  } as never);

describe('planning a day', () => {
  it('puts an alarm at each configured wall-clock time', () => {
    const habit = withReminders(windDown, { at: ['20:00', '21:00'], offsets_minutes: [0] });
    const planned = plan(habit, at('08:00'));

    expect(planned.map((entry) => entry.at)).toEqual([at('20:00'), at('21:00')]);
  });

  it('measures an offset from the deadline, before or after it', () => {
    const habit = withReminders(windDown, { offsets_minutes: [-15, 30] });
    const planned = plan(habit, at('08:00'));

    // wind-down is due at 21:30.
    expect(planned.map((entry) => entry.at)).toEqual([at('21:15'), at('22:00')]);
    expect(planned.map((entry) => entry.reason)).toEqual(['due_soon', 'overdue']);
  });

  it('never plans anything already in the past', () => {
    // An alarm registered for a moment that has gone fires immediately, which is
    // the worst possible reading of "remind me at 20:00".
    const habit = withReminders(windDown, { at: ['20:00', '21:00'], offsets_minutes: [0] });
    const planned = plan(habit, at('20:30'));

    expect(planned.map((entry) => entry.at)).toEqual([at('21:00')]);
  });

  it('plans nothing for a day that is not the one happening now', () => {
    // editing-a-past-day §5's second hazard. Rebuilding last Tuesday must never
    // schedule anything, and this is the only layer that knows what a future
    // instant is — so it is the layer that has to refuse.
    const habit = withReminders(windDown, { at: ['20:00'], offsets_minutes: [0] });
    const planned = plan(habit, at('08:00'), { today: '2026-07-29' });

    expect(planned).toEqual([]);
  });

  it('says nothing for a habit with no reminders configured', () => {
    expect(plan(windDown, at('08:00'))).toEqual([]);
  });

  it('says nothing for a paused habit', () => {
    const habit = withReminders(
      { ...windDown, active: false },
      { at: ['20:00'], offsets_minutes: [0] },
    );
    expect(plan(habit, at('08:00'))).toEqual([]);
  });
});

describe('what it refuses to plan', () => {
  it('skips a window that is already settled', () => {
    const habit = withReminders(hydration, { offsets_minutes: [0] });
    const windows = windowsOf(habit).map((window, index) =>
      index === 0 ? { ...window, status: 'satisfied' as const } : window,
    );

    const planned = planReminders({
      habit,
      windows,
      now: at('06:00'),
      timezone: TZ_NO_DST,
      localDate: DATE,
      today: DATE,
    });

    expect(planned.some((entry) => entry.window_id === windows[0]!.id)).toBe(false);
  });

  it('drops a nudge that lands in quiet hours rather than moving it', () => {
    // Deferring it to the end of quiet hours turns "you have not had water" into
    // a notification at seven in the morning about yesterday, which is how an
    // app's notifications get turned off entirely.
    const habit = withReminders(windDown, { at: ['23:00'], offsets_minutes: [0] });

    const planned = planReminders({
      habit,
      windows: windowsOf(habit),
      now: at('08:00'),
      timezone: TZ_NO_DST,
      localDate: DATE,
      today: DATE,
      quietHours: { from: '22:30', to: '06:30' },
    });

    expect(planned).toEqual([]);
  });

  it('understands a quiet window that wraps midnight', () => {
    // 22:30 to 06:30 is two spans, not one. Treating it as one would make every
    // hour of the day quiet, or none of them.
    const habit = withReminders(windDown, { at: ['21:00'], offsets_minutes: [0] });

    const planned = planReminders({
      habit,
      windows: windowsOf(habit),
      now: at('08:00'),
      timezone: TZ_NO_DST,
      localDate: DATE,
      today: DATE,
      quietHours: { from: '22:30', to: '06:30' },
    });

    expect(planned).toHaveLength(1);
  });

  it('caps the day where the config asks, in time order', () => {
    // Applied to the plan rather than counted as they fire, because nothing will
    // be awake to count.
    const habit = withReminders(hydration, { offsets_minutes: [0], max_per_day: 2 });
    const planned = plan(habit, at('06:00'));

    expect(planned).toHaveLength(2);
    expect(planned[0]!.at).toBeLessThan(planned[1]!.at);
  });
});

describe('what a notification can say', () => {
  it('carries what the window still needs', () => {
    const habit = withReminders(hydration, { offsets_minutes: [0] });
    const planned = plan(habit, at('06:00'));

    expect(planned[0]?.suggested_value).toBe(500);
  });

  it('says nothing to suggest for a plain check-off', () => {
    const habit = withReminders(windDown, { offsets_minutes: [0] });
    expect(plan(habit, at('08:00'))[0]?.suggested_value).toBeNull();
  });
});
