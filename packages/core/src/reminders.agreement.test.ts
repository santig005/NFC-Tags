/**
 * The two reminder rule sets, run over the same habit and the same windows.
 *
 * This is the test that was missing, and its absence is the whole reason the two
 * drifted: `reminders.test.ts` holds `evaluateReminders` to its own behaviour and
 * `schedule.test.ts` holds `planReminders` to its own, and nothing ever asked
 * whether the two answered the same question the same way. They did not — four
 * ways for windows and entirely for quotas, documented in
 * `docs/what-the-engine-gets-wrong.md` §2.4 and §2.5 — and the phone uses the
 * weaker of the two.
 *
 * Two properties, in both directions:
 *
 *  - **Every alarm the plan registers is one the evaluator would fire**, at the
 *    instant it is registered for, with the same window and the same reading of
 *    it.
 *  - **Every moment the evaluator fires is a moment the plan accounted for** —
 *    within the lateness tolerance of some registered alarm, swept minute by
 *    minute across a whole day rather than sampled at times chosen to pass.
 *
 * The one rule that is deliberately *not* symmetric is `max_per_day`, which has
 * to be counted differently on each side and has its own case at the bottom.
 */

import { describe, expect, it } from 'vitest';
import { gym, hydration, materialise, TZ_NO_DST, windDown } from './__fixtures__/habits.js';
import { evaluateReminders } from './reminders.js';
import { MAX_LATENESS_MS, planReminders, reminderCandidates } from './schedule.js';
import { MINUTE_MS, toInstant } from './time.js';
import type { Habit, HabitWindow, LocalTime } from './types.js';
import { generateWindows } from './windows/generate.js';

const DATE = '2026-07-28';
const at = (time: string, date = DATE): number => toInstant(date, time, TZ_NO_DST);

type QuietHours = { from: LocalTime; to: LocalTime } | null;

const withReminders = (habit: Habit, reminders: Habit['reminders']): Habit => ({
  ...habit,
  reminders,
});

function windowsFor(habit: Habit): HabitWindow[] {
  return materialise(generateWindows({ habit, localDate: DATE, timezone: TZ_NO_DST }), habit);
}

/** The same windows with every cursor moved on, which is what a delivery does. */
function withCursor(windows: HabitWindow[], sent: number): HabitWindow[] {
  return windows.map((window) => ({ ...window, reminders_sent: sent }));
}

const plan = (habit: Habit, windows: HabitWindow[], now: number, quietHours: QuietHours) =>
  planReminders({
    habit,
    windows,
    now,
    timezone: TZ_NO_DST,
    localDate: DATE,
    today: DATE,
    quietHours,
  });

const evaluate = (habit: Habit, windows: HabitWindow[], now: number, quietHours: QuietHours) =>
  evaluateReminders({
    habit,
    windows,
    now,
    timezone: TZ_NO_DST,
    today: DATE,
    quietHours,
  });

interface Case {
  name: string;
  habit: Habit;
  quietHours: QuietHours;
}

const cases: Case[] = [
  {
    name: 'a deadline nudged before and after it',
    habit: withReminders(windDown, {
      offsets_minutes: [-30, 15],
      max_per_window: 2,
      escalate: true,
    }),
    quietHours: null,
  },
  {
    // §2.4.1: the planner sliced the offsets unsorted, so a cap of one picked
    // +30 where the evaluator picked -60. Different alarm, different reading.
    name: 'offsets configured out of order, capped to one',
    habit: withReminders(windDown, { offsets_minutes: [30, -60], max_per_window: 1 }),
    quietHours: null,
  },
  {
    // §2.3: `max_per_window` fell back to the length of `offsets_minutes`, which
    // the schema defaults to `[0]`, so only the first absolute time ever fired.
    name: 'absolute times, with the schema default for offsets present',
    habit: withReminders(windDown, { at: ['20:00', '21:00', '22:00'], offsets_minutes: [0] }),
    quietHours: null,
  },
  {
    name: 'a day of five windows',
    habit: withReminders(hydration, { offsets_minutes: [15] }),
    quietHours: null,
  },
  {
    // §2.4.2: the planner applied quiet hours unconditionally, so a habit that
    // had explicitly opted out was silent on the phone and nudged on the server.
    name: 'quiet hours the habit has opted out of',
    habit: withReminders(windDown, { offsets_minutes: [-30], respect_quiet_hours: false }),
    quietHours: { from: '20:30', to: '06:30' },
  },
  {
    name: 'quiet hours the habit respects',
    habit: withReminders(hydration, { offsets_minutes: [15] }),
    quietHours: { from: '19:00', to: '06:30' },
  },
  {
    // §2.5: the planner had no quota branch at all. One alarm, at the moment the
    // period expired.
    name: 'a quota, mid-period',
    habit: gym,
    quietHours: null,
  },
];

describe.each(cases)('$name', ({ habit, quietHours }) => {
  // Before anything the day could fire, so the plan holds every alarm it would
  // ever hold and an entry's position in it is its position in the schedule.
  const START = at('00:00');

  it('registers only alarms the evaluator would fire, at the instant it registers them', () => {
    const windows = windowsFor(habit);
    const planned = plan(habit, windows, START, quietHours);
    expect(planned.length).toBeGreaterThan(0);

    // What position in its window's schedule each alarm holds, which is the
    // cursor a tick would have to be at to send it. Read from the rules rather
    // than from the alarm's position in the plan: quiet hours can drop a slot,
    // and then the two are not the same number.
    const index = new Map(
      reminderCandidates({
        habit,
        windows,
        timezone: TZ_NO_DST,
        date: DATE,
        quietHours,
      }).map((candidate) => [`${candidate.window.id}|${candidate.at}`, candidate.index]),
    );

    for (const entry of planned) {
      const sent = index.get(`${entry.window_id}|${entry.at}`) ?? 0;

      const due = evaluate(
        habit,
        windows.map((window) =>
          window.id === entry.window_id ? { ...window, reminders_sent: sent } : window,
        ),
        entry.at,
        quietHours,
      );

      expect(
        due,
        `nothing fires at the alarm planned for ${new Date(entry.at).toISOString()}`,
      ).not.toBeNull();
      expect(due).toMatchObject({
        window_id: entry.window_id,
        reason: entry.reason,
        urgency: entry.urgency,
        suggested_value: entry.suggested_value,
      });
    }
  });

  it.each([0, 1, 2])('fires nothing the plan did not account for, cursor at %i', (sent) => {
    const windows = withCursor(windowsFor(habit), sent);
    const planned = plan(habit, windows, START, quietHours);

    for (let now = START; now <= at('23:59'); now += MINUTE_MS) {
      const due = evaluate(habit, windows, now, quietHours);
      if (!due) continue;

      const moment = new Date(now).toISOString();
      const match = planned.find(
        (entry) =>
          entry.window_id === due.window_id && entry.at <= now && now <= entry.at + MAX_LATENESS_MS,
      );

      expect(match, `fired at ${moment} with no alarm planned for it`).toBeDefined();
      expect(match?.reason).toBe(due.reason);
    }
  });
});

describe('the one rule that cannot be symmetric', () => {
  // The planner front-loads the cap because nothing will be awake to count as
  // they fire; the evaluator counts what went out. Same intent, and the only
  // place the two rule sets legitimately answer differently.
  const habit = withReminders(hydration, { offsets_minutes: [15], max_per_day: 2 });

  it('caps the plan at the front and the evaluation as they are sent', () => {
    const windows = windowsFor(habit);
    const planned = plan(habit, windows, at('00:00'), null);

    expect(planned).toHaveLength(2);

    // The third window's nudge is not in the plan, and the evaluator will still
    // fire it — until two have actually been recorded for the day.
    const third = windows[2]!;
    expect(planned.some((entry) => entry.window_id === third.id)).toBe(false);

    const now = third.due_at + 15 * MINUTE_MS;
    expect(
      evaluateReminders({ habit, windows, now, timezone: TZ_NO_DST, today: DATE }),
    ).not.toBeNull();
    expect(
      evaluateReminders({
        habit,
        windows,
        now,
        timezone: TZ_NO_DST,
        today: DATE,
        sentToday: 2,
      }),
    ).toBeNull();
  });
});
