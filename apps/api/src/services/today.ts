import { resolveLocalDate } from '@nfc-tags/core';
import type { TodayResponse } from '@nfc-tags/schemas';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import type { UserRow } from '../db/schema.js';
import { habits } from '../db/schema.js';
import { toProgressPayload, toWindowPayload } from '../domain/mappers.js';
import { describeHabit } from '../domain/state.js';
import { ensureWindows } from './windows.js';

/**
 * The dashboard payload. Materialising windows here as well as on ingest means
 * simply opening the app is enough to make a new habit real.
 */
export function getToday(db: Db, user: UserRow, now: number): TodayResponse {
  const localDate = resolveLocalDate(now, user.timezone, user.dayStart);

  const rows = db
    .select()
    .from(habits)
    .where(and(eq(habits.userId, user.id), eq(habits.active, true), isNull(habits.archivedAt)))
    .orderBy(habits.key)
    .all();

  return {
    local_date: localDate,
    timezone: user.timezone,
    // Enough for a client to resolve the same logical date this did, and so to
    // tell "the day has turned over" from "the answer is still current".
    day_start: user.dayStart,
    habits: rows.map((habit) => {
      const windowRows = ensureWindows(db, user, habit, localDate);
      const state = describeHabit(db, user, habit, localDate, now);

      // The window to act on: the one currently open, else the earliest still
      // owed. Both are "pending" — the difference is whether it is overdue.
      const current =
        windowRows.find((row) => row.status === 'pending' && row.dueAt > now) ??
        windowRows.find((row) => row.status === 'pending');

      return {
        habit: {
          key: habit.key,
          name: habit.name,
          type: habit.type,
          ...(habit.icon ? { icon: habit.icon } : {}),
          ...(habit.color ? { color: habit.color } : {}),
        },
        progress: toProgressPayload(state.progress),
        message: state.message,
        current_window_id: current?.id ?? null,
        streak_days: state.streakDays,
        // The day's shape, not just its totals: a client can only draw where a
        // window sits and which one was missed if it is told.
        windows: windowRows.map(toWindowPayload),
      };
    }),
  };
}
