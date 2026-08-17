/**
 * Streak counting.
 *
 * A unit counts as complete when every window it produced was satisfied or
 * skipped — `skipped` is the "does not apply today" escape hatch, and treating
 * it as a break would punish people for travelling or being ill.
 *
 * The unit is a day for every habit except `quota`, which files one window per
 * period rather than per day. Counting a weekly gym target in days would find
 * nothing on six days out of seven and cap the streak at one, however perfect
 * the run — so a quota is counted in periods instead.
 *
 * The unit still in progress is never counted as a break. At 08:00 nothing is
 * done yet, and a counter that reads zero every morning teaches people to
 * ignore it.
 */

import type { Habit, LocalDate } from '@nfc-tags/core';
import { addDays, previousWindowDate, weekdayOf, windowDateFor } from '@nfc-tags/core';
import { and, eq, gte } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import type { HabitRow } from '../db/schema.js';
import { windows } from '../db/schema.js';
import { coreHabitFrom, planAt, versionsOf } from './habitVersions.js';

const LOOKBACK_DAYS = 400;

export interface StreakSummary {
  /** Consecutive complete units ending with the current one. */
  current: number;
  /** Longest run in the lookback window, excluding the one still running. */
  best: number;
}

export function computeStreak(db: Db, habit: HabitRow, today: LocalDate): number {
  return summariseStreaks(db, habit, today).current;
}

export function summariseStreaks(db: Db, habit: HabitRow, today: LocalDate): StreakSummary {
  const earliest = addDays(today, -LOOKBACK_DAYS);
  const complete = loadCompletion(db, habit, earliest);
  if (complete.size === 0) return { current: 0, best: 0 };

  // Versions once, plan resolved per date below. This walk covers up to four
  // hundred days, and one habit lifted out of it would re-read the whole past
  // under today's schedule — narrowing a habit to Mondays and Wednesdays would
  // silently delete every other day from a streak already earned.
  const versions = versionsOf(db, habit.id);
  const habitOn = (date: LocalDate): Habit => coreHabitFrom(habit, planAt(versions, date));

  const coreHabit = habitOn(today);

  return summarise({
    // For a quota this is the period today falls in; for everything else it is
    // today itself.
    current: windowDateFor(coreHabit, today),
    earliest,
    // Both closures take the date they are asked about and resolve the plan for
    // it. That is the whole of the fix: the walk steps through dates, and each
    // step has to be judged against what that date was actually asked for.
    previous: (date) => previousWindowDate(habitOn(date), date),
    applies: (date) => appliesOn(habitOn(date))(date),
    complete,
  });
}

/** Which windows are done, collapsed to one verdict per window date. */
function loadCompletion(db: Db, habit: HabitRow, earliest: LocalDate): Map<LocalDate, boolean> {
  const rows = db
    .select({ localDate: windows.localDate, status: windows.status })
    .from(windows)
    .where(and(eq(windows.habitId, habit.id), gte(windows.localDate, earliest)))
    .all();

  // A date is complete only if every one of its windows is done.
  const complete = new Map<LocalDate, boolean>();
  for (const row of rows) {
    const done = row.status === 'satisfied' || row.status === 'skipped';
    complete.set(row.localDate, (complete.get(row.localDate) ?? true) && done);
  }

  return complete;
}

/**
 * Whether the habit runs on a given date at all.
 *
 * A quota is exempt: its `days_of_week` constrains which days are opportunities
 * within the period, not whether the period counts. Excluding periods by
 * weekday would be meaningless — a period is not a weekday.
 */
function appliesOn(habit: Habit): (date: LocalDate) => boolean {
  if (habit.schedule.kind === 'quota' || !habit.days_of_week) return () => true;

  const allowed = habit.days_of_week;
  return (date) => allowed.includes(weekdayOf(date));
}

interface StreakWalk {
  /** The unit in progress, which anchors the running streak. */
  current: LocalDate;
  /** How far back to look. */
  earliest: LocalDate;
  /** One unit backwards: the previous day, or the previous quota period. */
  previous: (date: LocalDate) => LocalDate;
  applies: (date: LocalDate) => boolean;
  complete: Map<LocalDate, boolean>;
}

function summarise(walk: StreakWalk): StreakSummary {
  const { current, earliest, previous, applies, complete } = walk;

  let running = applies(current) && complete.get(current) === true ? 1 : 0;
  let cursor = previous(current);

  // A unit the habit does not run on is neither a success nor a break, so it is
  // stepped over without ending the run.
  while (cursor >= earliest && (!applies(cursor) || complete.get(cursor) === true)) {
    if (applies(cursor)) running += 1;
    cursor = previous(cursor);
  }

  // `cursor` is now the unit that ended the run — the first one going back that
  // the habit ran on and did not complete. Anything at or before it is history,
  // which is exactly what "your previous best" has to mean.
  return { current: running, best: longestRunEndingAt(cursor, earliest, walk) };
}

function longestRunEndingAt(last: LocalDate, earliest: LocalDate, walk: StreakWalk): number {
  const { previous, applies, complete } = walk;

  let best = 0;
  let run = 0;

  // Walking backwards finds the same runs as walking forwards would.
  for (let cursor = last; cursor >= earliest; cursor = previous(cursor)) {
    if (!applies(cursor)) continue;

    if (complete.get(cursor) === true) {
      run += 1;
      best = Math.max(best, run);
    } else {
      run = 0;
    }
  }

  return best;
}
