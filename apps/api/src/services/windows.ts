/**
 * Window materialisation.
 *
 * Windows are created lazily on first touch of a local date rather than by a
 * nightly job alone. That keeps a brand-new habit usable immediately and makes
 * the API correct even if the scheduler is down.
 */

import { and, desc, eq, lt } from 'drizzle-orm';
import { generateWindows, windowDateFor } from '@nfc-tags/core';
import type { LocalDate } from '@nfc-tags/core';
import type { Db } from '../db/client.js';
import { windows } from '../db/schema.js';
import type { HabitRow, UserRow, WindowRow } from '../db/schema.js';
import { toCoreHabit } from '../domain/mappers.js';
import { coreHabitOn } from './habitVersions.js';
import { newId } from '../ids.js';

/**
 * Looks up the windows covering `localDate`. Day-scoped habits are filed under
 * the date itself; a quota is filed under its period start, so this resolves
 * the key rather than assuming one.
 */
export function findWindows(db: Db, habit: HabitRow, localDate: LocalDate): WindowRow[] {
  const key = windowDateFor(coreHabitOn(db, habit, localDate), localDate);
  return db
    .select()
    .from(windows)
    .where(and(eq(windows.habitId, habit.id), eq(windows.localDate, key)))
    .orderBy(windows.idx)
    .all();
}

/**
 * The anchor a `periodic` schedule counts its interval from: the last
 * completion *before* the day being generated.
 *
 * The same bug the phone had, and the same fix — see the note on its twin in
 * `apps/mobile/src/engine.ts`. Reachable here through a correction, which
 * materialises whatever past day it is dated to.
 *
 * Strictly before, never on: a day that was itself completed must still be able
 * to generate the window that completion lives in.
 */
function lastCompletedDate(db: Db, habitId: string, before: LocalDate): LocalDate | undefined {
  const row = db
    .select({ localDate: windows.localDate })
    .from(windows)
    .where(
      and(
        eq(windows.habitId, habitId),
        eq(windows.status, 'satisfied'),
        lt(windows.localDate, before),
      ),
    )
    .orderBy(desc(windows.localDate))
    .limit(1)
    .get();
  return row?.localDate;
}

export function ensureWindows(
  db: Db,
  user: UserRow,
  habit: HabitRow,
  localDate: LocalDate,
): WindowRow[] {
  const existing = findWindows(db, habit, localDate);
  if (existing.length > 0) return existing;

  const plans = generateWindows({
    habit: coreHabitOn(db, habit, localDate),
    localDate,
    timezone: user.timezone,
    dayStart: user.dayStart,
    lastCompletedDate: lastCompletedDate(db, habit.id, localDate),
  });

  // An empty plan is a real answer: the habit does not apply today.
  if (plans.length === 0) return [];

  const rows = plans.map((plan) => ({
    id: newId(),
    userId: user.id,
    habitId: habit.id,
    // The generator decides which date a window belongs to — a quota window
    // spans a period and is filed under its first day.
    localDate: plan.local_date,
    idx: plan.index,
    opensAt: plan.opens_at,
    dueAt: plan.due_at,
    expectedValue: plan.expected_value,
    filledValue: 0,
    status: 'pending' as const,
    satisfiedAt: null,
    remindersSent: 0,
  }));

  // Two simultaneous taps can both reach this point. The unique index on
  // (habit, date, index) makes the loser a no-op rather than a duplicate day,
  // so both re-read the same materialised set.
  db.insert(windows).values(rows).onConflictDoNothing().run();

  return findWindows(db, habit, localDate);
}
