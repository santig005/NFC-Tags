/**
 * The weekly verdict.
 *
 * Every other signal in this system is about a moment: a window is due, you are
 * behind, the week is slipping away. None of them can see the failure that
 * actually kills a habit, which is drifting away from it without noticing. No
 * single day is bad enough to trigger anything, and then it has been three
 * weeks.
 *
 * So this compares a week against the one before it. The comparison is the
 * whole point — a bare "5 of 7 days" is a number, and "5 of 7 days, down from
 * 7" is a signal.
 *
 * Pure, like the rest of the engine: it is handed two weeks of totals and
 * decides what they mean.
 */

import type { Habit } from './types.js';

export type WeeklyTrend = 'new' | 'improved' | 'held' | 'slipped' | 'dormant';

/**
 * How loudly the habit is asking to be looked at.
 *
 * Graded rather than boolean so silence outranks a wobble. A week where a habit
 * vanished entirely and a week where it dipped are both worth reporting, but
 * flattening them into one flag would bury the first among the second.
 */
export type AttentionLevel = 'none' | 'watch' | 'urgent';

export interface PeriodTotals {
  /**
   * Chances the habit had in the period: days it applied on, or — for a quota —
   * sessions it owed. Zero means the habit did not apply at all.
   */
  opportunities: number;
  /** How many of those were taken. */
  achieved: number;
  /** Events recorded at all, however they landed. Zero is what silence means. */
  events: number;
}

export interface SummariseWeekOptions {
  habit: Habit;
  current: PeriodTotals;
  /** The week before. `null` when there is no history to compare against. */
  previous: PeriodTotals | null;
}

export interface WeeklySummary {
  trend: WeeklyTrend;
  /** 0..1, comparable across habits and across weeks. */
  rate: number;
  previous_rate: number | null;
  /** Change in rate, in the same 0..1 scale. `null` on a first week. */
  delta: number | null;
  attention: AttentionLevel;
  /** Displayable as-is, like every other message the engine produces. */
  message: string;
}

/**
 * How much a rate has to move before it counts as a direction rather than
 * noise. One day in seven is 0.14, so this catches a real day of drift while
 * ignoring the wobble of a habit that applies on only two days a week.
 */
const MEANINGFUL_DELTA = 0.1;

/** Below this, a habit is worth a second look even if it did not get worse. */
const WEAK_RATE = 0.5;

export function summariseWeek(options: SummariseWeekOptions): WeeklySummary {
  const { habit, current, previous } = options;

  const rate = rateOf(current);
  const previousRate = previous && previous.opportunities > 0 ? rateOf(previous) : null;
  const delta = previousRate === null ? null : round(rate - previousRate);

  const trend = classify(current, previous, delta);
  const noun = opportunityNoun(habit);

  return {
    trend,
    rate,
    previous_rate: previousRate,
    delta,
    attention: attentionFor(trend, rate),
    message: describe(trend, current, previous, noun),
  };
}

function rateOf(totals: PeriodTotals): number {
  if (totals.opportunities <= 0) return 0;
  return round(Math.min(1, totals.achieved / totals.opportunities));
}

function classify(
  current: PeriodTotals,
  previous: PeriodTotals | null,
  delta: number | null,
): WeeklyTrend {
  if (delta === null || previous === null) return 'new';

  // Silence is the signal this whole summary exists for — but only when there
  // was something to be silent about. A perfect week with no events is a
  // ceiling habit succeeding (no coffee logged because none was drunk), not a
  // habit being abandoned.
  if (current.events === 0 && previous.events > 0 && rateOf(current) < 1) return 'dormant';

  if (delta >= MEANINGFUL_DELTA) return 'improved';
  if (delta <= -MEANINGFUL_DELTA) return 'slipped';
  return 'held';
}

function attentionFor(trend: WeeklyTrend, rate: number): AttentionLevel {
  if (trend === 'dormant') return 'urgent';
  if (trend === 'slipped') return 'watch';
  // A habit that is chronically weak without getting worse is still worth
  // seeing: it usually means the goal is set wrong, not that the person failed.
  if (rate < WEAK_RATE && trend !== 'new') return 'watch';
  return 'none';
}

/** A quota owes sessions; everything else owes days. */
function opportunityNoun(habit: Habit): string {
  return habit.schedule.kind === 'quota' ? 'session' : 'day';
}

function describe(
  trend: WeeklyTrend,
  current: PeriodTotals,
  previous: PeriodTotals | null,
  noun: string,
): string {
  if (current.opportunities === 0) return 'Did not apply this week.';

  const headline = `${current.achieved} of ${plural(current.opportunities, noun)}`;

  switch (trend) {
    case 'dormant':
      return previous
        ? `Nothing logged this week — ${previous.achieved} the week before.`
        : 'Nothing logged this week.';
    case 'new':
      return `${headline} in its first week.`;
    case 'improved':
      return `${headline}, up from ${previous?.achieved ?? 0}.`;
    case 'slipped':
      return `${headline}, down from ${previous?.achieved ?? 0}.`;
    case 'held':
      return current.achieved === current.opportunities
        ? `${headline} — every one, same as last week.`
        : `${headline}, about the same as last week.`;
  }
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** Keeps rates and deltas from carrying floating-point noise into the wire. */
function round(value: number): number {
  return Math.round(value * 1e4) / 1e4;
}
