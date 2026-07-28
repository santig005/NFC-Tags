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

export function computeStreak(db: Db, habit: HabitRow, today: LocalDate): number {
  const rows = db
    .select({ localDate: windows.localDate, status: windows.status })
    .from(windows)
    .where(
      and(eq(windows.habitId, habit.id), gte(windows.localDate, addDays(today, -LOOKBACK_DAYS))),
    )
    .all();

  if (rows.length === 0) return 0;

  // A date is complete only if every one of its windows is done.
  const completeByDate = new Map<LocalDate, boolean>();
  for (const row of rows) {
    const done = row.status === 'satisfied' || row.status === 'skipped';
    completeByDate.set(row.localDate, (completeByDate.get(row.localDate) ?? true) && done);
  }

  const appliesOn = (date: LocalDate): boolean =>
    !habit.daysOfWeek || habit.daysOfWeek.includes(weekdayOf(date));

  let streak = 0;
  let cursor = today;

  if (appliesOn(cursor) && completeByDate.get(cursor) === true) streak += 1;
  cursor = addDays(cursor, -1);

  for (let step = 0; step < LOOKBACK_DAYS; step += 1) {
    // A weekday the habit does not run on is neither a success nor a break.
    if (appliesOn(cursor)) {
      if (completeByDate.get(cursor) !== true) break;
      streak += 1;
    }
    cursor = addDays(cursor, -1);
  }

  return streak;
}
