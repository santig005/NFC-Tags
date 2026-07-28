/**
 * Deciding whether to interrupt someone right now.
 *
 * Two rules shape everything here.
 *
 * **At most one reminder per habit per evaluation.** If the scheduler is down
 * all afternoon, coming back must not fire five notifications for five expired
 * hydration windows. It fires one, for the window that still deserves action,
 * and the shortfall is carried in the message instead.
 *
 * **Silence is a feature.** Quiet hours, per-window and per-day caps, and
 * auto-muting after repeated ignores are all first-class. A documented DIY
 * attempt at exactly this product removed reminders entirely because they
 * became counterproductive; that is the failure mode being designed against.
 */

import type { Habit, HabitWindow, Instant, LocalDate, LocalTime, ReminderConfig } from './types.js';
import { DAY_MS, MINUTE_MS, isWithinLocalRange, minutesOfDay, toInstant } from './time.js';
import {
  appliesOnDate,
  computeQuotaPace,
  isCurrentPeriod,
  quotaNudgeIntervalDays,
} from './quota.js';

export type ReminderReason = 'due_soon' | 'overdue' | 'quota_pace';

export interface DueReminder {
  habit_key: string;
  window_id: string;
  reason: ReminderReason;
  urgency: 'normal' | 'high';
  /** The configured offset that triggered it. `null` for a quota nudge. */
  offset_minutes: number | null;
  /** What the window still needs, so a notification action can log exactly it. */
  suggested_value: number | null;
}

export interface EvaluateRemindersOptions {
  habit: Habit;
  /** Windows for the habit's current logical date or period. */
  windows: HabitWindow[];
  now: Instant;
  timezone: string;
  /** The user's current local date. */
  today: LocalDate;
  quietHours?: { from: LocalTime; to: LocalTime } | null;
  /** Reminders already delivered for this habit today. */
  sentToday?: number;
  /** Consecutive reminders that produced no event afterwards. */
  ignoredStreak?: number;
  /** When the last quota nudge was delivered. */
  lastNudgeAt?: Instant | null;
}

/**
 * How late a reminder may still fire. Wide enough to absorb scheduler tick
 * granularity and a restart, narrow enough that a 21:00 nudge never arrives at
 * midnight — past this the moment has genuinely passed, and the next scheduled
 * offset (or tomorrow) is the honest next touchpoint.
 */
const MAX_LATENESS_MS = 60 * MINUTE_MS;

export function evaluateReminders(options: EvaluateRemindersOptions): DueReminder | null {
  const { habit, now, timezone, quietHours, sentToday = 0, ignoredStreak = 0 } = options;
  const config = habit.reminders;

  if (!config || habit.active === false) return null;
  if (sentToday >= (config.max_per_day ?? Number.POSITIVE_INFINITY)) return null;

  if (
    config.respect_quiet_hours !== false &&
    quietHours &&
    isWithinLocalRange(now, timezone, quietHours.from, quietHours.to)
  ) {
    return null;
  }

  return habit.schedule.kind === 'quota'
    ? quotaNudge(options, config)
    : windowReminder(options, config, ignoredStreak);
}

/**
 * After enough ignored reminders a habit drops to a single nudge per window.
 * Repeating something the user keeps dismissing only trains them to dismiss it.
 */
function effectiveMaxPerWindow(config: ReminderConfig, ignoredStreak: number): number {
  const muteAfter = config.auto_mute_after_ignored;
  if (muteAfter !== undefined && ignoredStreak >= muteAfter) return 1;
  return config.max_per_window ?? config.offsets_minutes.length;
}

function windowReminder(
  options: EvaluateRemindersOptions,
  config: ReminderConfig,
  ignoredStreak: number,
): DueReminder | null {
  const { habit, windows, now, timezone, today } = options;
  const maxPerWindow = effectiveMaxPerWindow(config, ignoredStreak);

  // Absolute times win when configured: "nudge me at 20:00" is a different
  // intent from "nudge me relative to the deadline", not a variation of it.
  const absoluteTimes =
    config.at && config.at.length > 0
      ? [...config.at].sort((a, b) => minutesOfDay(a) - minutesOfDay(b))
      : null;
  const offsets = [...config.offsets_minutes].sort((a, b) => a - b);
  const scheduleLength = absoluteTimes ? absoluteTimes.length : offsets.length;

  let best: { window: HabitWindow; offset: number | null; index: number; fireAt: number } | null =
    null;

  for (const window of windows) {
    if (window.status !== 'pending') continue;

    // `reminders_sent` is the cursor into the schedule: it makes each reminder
    // fire exactly once without a separate delivery log.
    const nextIndex = window.reminders_sent ?? 0;
    if (nextIndex >= scheduleLength || nextIndex >= maxPerWindow) continue;

    let fireAt: number;
    let offset: number | null;

    if (absoluteTimes) {
      const time = absoluteTimes[nextIndex];
      if (time === undefined) continue;
      fireAt = toInstant(today, time, timezone);
      offset = null;
    } else {
      const configured = offsets[nextIndex];
      if (configured === undefined) continue;
      fireAt = window.due_at + configured * MINUTE_MS;
      offset = configured;
    }

    if (now < fireAt || now > fireAt + MAX_LATENESS_MS) continue;

    // Latest eligible wins: it is the window still worth acting on.
    if (!best || fireAt > best.fireAt) {
      best = { window, offset, index: nextIndex, fireAt };
    }
  }

  if (!best) return null;

  const shortfall =
    best.window.expected_value === null
      ? null
      : Math.max(0, best.window.expected_value - best.window.filled_value);

  return {
    habit_key: habit.key,
    window_id: best.window.id,
    reason: best.fireAt < best.window.due_at ? 'due_soon' : 'overdue',
    urgency: config.escalate && best.index > 0 ? 'high' : 'normal',
    offset_minutes: best.offset,
    suggested_value: shortfall,
  };
}

function quotaNudge(
  options: EvaluateRemindersOptions,
  config: ReminderConfig,
): DueReminder | null {
  const { habit, windows, now, timezone, today, lastNudgeAt } = options;
  if (habit.schedule.kind !== 'quota') return null;

  const window = windows.find((candidate) => isCurrentPeriod(habit, candidate, today));
  if (!window || window.status !== 'pending') return null;

  // Nudging on a day the habit cannot happen is pure noise: there is nothing
  // the user could do about it today.
  if (!appliesOnDate(habit, today)) return null;

  const pace = computeQuotaPace({ habit, window, today });
  if (!pace) return null;

  const intervalDays = quotaNudgeIntervalDays(pace.urgency);
  if (intervalDays === null) return null;

  // Anchored to a wall-clock time so the nudge lands when acting is realistic,
  // not at whatever minute the scheduler happens to tick. An explicit reminder
  // time wins — that is how "tell me at 05:30 so I can plan the day" is said.
  const anchorTime =
    config.at?.[0] ?? habit.schedule.preferred_time ?? '18:00';
  const anchor = toInstant(today, anchorTime, timezone);
  if (now < anchor || now > anchor + MAX_LATENESS_MS) return null;

  if (lastNudgeAt != null && now - lastNudgeAt < intervalDays * DAY_MS) return null;

  return {
    habit_key: habit.key,
    window_id: window.id,
    reason: 'quota_pace',
    urgency: pace.urgency === 'critical' ? 'high' : 'normal',
    offset_minutes: null,
    suggested_value: 1,
  };
}
