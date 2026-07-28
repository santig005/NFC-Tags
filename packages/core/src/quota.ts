/**
 * Pacing for period goals — "three gym sessions a week".
 *
 * A quota cannot use `behind_by`, because its window is only due at the end of
 * the period: you would first learn you were behind on Sunday night, when it is
 * too late to act.
 *
 * The honest signal is **days left versus sessions left**. With three sessions
 * owed and three days remaining you must go every remaining day; with three
 * owed and two days left the period is already lost, and continuing to nag is
 * just noise. That slack is what drives the reminder cadence.
 */

import type { Habit, HabitWindow, LocalDate } from './types.js';
import { addDays, weekdayOf } from './time.js';
import { periodEndDate, windowDateFor } from './windows/generate.js';

export type QuotaUrgency = 'complete' | 'relaxed' | 'tight' | 'critical' | 'lost';

export interface QuotaPace {
  done: number;
  target: number;
  sessions_remaining: number;
  /** Days left in the period, including today. */
  days_remaining: number;
  /** Spare days: how much room there is to skip a day. */
  slack: number;
  /** Whether today is one of the days this habit may happen on. */
  available_today: boolean;
  urgency: QuotaUrgency;
}

export interface ComputeQuotaPaceOptions {
  habit: Habit;
  window: HabitWindow;
  /** The user's current local date. */
  today: LocalDate;
}

export function computeQuotaPace(options: ComputeQuotaPaceOptions): QuotaPace | null {
  const { habit, window, today } = options;
  if (habit.schedule.kind !== 'quota') return null;

  const target = window.expected_value ?? habit.schedule.target_count;
  const done = window.filled_value;
  const sessionsRemaining = Math.max(0, target - done);

  // The period the window belongs to, not the one containing today: a stale
  // window must report zero days left rather than borrow the current period's.
  const periodStart = window.local_date;
  const periodEnd = periodEndDate(habit, periodStart);

  // Only days the habit may actually happen on count. A weekend-only call to
  // family has two chances left on a Wednesday, not five, and pretending
  // otherwise would report comfortable slack right up until it is too late.
  const daysRemaining = countApplicableDays(habit, today, periodEnd);
  const slack = daysRemaining - sessionsRemaining;

  return {
    done,
    target,
    sessions_remaining: sessionsRemaining,
    days_remaining: daysRemaining,
    slack,
    available_today: appliesOnDate(habit, today),
    urgency: classify(sessionsRemaining, daysRemaining, slack),
  };
}

function classify(sessionsRemaining: number, daysRemaining: number, slack: number): QuotaUrgency {
  if (sessionsRemaining <= 0) return 'complete';
  if (daysRemaining <= 0 || slack < 0) return 'lost';
  if (slack === 0) return 'critical';
  if (slack === 1) return 'tight';
  return 'relaxed';
}

/**
 * How often to nudge, in days. Loosely spaced while there is room, daily once
 * every remaining day is needed, and silent when it is finished or unreachable.
 */
export function quotaNudgeIntervalDays(urgency: QuotaUrgency): number | null {
  switch (urgency) {
    case 'relaxed':
      return 3;
    case 'tight':
      return 2;
    case 'critical':
      return 1;
    case 'complete':
    case 'lost':
      return null;
  }
}

/** True when `today` still belongs to the window's period. */
export function isCurrentPeriod(habit: Habit, window: HabitWindow, today: LocalDate): boolean {
  return windowDateFor(habit, today) === window.local_date;
}

/** Whether the habit may happen on this date at all. */
export function appliesOnDate(habit: Habit, date: LocalDate): boolean {
  return !habit.days_of_week || habit.days_of_week.includes(weekdayOf(date));
}

/**
 * Days in `[from, toExclusive)` the habit may happen on.
 *
 * A quota's `days_of_week` does not remove the period's window — that would
 * erase the whole week's target on a Wednesday. It constrains which days are
 * *opportunities*, which is what pacing has to be measured against.
 */
function countApplicableDays(habit: Habit, from: LocalDate, toExclusive: LocalDate): number {
  let total = 0;
  let cursor = from;

  // Bounded by a month at most, so walking dates is cheaper than being clever.
  while (cursor < toExclusive) {
    if (appliesOnDate(habit, cursor)) total += 1;
    cursor = addDays(cursor, 1);
  }

  return total;
}
