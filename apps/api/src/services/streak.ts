/**
 * Streak counting.
 *
 * A day counts as complete when every window it produced was satisfied or
 * skipped — `skipped` is the "does not apply today" escape hatch, and treating
 * it as a break would punish people for travelling or being ill.
 *
 * Today is never counted as a break. At 08:00 nothing is done yet, and a
 * counter that reads zero every morning teaches people to ignore it.
 */

import { and, eq, gte } from 'drizzle-orm';
import { addDays, weekdayOf } from '@nfc-tags/core';
import type { LocalDate } from '@nfc-tags/core';
import type { Db } from '../db/client.js';
import { windows } from '../db/schema.js';
import type { HabitRow } from '../db/schema.js';

const LOOKBACK_DAYS = 400;

export interface StreakSummary {
  /** Consecutive complete days ending today. */
  current: number;
  /** Longest run in the lookback window, excluding the one still running. */
  best: number;
}

export function computeStreak(db: Db, habit: HabitRow, today: LocalDate): number {
  return summariseStreaks(db, habit, today).current;
}

export function summariseStreaks(db: Db, habit: HabitRow, today: LocalDate): StreakSummary {
  const rows = db
    .select({ localDate: windows.localDate, status: windows.status })
    .from(windows)
    .where(
      and(eq(windows.habitId, habit.id), gte(windows.localDate, addDays(today, -LOOKBACK_DAYS))),
    )
    .all();

  if (rows.length === 0) return { current: 0, best: 0 };

  // A date is complete only if every one of its windows is done.
  const completeByDate = new Map<LocalDate, boolean>();
  for (const row of rows) {
    const done = row.status === 'satisfied' || row.status === 'skipped';
    completeByDate.set(row.localDate, (completeByDate.get(row.localDate) ?? true) && done);
  }

  const appliesOn = (date: LocalDate): boolean =>
    !habit.daysOfWeek || habit.daysOfWeek.includes(weekdayOf(date));

  let current = 0;
  let cursor = today;

  if (appliesOn(cursor) && completeByDate.get(cursor) === true) current += 1;
  cursor = addDays(cursor, -1);

  for (let step = 0; step < LOOKBACK_DAYS; step += 1) {
    // A weekday the habit does not run on is neither a success nor a break.
    if (appliesOn(cursor)) {
      if (completeByDate.get(cursor) !== true) break;
      current += 1;
    }
    cursor = addDays(cursor, -1);
  }

  return { current, best: longestRunBefore(completeByDate, appliesOn, today, current) };
}

/**
 * The longest completed run strictly before the current one, which is what
 * "your previous best" has to mean for a personal best to be meaningful.
 */
function longestRunBefore(
  completeByDate: Map<LocalDate, boolean>,
  appliesOn: (date: LocalDate) => boolean,
  today: LocalDate,
  currentStreak: number,
): number {
  const runStart = addDays(today, -currentStreak);

  let best = 0;
  let run = 0;
  let cursor = addDays(runStart, -LOOKBACK_DAYS);

  while (cursor <= runStart) {
    if (appliesOn(cursor)) {
      if (completeByDate.get(cursor) === true) {
        run += 1;
        best = Math.max(best, run);
      } else {
        run = 0;
      }
    }
    cursor = addDays(cursor, 1);
  }

  return best;
}
