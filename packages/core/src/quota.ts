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
import { daysBetween } from './time.js';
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
  const daysRemaining = Math.max(0, daysBetween(today, periodEnd));

  const slack = daysRemaining - sessionsRemaining;

  return {
    done,
    target,
    sessions_remaining: sessionsRemaining,
    days_remaining: daysRemaining,
    slack,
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
