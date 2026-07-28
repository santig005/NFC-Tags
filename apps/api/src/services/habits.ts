/**
 * Editing a habit without rewriting its past.
 *
 * Goals are meant to move — five minutes of reading becomes ten, three gym
 * sessions become four. The whole difficulty is that a goal is not just a
 * number: it has already produced windows, some of them filled, some of them
 * referenced by reminders that have gone out, and a streak that was genuinely
 * earned under the old target.
 *
 * The rule is that **only the current day or period is rebuilt**. Yesterday
 * happened under yesterday's goal and stays that way, so a streak can never be
 * retroactively destroyed — or invented — by an edit.
 */

import { and, eq } from 'drizzle-orm';
import { applyEvent, generateWindows, resolveLocalDate } from '@nfc-tags/core';
import type { LocalDate } from '@nfc-tags/core';
import type { UpdateHabitRequest } from '@nfc-tags/schemas';
import type { Db } from '../db/client.js';
import { habits, windows } from '../db/schema.js';
import type { HabitRow, UserRow } from '../db/schema.js';
import { toCoreHabit, toCoreWindow } from '../domain/mappers.js';
import { newId } from '../ids.js';
import { findWindows } from './windows.js';

export type UpdateHabitOutcome =
  | { status: 'updated'; habit: HabitRow }
  | { status: 'not_found' }
  | { status: 'rejected'; reason: string };

export function updateHabit(
  db: Db,
  user: UserRow,
  key: string,
  patch: UpdateHabitRequest,
  now: number,
): UpdateHabitOutcome {
  const habit = db
    .select()
    .from(habits)
    .where(and(eq(habits.userId, user.id), eq(habits.key, key)))
    .get();

  if (!habit) return { status: 'not_found' };

  // A schedule of a different kind would move the habit's windows to a
  // different date key entirely, orphaning everything already recorded.
  if (patch.schedule && patch.schedule.kind !== habit.schedule.kind) {
    return {
      status: 'rejected',
      reason: `Cannot change a ${habit.schedule.kind} habit into a ${patch.schedule.kind} one — create a new habit instead`,
    };
  }

  const updated: Partial<typeof habits.$inferInsert> = {};
  if (patch.name !== undefined) updated.name = patch.name;
  if (patch.icon !== undefined) updated.icon = patch.icon;
  if (patch.color !== undefined) updated.color = patch.color;
  if (patch.unit !== undefined) updated.unit = patch.unit;
  if (patch.target_value !== undefined) updated.targetValue = patch.target_value;
  if (patch.step_value !== undefined) updated.stepValue = patch.step_value;
  if (patch.schedule !== undefined) updated.schedule = patch.schedule;
  if (patch.reminders !== undefined) updated.reminders = patch.reminders;
  if (patch.dedupe_seconds !== undefined) updated.dedupeSeconds = patch.dedupe_seconds;
  if (patch.backfill_hours !== undefined) updated.backfillHours = patch.backfill_hours;
  if (patch.days_of_week !== undefined) updated.daysOfWeek = patch.days_of_week;
  if (patch.active !== undefined) updated.active = patch.active;

  db.update(habits).set(updated).where(eq(habits.id, habit.id)).run();

  const next = db.select().from(habits).where(eq(habits.id, habit.id)).get();
  if (!next) return { status: 'not_found' };

  const localDate = resolveLocalDate(now, user.timezone, user.dayStart);
  rebuildWindows(db, user, next, localDate, now);

  return { status: 'updated', habit: next };
}

/**
 * Regenerates the current day's or period's windows against the new goal,
 * preserving how much has already been logged.
 *
 * Surplus windows are marked `skipped` rather than deleted: reminders already
 * sent reference those rows, and a skipped window never counts against a
 * streak, so shrinking a goal cannot punish someone for the windows that no
 * longer exist.
 */
export function rebuildWindows(
  db: Db,
  user: UserRow,
  habit: HabitRow,
  localDate: LocalDate,
  now: number,
): void {
  const existing = findWindows(db, habit, localDate);
  const alreadyLogged = existing.reduce((sum, window) => sum + window.filledValue, 0);

  const plans = generateWindows({
    habit: toCoreHabit(habit),
    localDate,
    timezone: user.timezone,
    dayStart: user.dayStart,
  });

  db.transaction((tx) => {
    for (const plan of plans) {
      const match = existing.find((window) => window.idx === plan.index);

      if (match) {
        tx.update(windows)
          .set({
            opensAt: plan.opens_at,
            dueAt: plan.due_at,
            expectedValue: plan.expected_value,
            filledValue: 0,
            status: 'pending',
            satisfiedAt: null,
          })
          .where(eq(windows.id, match.id))
          .run();
      } else {
        tx.insert(windows)
          .values({
            id: newId(),
            userId: user.id,
            habitId: habit.id,
            localDate: plan.local_date,
            idx: plan.index,
            opensAt: plan.opens_at,
            dueAt: plan.due_at,
            expectedValue: plan.expected_value,
            filledValue: 0,
            status: 'pending',
            satisfiedAt: null,
            remindersSent: 0,
          })
          .onConflictDoNothing()
          .run();
      }
    }

    for (const surplus of existing.filter((window) => window.idx >= plans.length)) {
      tx.update(windows)
        .set({ status: 'skipped', filledValue: 0, satisfiedAt: null })
        .where(eq(windows.id, surplus.id))
        .run();
    }
  });

  if (alreadyLogged <= 0) return;

  // Re-spread what was already logged through the same cascade a real tap uses,
  // so the day reads exactly as if the new goal had been in place all along.
  const rebuilt = findWindows(db, habit, localDate);
  const result = applyEvent({
    habit: toCoreHabit(habit),
    windows: rebuilt.map(toCoreWindow),
    event: {
      client_event_id: `rebuild-${newId()}`,
      source: 'api',
      occurred_at: now,
      value: alreadyLogged,
    },
    now,
  });

  if (result.status !== 'applied') return;

  db.transaction((tx) => {
    for (const window of result.windows) {
      tx.update(windows)
        .set({
          filledValue: window.filled_value,
          status: window.status,
          satisfiedAt: window.satisfied_at ?? null,
        })
        .where(eq(windows.id, window.id))
        .run();
    }
  });
}
