import { and, eq, isNull } from 'drizzle-orm';
import { buildProgressMessage, computeProgress, resolveLocalDate } from '@nfc-tags/core';
import type { TodayResponse } from '@nfc-tags/schemas';
import type { Db } from '../db/client.js';
import { habits } from '../db/schema.js';
import type { UserRow } from '../db/schema.js';
import { toCoreHabit, toCoreWindow, toProgressPayload } from '../domain/mappers.js';
import { ensureWindows } from './windows.js';
import { computeStreak } from './streak.js';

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
    habits: rows.map((habit) => {
      const windowRows = ensureWindows(db, user, habit, localDate);
      const coreWindows = windowRows.map(toCoreWindow);
      const progress = computeProgress({ habit: toCoreHabit(habit), windows: coreWindows, now });

      // The window to act on: the one currently open, else the earliest still
      // owed. Both are "pending" — the difference is whether it is overdue.
      const current =
        windowRows.find((row) => row.status === 'pending' && row.dueAt > now) ??
        windowRows.find((row) => row.status === 'pending');

      return {
        habit: {
          key: habit.key,
          name: habit.name,
          ...(habit.icon ? { icon: habit.icon } : {}),
          ...(habit.color ? { color: habit.color } : {}),
        },
        progress: toProgressPayload(progress),
        message: buildProgressMessage({ progress }),
        current_window_id: current?.id ?? null,
        streak_days: computeStreak(db, habit, localDate),
      };
    }),
  };
}
