/**
 * Translation between database rows and the engine's domain types.
 *
 * The engine knows nothing about the database and vice versa. Everything that
 * bridges them lives here, so swapping SQLite for Postgres later touches this
 * file and the repositories, and nothing else.
 */

import type { Habit, HabitWindow, Progress } from '@nfc-tags/core';
import type { ProgressPayload, TodayWindow } from '@nfc-tags/schemas';
import type { HabitRow, WindowRow } from '../db/schema.js';

export function toCoreHabit(row: HabitRow): Habit {
  return {
    id: row.id,
    key: row.key,
    type: row.type,
    schedule: row.schedule,
    unit: row.unit,
    target_value: row.targetValue,
    step_value: row.stepValue,
    reminders: row.reminders ?? undefined,
    dedupe_seconds: row.dedupeSeconds,
    backfill_hours: row.backfillHours,
    days_of_week: row.daysOfWeek ?? undefined,
    active: row.active,
  };
}

export function toCoreWindow(row: WindowRow): HabitWindow {
  return {
    id: row.id,
    habit_id: row.habitId,
    local_date: row.localDate,
    index: row.idx,
    opens_at: row.opensAt,
    due_at: row.dueAt,
    expected_value: row.expectedValue,
    filled_value: row.filledValue,
    status: row.status,
    satisfied_at: row.satisfiedAt,
    reminders_sent: row.remindersSent,
  };
}

/**
 * A window as a client draws it. `reminders_sent` and the ids around it stay
 * server-side: nothing on a screen is a function of how often someone was
 * nagged.
 */
export function toWindowPayload(row: WindowRow): TodayWindow {
  return {
    id: row.id,
    index: row.idx,
    opens_at: new Date(row.opensAt).toISOString(),
    due_at: new Date(row.dueAt).toISOString(),
    expected_value: row.expectedValue,
    filled_value: row.filledValue,
    status: row.status,
  };
}

/** Instants become ISO strings at the boundary; the wire has no epoch millis. */
export function toProgressPayload(progress: Progress): ProgressPayload {
  return {
    done: progress.done,
    target: progress.target,
    unit: progress.unit,
    behind_by: progress.behind_by,
    remaining: progress.remaining,
    next_due_at: progress.next_due_at === null ? null : new Date(progress.next_due_at).toISOString(),
    windows_satisfied: progress.windows_satisfied,
    windows_total: progress.windows_total,
  };
}
