import { describe, expect, it } from 'vitest';
import { gym, hydration, materialise, TZ_NO_DST, windDown } from './__fixtures__/habits.js';
import { evaluateReminders } from './reminders.js';
import { DAY_MS, MINUTE_MS, toInstant } from './time.js';
import type { Habit, HabitWindow } from './types.js';
import { generateWindows } from './windows/generate.js';

const DATE = '2026-07-28';
const MONDAY = '2026-07-27';
const FRIDAY = '2026-07-31';
const at = (time: string, date = DATE): number => toInstant(date, time, TZ_NO_DST);

const withReminders = (habit: Habit, reminders: Habit['reminders']): Habit => ({
  ...habit,
  reminders,
});

function windowsFor(habit: Habit, localDate = DATE): HabitWindow[] {
  return materialise(generateWindows({ habit, localDate, timezone: TZ_NO_DST }), habit);
}

function evaluate(habit: Habit, windows: HabitWindow[], now: number, extra = {}) {
  return evaluateReminders({
    habit,
    windows,
    now,
    timezone: TZ_NO_DST,
    today: DATE,
    ...extra,
  });
}

describe('deadline reminders', () => {
  // Wind-down is due at 21:30, nudged 30 minutes before and 15 after.
  const habit = withReminders(windDown, {
    offsets_minutes: [-30, 15],
    max_per_window: 2,
    escalate: true,
  });

  it('stays quiet before the first offset', () => {
    expect(evaluate(habit, windowsFor(habit), at('20:45'))).toBeNull();
  });

  it('fires the pre-deadline nudge', () => {
    const reminder = evaluate(habit, windowsFor(habit), at('21:00'));
    expect(reminder).toMatchObject({
      habit_key: 'wind-down',
      reason: 'due_soon',
      urgency: 'normal',
    });
  });

  it('escalates to the follow-up once the first was sent', () => {
    const windows = windowsFor(habit).map((window) => ({ ...window, reminders_sent: 1 }));
    const reminder = evaluate(habit, windows, at('21:45'));
    expect(reminder).toMatchObject({ reason: 'overdue', urgency: 'high' });
  });

  it('says nothing once the window is satisfied', () => {
    const windows = windowsFor(habit).map((window) => ({
      ...window,
      status: 'satisfied' as const,
    }));
    expect(evaluate(habit, windows, at('21:45'))).toBeNull();
  });

  it('stops after the configured offsets are exhausted', () => {
    const windows = windowsFor(habit).map((window) => ({ ...window, reminders_sent: 2 }));
    expect(evaluate(habit, windows, at('22:30'))).toBeNull();
  });

  it('still fires after a short scheduler hiccup', () => {
    expect(evaluate(habit, windowsFor(habit), at('21:45'))).not.toBeNull();
  });

  it('does not fire hours late', () => {
    // The scheduler was down; 21:00 has long passed and nagging now is noise.
    expect(evaluate(habit, windowsFor(habit), at('23:59'))).toBeNull();
  });
});

describe('anti-noise rules', () => {
  const habit = withReminders(windDown, {
    offsets_minutes: [-30, 15],
    max_per_day: 1,
    auto_mute_after_ignored: 3,
  });

  it('respects quiet hours', () => {
    const reminder = evaluate(habit, windowsFor(habit), at('21:00'), {
      quietHours: { from: '20:30', to: '06:30' },
    });
    expect(reminder).toBeNull();
  });

  it('respects the daily cap', () => {
    expect(evaluate(habit, windowsFor(habit), at('21:00'), { sentToday: 1 })).toBeNull();
  });

  it('does not deliver into quiet hours that began after the nudge was due', () => {
    // A tick may be running up to an hour behind the moment it is delivering for,
    // and what breaks someone's silence is when the notification *lands*. The
    // nudge itself is due at 21:00, comfortably before 21:30.
    const nudged = withReminders(windDown, { offsets_minutes: [-30] });
    const windows = windowsFor(nudged);
    const quietHours = { from: '21:30', to: '06:30' };

    expect(evaluate(nudged, windows, at('21:00'), { quietHours })).not.toBeNull();
    expect(evaluate(nudged, windows, at('21:35'), { quietHours })).toBeNull();
  });

  it('does not skip ahead to a later offset when quiet hours took the first', () => {
    // Firing offset two while the cursor still points at offset one would leave
    // the cursor pointing at a nudge that has already gone out, and the next tick
    // would send it again.
    const nudged = withReminders(windDown, { offsets_minutes: [-30, 15], max_per_window: 2 });
    const windows = windowsFor(nudged);
    const quietHours = { from: '20:45', to: '21:15' };

    expect(evaluate(nudged, windows, at('21:45'), { quietHours })).toBeNull();
  });

  it('drops to one reminder per window after repeated ignores', () => {
    const windows = windowsFor(habit).map((window) => ({ ...window, reminders_sent: 1 }));

    expect(evaluate(habit, windows, at('21:45'), { ignoredStreak: 0 })).not.toBeNull();
    expect(evaluate(habit, windows, at('21:45'), { ignoredStreak: 3 })).toBeNull();
  });
});

describe('one reminder per habit', () => {
  // Hydration has five windows a day. A scheduler catching up must not fire
  // five notifications at once.
  const habit = withReminders(hydration, { offsets_minutes: [15] });

  it('picks a single window even when several are eligible', () => {
    const windows = windowsFor(habit);
    const reminder = evaluate(habit, windows, at('12:27'));

    expect(reminder).not.toBeNull();
    // 12:12 + 15 min is the most recent eligible moment, not 09:36's.
    expect(reminder?.window_id).toBe(windows[1]?.id);
  });

  it('suggests exactly what the window still needs', () => {
    const windows = windowsFor(habit);
    windows[1] = { ...windows[1]!, filled_value: 200 };
    expect(evaluate(habit, windows, at('12:27'))?.suggested_value).toBe(300);
  });
});

describe('quota nudges', () => {
  const quotaWindows = (today: string, filled: number): HabitWindow[] =>
    materialise(generateWindows({ habit: gym, localDate: today, timezone: TZ_NO_DST }), gym).map(
      (window) => ({ ...window, filled_value: filled }),
    );

  const evaluateGym = (today: string, filled: number, now: number, extra = {}) =>
    evaluateReminders({
      habit: gym,
      windows: quotaWindows(today, filled),
      now,
      timezone: TZ_NO_DST,
      today,
      ...extra,
    });

  it('nudges at the preferred time, not whenever the scheduler ticks', () => {
    expect(evaluateGym(MONDAY, 0, at('09:00', MONDAY))).toBeNull();
    expect(evaluateGym(MONDAY, 0, at('18:00', MONDAY))).not.toBeNull();
  });

  it('spaces nudges out while there is slack', () => {
    const now = at('18:00', MONDAY);
    // Relaxed means every three days; yesterday's nudge is still too recent.
    expect(evaluateGym(MONDAY, 0, now, { lastNudgeAt: now - DAY_MS })).toBeNull();
    expect(evaluateGym(MONDAY, 0, now, { lastNudgeAt: now - 3 * DAY_MS })).not.toBeNull();
  });

  it('goes daily and urgent when every remaining day is needed', () => {
    const now = at('18:00', FRIDAY);
    const reminder = evaluateGym(FRIDAY, 0, now, { lastNudgeAt: now - DAY_MS });

    expect(reminder).toMatchObject({ reason: 'quota_pace', urgency: 'high', suggested_value: 1 });
  });

  it("does not lose a day because yesterday's nudge went out late", () => {
    // The spacing is measured anchor to anchor, and a delivery may run behind its
    // anchor. Comparing the raw instants would leave today's nudge a few minutes
    // short of a day and skip it, so a daily nudge would arrive every other day.
    const now = at('18:00', FRIDAY);
    const lateYesterday = now - DAY_MS + 10 * MINUTE_MS;

    expect(evaluateGym(FRIDAY, 0, now, { lastNudgeAt: lateYesterday })).not.toBeNull();
  });

  it('anchors an explicit time list at its earliest, as every other habit does', () => {
    // One rule set may not read the same array in two orders. `['20:00','06:00']`
    // used to anchor a quota at 20:00 and every other kind of habit at 06:00.
    const habit = withReminders(gym, { at: ['20:00', '06:00'], offsets_minutes: [0] });
    const windows = materialise(
      generateWindows({ habit, localDate: MONDAY, timezone: TZ_NO_DST }),
      habit,
    );
    const evaluateAt = (now: number) =>
      evaluateReminders({ habit, windows, now, timezone: TZ_NO_DST, today: MONDAY });

    expect(evaluateAt(at('06:00', MONDAY))).not.toBeNull();
    expect(evaluateAt(at('20:00', MONDAY))).toBeNull();
  });

  it('goes quiet once the target is met', () => {
    expect(evaluateGym(MONDAY, 3, at('18:00', MONDAY))).toBeNull();
  });

  it('stops nagging once the period is out of reach', () => {
    // Sunday with none logged: three sessions owed, one day left.
    expect(evaluateGym('2026-08-02', 0, at('18:00', '2026-08-02'))).toBeNull();
  });
});

describe('configuration', () => {
  it('says nothing for a habit with no reminders configured', () => {
    expect(evaluate(windDown, windowsFor(windDown), at('21:00'))).toBeNull();
  });

  it('says nothing for an inactive habit', () => {
    const habit = withReminders({ ...windDown, active: false }, { offsets_minutes: [-30] });
    expect(evaluate(habit, windowsFor(habit), at('21:00'))).toBeNull();
  });
});

describe('offsets', () => {
  it('walks offsets in chronological order regardless of configuration order', () => {
    const habit = withReminders(windDown, { offsets_minutes: [15, -30] });
    const reminder = evaluate(habit, windowsFor(habit), at('21:00'));
    expect(reminder?.offset_minutes).toBe(-30);
  });

  it('measures offsets from the due time', () => {
    const habit = withReminders(windDown, { offsets_minutes: [-30] });
    const windows = windowsFor(habit);
    const dueAt = windows[0]!.due_at;

    expect(evaluate(habit, windows, dueAt - 31 * MINUTE_MS)).toBeNull();
    expect(evaluate(habit, windows, dueAt - 30 * MINUTE_MS)).not.toBeNull();
  });
});
