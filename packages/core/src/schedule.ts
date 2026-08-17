/**
 * The reminder rules, and the plan they produce.
 *
 * There is one set of rules about when a habit deserves an interruption, and it
 * lives here. Two things ask it, and they ask differently:
 *
 *  - A **plan** — given the day's windows, at what instants should something
 *    fire — which is the only question a phone can answer, because its process is
 *    dead most of the day and what survives is an alarm registered with the
 *    system. It has to be answerable ahead of time, once, without the app being
 *    awake at any of the moments it describes.
 *  - An **evaluation** — should I nudge right now — which is the shape a server
 *    with a scheduler tick needs. That half lives in
 *    [reminders.ts](reminders.ts) and is a selector over the same candidates.
 *
 * They were two implementations until 2026-08-17, and they had drifted four ways
 * for windows and entirely for quotas (`docs/what-the-engine-gets-wrong.md` §2.4
 * and §2.5). `reminders.agreement.test.ts` is what holds them together now: the
 * rules are shared, and each side may only decide *which* of the candidates
 * applies to it.
 *
 * Two things the plan deliberately does not do:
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

import {
  appliesOnDate,
  computeQuotaPace,
  isCurrentPeriod,
  quotaNudgeIntervalDays,
} from './quota.js';
import { DAY_MS, isWithinLocalRange, MINUTE_MS, minutesOfDay, toInstant } from './time.js';
import type { Habit, HabitWindow, Instant, LocalDate, LocalTime, ReminderConfig } from './types.js';

export type ReminderReason = 'due_soon' | 'overdue' | 'quota_pace';

export type ReminderUrgency = 'normal' | 'high';

/**
 * How late a reminder may still fire, measured from the instant it was due.
 *
 * Wide enough to absorb scheduler tick granularity, a restart, and a phone that
 * held an inexact alarm until its next maintenance window; narrow enough that a
 * 21:00 nudge never arrives at midnight. Past this the moment has genuinely
 * gone, and the next scheduled offset — or tomorrow — is the honest next
 * touchpoint.
 */
export const MAX_LATENESS_MS = 60 * MINUTE_MS;

export interface PlannedReminder {
  habit_key: string;
  window_id: string;
  /** When the alarm should fire. */
  at: Instant;
  reason: ReminderReason;
  urgency: ReminderUrgency;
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
  /** Consecutive reminders that produced no event afterwards. */
  ignoredStreak?: number;
  /** When the last quota nudge was delivered. */
  lastNudgeAt?: Instant | null;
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

  const planned = reminderCandidates({
    habit,
    windows,
    timezone,
    date: today,
    quietHours,
    ignoredStreak: options.ignoredStreak,
    lastNudgeAt: options.lastNudgeAt,
  })
    // Never in the past. An alarm registered for a moment that has gone fires
    // immediately, which is the worst possible reading of "remind me at 20:00".
    .filter((candidate) => candidate.at > now)
    .map((candidate) => ({
      habit_key: habit.key,
      window_id: candidate.window.id,
      at: candidate.at,
      reason: candidate.reason,
      urgency: candidate.urgency,
      suggested_value: candidate.suggested_value,
    }));

  planned.sort((a, b) => a.at - b.at);

  // The daily cap, applied to the front of the plan rather than counted as they
  // fire, because nothing will be awake to count. This is the one rule the two
  // sides answer differently, and it is not a fork: it is the only way each can
  // count. `reminders.agreement.test.ts` states it as such.
  const perDay = habit.reminders?.max_per_day;
  return perDay === undefined ? planned : planned.slice(0, perDay);
}

/** One instant a habit's reminder schedule points at. */
export interface ReminderCandidate {
  window: HabitWindow;
  at: Instant;
  /** Position in the window's own schedule — what `reminders_sent` counts. */
  index: number;
  /** The configured offset that produced it. `null` for a time or a quota nudge. */
  offset_minutes: number | null;
  reason: ReminderReason;
  urgency: ReminderUrgency;
  /** What the window still needs, so a notification action can log exactly it. */
  suggested_value: number | null;
}

export interface ReminderRulesOptions {
  habit: Habit;
  /** Windows for the habit's current logical date or period. */
  windows: HabitWindow[];
  timezone: string;
  /**
   * The local date being asked about, which is always the day happening now.
   * `planReminders` refuses any other, and an evaluation is only ever about the
   * present.
   */
  date: LocalDate;
  quietHours?: { from: LocalTime; to: LocalTime } | null | undefined;
  /** Consecutive reminders that produced no event afterwards. */
  ignoredStreak?: number;
  /** When the last quota nudge was delivered. */
  lastNudgeAt?: Instant | null;
}

/**
 * Every nudge this habit's day contains, past and future, in window order.
 *
 * This is the whole of the rule set. What each caller adds is a filter on
 * *when*: a plan keeps the future, an evaluation keeps the recent past.
 */
export function reminderCandidates(options: ReminderRulesOptions): ReminderCandidate[] {
  const { habit, timezone, quietHours } = options;
  const config = habit.reminders;

  if (!config || habit.active === false) return [];

  const candidates =
    habit.schedule.kind === 'quota'
      ? quotaCandidates(options, config)
      : windowCandidates(options, config);

  return candidates.filter(
    (candidate) => !breaksQuietHours(config, quietHours, candidate.at, timezone),
  );
}

/**
 * Whether a notification landing at this instant would break someone's silence.
 *
 * Asked of the moment the notification *lands*, which is why both callers ask it
 * and why they ask about different instants: a plan asks about the instant it is
 * registering, and a tick asks about the instant it is delivering — which may be
 * up to `MAX_LATENESS_MS` later than the one it is delivering *for*.
 *
 * Silence is dropped rather than deferred. Moving a nudge to the end of quiet
 * hours turns "you have not had water" into a notification at seven in the
 * morning about yesterday, which is the kind of thing that gets an app's
 * notifications turned off entirely.
 */
export function breaksQuietHours(
  config: ReminderConfig,
  quietHours: { from: LocalTime; to: LocalTime } | null | undefined,
  at: Instant,
  timezone: string,
): boolean {
  if (!quietHours || config.respect_quiet_hours === false) return false;
  return isWithinLocalRange(at, timezone, quietHours.from, quietHours.to);
}

/**
 * A point in a habit's reminder schedule, before any window is applied to it.
 *
 * Absolute times win when configured: "nudge me at 20:00" is a different intent
 * from "nudge me relative to the deadline", not a variation of it, so `at`
 * replaces the offsets rather than adding to them.
 */
type SchedulePoint = { kind: 'absolute'; at: Instant } | { kind: 'offset'; minutes: number };

function reminderSchedule(
  config: ReminderConfig,
  timezone: string,
  date: LocalDate,
): SchedulePoint[] {
  // Both are sorted, so a `max_per_window` cap keeps the earliest nudges rather
  // than whichever happened to be typed first.
  if (config.at && config.at.length > 0) {
    return sortedTimes(config.at).map((time) => ({
      kind: 'absolute',
      at: toInstant(date, time, timezone),
    }));
  }

  // The schema defaults this to `[0]` — a nudge at the deadline — and a habit
  // assembled by hand may leave it out entirely.
  const offsets = config.offsets_minutes ?? [0];
  return [...offsets].sort((a, b) => a - b).map((minutes) => ({ kind: 'offset', minutes }));
}

/**
 * After enough ignored reminders a habit drops to a single nudge per window.
 * Repeating something the user keeps dismissing only trains them to dismiss it.
 *
 * It can only ever lower the cap. `max_per_window: 0` is a legal way to say "no
 * window nudges for this habit", and auto-muting must not be the thing that
 * starts them.
 */
function effectiveMaxPerWindow(
  config: ReminderConfig,
  scheduleLength: number,
  ignoredStreak: number,
): number {
  // The length of the schedule actually in use. Falling back to
  // `offsets_minutes.length` capped every habit with absolute times at one
  // nudge, since the schema gives `offsets_minutes` a default of `[0]`.
  const configured = config.max_per_window ?? scheduleLength;
  const muteAfter = config.auto_mute_after_ignored;

  return muteAfter !== undefined && ignoredStreak >= muteAfter
    ? Math.min(1, configured)
    : configured;
}

function windowCandidates(
  options: ReminderRulesOptions,
  config: ReminderConfig,
): ReminderCandidate[] {
  const { windows, timezone, date, ignoredStreak = 0 } = options;

  const schedule = reminderSchedule(config, timezone, date);
  const limit = Math.min(
    schedule.length,
    effectiveMaxPerWindow(config, schedule.length, ignoredStreak),
  );

  const candidates: ReminderCandidate[] = [];

  for (const window of windows) {
    // Only a window still owed something. `satisfied` and `skipped` are settled,
    // and a `missed` one has already had its moment.
    if (window.status !== 'pending') continue;

    // `reminders_sent` is the cursor into the schedule: the points before it are
    // spent. It is what makes each nudge fire exactly once without a separate
    // delivery log, and what stops a mid-day replan re-registering an alarm that
    // has already gone out.
    for (let index = window.reminders_sent ?? 0; index < limit; index += 1) {
      const point = schedule[index];
      if (point === undefined) continue;

      const at = point.kind === 'absolute' ? point.at : window.due_at + point.minutes * MINUTE_MS;

      candidates.push({
        window,
        at,
        index,
        offset_minutes: point.kind === 'absolute' ? null : point.minutes,
        reason: at < window.due_at ? 'due_soon' : 'overdue',
        urgency: config.escalate && index > 0 ? 'high' : 'normal',
        suggested_value: remaining(window),
      });
    }
  }

  return candidates;
}

/**
 * A quota's one nudge for the day, if it deserves one.
 *
 * A quota cannot use offsets: its window is due at the end of the period, so an
 * offset from `due_at` is an alarm the moment the week is already over. What it
 * needs instead is a daily nudge, anchored to a realistic hour and spaced by how
 * much slack is left — which is `quota.ts`, and which the plan had none of until
 * the two rule sets were merged.
 */
function quotaCandidates(
  options: ReminderRulesOptions,
  config: ReminderConfig,
): ReminderCandidate[] {
  const { habit, windows, timezone, date, lastNudgeAt } = options;
  if (habit.schedule.kind !== 'quota') return [];

  const window = windows.find((candidate) => isCurrentPeriod(habit, candidate, date));
  if (!window || window.status !== 'pending') return [];

  // Nudging on a day the habit cannot happen is pure noise: there is nothing the
  // user could do about it today.
  if (!appliesOnDate(habit, date)) return [];

  const pace = computeQuotaPace({ habit, window, today: date });
  if (!pace) return [];

  const intervalDays = quotaNudgeIntervalDays(pace.urgency);
  if (intervalDays === null) return [];

  // Anchored to a wall-clock time so the nudge lands when acting is realistic,
  // not at whatever minute the scheduler happens to tick. An explicit reminder
  // time wins — that is how "tell me at 05:30 so I can plan the day" is said.
  //
  // The earliest of them, sorted the same way `reminderSchedule` sorts, because
  // one rule set may not read the same array in two orders: `['20:00','06:00']`
  // would otherwise anchor a quota at 20:00 and every other habit at 06:00.
  const configured = config.at && config.at.length > 0 ? sortedTimes(config.at)[0] : undefined;
  const at = toInstant(date, configured ?? habit.schedule.preferred_time ?? '18:00', timezone);

  // Measured anchor to anchor rather than from the moment of asking, so a plan
  // made this morning about tonight answers the same question a tick at that
  // moment would.
  //
  // The tolerance is what makes that safe. `lastNudgeAt` is when a nudge was
  // *delivered*, and a delivery may run up to `MAX_LATENESS_MS` behind the
  // anchor it was for — without allowing for that, a nudge that went out ten
  // minutes late would leave tomorrow's a few minutes short of a day and skip
  // it, so a daily nudge would arrive every other day. The bound is exactly the
  // lateness these rules already permit, so nothing wider can creep in.
  if (lastNudgeAt != null && at - lastNudgeAt < intervalDays * DAY_MS - MAX_LATENESS_MS) return [];

  return [
    {
      window,
      at,
      index: 0,
      offset_minutes: null,
      reason: 'quota_pace',
      urgency: pace.urgency === 'critical' ? 'high' : 'normal',
      // One session, which is what a notification action would log — not the
      // shortfall, which is a number nobody can act on in one tap.
      suggested_value: 1,
    },
  ];
}

/** In wall-clock order, which is the order every consumer of them wants. */
function sortedTimes(times: LocalTime[]): LocalTime[] {
  return [...times].sort((a, b) => minutesOfDay(a) - minutesOfDay(b));
}

function remaining(window: HabitWindow): number | null {
  if (window.expected_value === null) return null;
  const left = window.expected_value - window.filled_value;
  return left > 0 ? Math.round(left * 1e6) / 1e6 : null;
}
