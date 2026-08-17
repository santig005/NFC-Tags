/**
 * Reminders as a plan, rather than as a question asked every minute.
 *
 * `evaluateReminders` answers "should I nudge right now", which is the shape a
 * server with a scheduler tick needs. A phone cannot poll: the process is dead
 * most of the day, and the thing that survives is an alarm registered with the
 * system. So the question inverts — given the day's windows, *at what instants*
 * should something fire — and it has to be answerable ahead of time, once,
 * without the app being awake at any of them.
 *
 * This is that half. It is pure and it plans; nothing here registers anything,
 * and nothing here knows what a notification is.
 *
 * Two things it deliberately does not do:
 *
 *  - **It never plans anything in the past.** A window whose moment has gone is
 *    not a reminder that was missed, it is a reminder that has no purpose: the
 *    day it belonged to is over and firing now would be telling somebody about a
 *    deadline they cannot meet.
 *  - **It plans nothing for a day that is not the one happening now.** That is
 *    editing-a-past-day §5's second hazard, and this is the layer where it has
 *    to be prevented, because it is the only one that knows what a future
 *    instant is. Rebuilding last Tuesday must never schedule anything.
 */

import { resolveLocalDate, toInstant } from './time.js';
import type { Habit, HabitWindow, Instant, LocalDate, LocalTime } from './types.js';

export interface PlannedReminder {
  habit_key: string;
  window_id: string;
  /** When the alarm should fire. */
  at: Instant;
  reason: 'due_soon' | 'overdue';
  /** What the window still needs, so a notification can name it. */
  suggested_value: number | null;
}

export interface PlanRemindersOptions {
  habit: Habit;
  /** The windows of the day being planned. */
  windows: HabitWindow[];
  /** Nothing is planned at or before this instant. */
  now: Instant;
  timezone: string;
  /** The local date `windows` belongs to. */
  localDate: LocalDate;
  /** The date happening now. A mismatch plans nothing at all. */
  today: LocalDate;
  quietHours?: { from: LocalTime; to: LocalTime } | null | undefined;
}

/**
 * Every alarm this habit's day still deserves, in time order.
 *
 * Empty is the common answer and never an error: a settled day, a habit that
 * does not run today, a day already behind us.
 */
export function planReminders(options: PlanRemindersOptions): PlannedReminder[] {
  const { habit, windows, now, timezone, localDate, today, quietHours } = options;

  // The guard from editing-a-past-day §5, keyed on the date rather than on "was
  // this a rebuild". Keying it on the date gets the legitimate case right for
  // free: voiding a duplicate logged this morning re-opens a window whose
  // reminder *should* fire again.
  if (localDate !== today) return [];
  if (habit.active === false) return [];

  const config = habit.reminders;
  if (!config) return [];

  const planned: PlannedReminder[] = [];

  for (const window of windows) {
    // Only a window still owed something. `satisfied` and `skipped` are settled,
    // and a `missed` one has already had its moment.
    if (window.status !== 'pending') continue;

    for (const at of instantsFor(config, window, timezone, localDate)) {
      // Never in the past. An alarm registered for a moment that has gone fires
      // immediately, which is the worst possible reading of "remind me at 20:00".
      if (at <= now) continue;
      if (isQuiet(at, timezone, quietHours)) continue;

      planned.push({
        habit_key: habit.key,
        window_id: window.id,
        at,
        reason: at < window.due_at ? 'due_soon' : 'overdue',
        suggested_value: remaining(window),
      });
    }
  }

  // In time order, and capped per day where the config asks for it. The cap is
  // applied to the *plan* rather than counted as they fire, because nothing will
  // be awake to count.
  planned.sort((a, b) => a.at - b.at);

  const perDay = config.max_per_day;
  return perDay === undefined ? planned : planned.slice(0, perDay);
}

/**
 * When a window's reminders would land.
 *
 * `at` is wall-clock and replaces the offsets entirely — "remind me at 20:00 if
 * I have not done it" is a different statement from "remind me ten minutes
 * before", and a habit that says the first should not also get the second.
 */
function instantsFor(
  config: NonNullable<Habit['reminders']>,
  window: HabitWindow,
  timezone: string,
  localDate: LocalDate,
): Instant[] {
  if (config.at) {
    return config.at.map((time) => toInstant(localDate, time, timezone));
  }

  const offsets = config.offsets_minutes ?? [0];
  const capped = config.max_per_window;
  const chosen = capped === undefined ? offsets : offsets.slice(0, capped);

  return chosen.map((minutes) => window.due_at + minutes * 60_000);
}

/**
 * Quiet hours, applied when the alarm would fire rather than when it is planned.
 *
 * Dropped rather than deferred. Moving a nudge to the end of quiet hours turns
 * "you have not had water" into a notification at seven in the morning about
 * yesterday, which is the kind of thing that gets an app's notifications turned
 * off entirely.
 */
function isQuiet(
  at: Instant,
  timezone: string,
  quietHours: { from: LocalTime; to: LocalTime } | null | undefined,
): boolean {
  if (!quietHours) return false;

  const date = resolveLocalDate(at, timezone, '00:00');
  const from = toInstant(date, quietHours.from, timezone);
  const to = toInstant(date, quietHours.to, timezone);

  // A window that wraps midnight is the normal case — 22:30 to 06:30 — and is
  // two spans rather than one.
  return from <= to ? at >= from && at < to : at >= from || at < to;
}

function remaining(window: HabitWindow): number | null {
  if (window.expected_value === null) return null;
  const left = window.expected_value - window.filled_value;
  return left > 0 ? Math.round(left * 1e6) / 1e6 : null;
}
