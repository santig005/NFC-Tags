/**
 * Calendar history.
 *
 * Strictly read-only over what the materialiser already produced. A day with no
 * windows is reported as `none` rather than generated on demand: back-filling
 * windows here would invent obligations nobody ever had, and every scroll
 * through last year would rewrite that year's history.
 */

import { and, eq, gte, inArray, isNull, lte } from 'drizzle-orm';
import {
  addDays,
  computeProgress,
  daysBetween,
  resolveLocalDate,
  toInstant,
  weekdayOf,
} from '@nfc-tags/core';
import type { LocalDate } from '@nfc-tags/core';
import type { CalendarDay, CalendarQuery, CalendarResponse, DayStatus } from '@nfc-tags/schemas';
import type { Db } from '../db/client.js';
import { habits, windows } from '../db/schema.js';
import type { HabitRow, UserRow, WindowRow } from '../db/schema.js';
import { toCoreHabit, toCoreWindow } from '../domain/mappers.js';
import { loggedTotals } from './logged.js';
import { summariseStreaks } from './streak.js';

/** Roughly a quarter — enough for the usual heatmap without asking for it. */
const DEFAULT_RANGE_DAYS = 90;

/** A leap year. Beyond this the payload stops being something a phone renders. */
const MAX_RANGE_DAYS = 366;

export type CalendarOutcome =
  | { ok: true; calendar: CalendarResponse }
  | { ok: false; error: 'invalid_range' | 'unknown_habit'; message: string };

export function getCalendar(
  db: Db,
  user: UserRow,
  now: number,
  query: CalendarQuery,
): CalendarOutcome {
  const today = resolveLocalDate(now, user.timezone, user.dayStart);
  const to = query.to ?? today;
  const from = query.from ?? addDays(to, -(DEFAULT_RANGE_DAYS - 1));
  const span = daysBetween(from, to) + 1;

  if (span < 1) {
    return { ok: false, error: 'invalid_range', message: '"from" must not be after "to"' };
  }
  if (span > MAX_RANGE_DAYS) {
    return {
      ok: false,
      error: 'invalid_range',
      message: `Range is limited to ${MAX_RANGE_DAYS} days, asked for ${span}`,
    };
  }

  const habitRows = selectHabits(db, user, query.habit);
  if (query.habit !== undefined && habitRows.length === 0) {
    return { ok: false, error: 'unknown_habit', message: `No habit with key "${query.habit}"` };
  }

  const shell = { from, to, timezone: user.timezone };
  if (habitRows.length === 0) return { ok: true, calendar: { ...shell, habits: [] } };

  const windowsByHabit = loadWindows(db, user, habitRows, from, to);

  // History has to count a surplus for the same reason today does, and from the
  // same source — otherwise a day reads as 2.5 L on the calendar and 3 L on the
  // dashboard, and neither screen can explain the other.
  const totalsByHabit = loggedTotals(db, user, habitRows, {
    from: toInstant(from, user.dayStart, user.timezone),
    to: toInstant(addDays(to, 1), user.dayStart, user.timezone),
  });

  return {
    ok: true,
    calendar: {
      ...shell,
      habits: habitRows.map((habit) => {
        const days = buildDays(
          habit,
          windowsByHabit.get(habit.id) ?? new Map(),
          totalsByHabit.get(habit.id) ?? new Map(),
          from,
          span,
          now,
        );
        const streaks = summariseStreaks(db, habit, today);

        return {
          habit: {
            key: habit.key,
            name: habit.name,
            ...(habit.icon ? { icon: habit.icon } : {}),
            ...(habit.color ? { color: habit.color } : {}),
          },
          current_streak: streaks.current,
          best_streak: streaks.best,
          completion_rate: completionRate(days),
          days,
        };
      }),
    },
  };
}

/**
 * An explicit key resolves against every habit the user has ever had, archived
 * ones included — history is exactly what archiving preserves, so refusing to
 * show it here would defeat the point. The unfiltered listing stays limited to
 * live habits, which is what a dashboard wants.
 */
function selectHabits(db: Db, user: UserRow, key: string | undefined): HabitRow[] {
  const scope =
    key === undefined
      ? and(eq(habits.active, true), isNull(habits.archivedAt))
      : eq(habits.key, key);

  return db
    .select()
    .from(habits)
    .where(and(eq(habits.userId, user.id), scope))
    .orderBy(habits.key)
    .all();
}

/**
 * One query for the whole range, split per habit and date in memory. A day loop
 * issuing a query each would turn a year of history into 366 round trips.
 */
function loadWindows(
  db: Db,
  user: UserRow,
  habitRows: HabitRow[],
  from: LocalDate,
  to: LocalDate,
): Map<string, Map<LocalDate, WindowRow[]>> {
  const rows = db
    .select()
    .from(windows)
    .where(
      and(
        eq(windows.userId, user.id),
        inArray(
          windows.habitId,
          habitRows.map((habit) => habit.id),
        ),
        gte(windows.localDate, from),
        lte(windows.localDate, to),
      ),
    )
    .orderBy(windows.localDate, windows.idx)
    .all();

  const byHabit = new Map<string, Map<LocalDate, WindowRow[]>>();
  for (const row of rows) {
    let byDate = byHabit.get(row.habitId);
    if (!byDate) {
      byDate = new Map();
      byHabit.set(row.habitId, byDate);
    }
    const bucket = byDate.get(row.localDate);
    if (bucket) bucket.push(row);
    else byDate.set(row.localDate, [row]);
  }

  return byHabit;
}

function buildDays(
  habit: HabitRow,
  byDate: Map<LocalDate, WindowRow[]>,
  loggedByDate: Map<LocalDate, number>,
  from: LocalDate,
  span: number,
  now: number,
): CalendarDay[] {
  const coreHabit = toCoreHabit(habit);
  const days: CalendarDay[] = [];

  for (let offset = 0; offset < span; offset += 1) {
    const localDate = addDays(from, offset);
    const dayWindows = byDate.get(localDate) ?? [];
    // Progress is computed rather than counted by hand so a calendar day and a
    // dashboard day can never disagree about what "done" means.
    const progress = computeProgress({
      habit: coreHabit,
      windows: dayWindows.map(toCoreWindow),
      now,
      loggedTotal: loggedByDate.get(localDate) ?? 0,
    });

    days.push({
      local_date: localDate,
      status: appliesOn(habit, localDate) ? classify(dayWindows, now) : 'none',
      done: progress.done,
      target: progress.target,
      windows_total: progress.windows_total,
      windows_satisfied: progress.windows_satisfied,
    });
  }

  return days;
}

function appliesOn(habit: HabitRow, date: LocalDate): boolean {
  return !habit.daysOfWeek || habit.daysOfWeek.includes(weekdayOf(date));
}

function classify(dayWindows: WindowRow[], now: number): DayStatus {
  if (dayWindows.length === 0) return 'none';

  // `skipped` counts as done, matching the streak rule: the escape hatch for
  // travel and illness must not paint the day red.
  const done = dayWindows.filter(
    (row) => row.status === 'satisfied' || row.status === 'skipped',
  ).length;
  if (done === dayWindows.length) return 'complete';

  const satisfied = dayWindows.some((row) => row.status === 'satisfied');
  // Read the clock rather than the stored status, so a day still reports as
  // missed when the closing job has not run yet. While any window is open the
  // day is still winnable and reads as partial — this morning is never red.
  const settled = dayWindows.every((row) => row.dueAt <= now);

  return !satisfied && settled ? 'missed' : 'partial';
}

/** Days the habit never applied to are not failures, so they leave the ratio alone. */
function completionRate(days: CalendarDay[]): number {
  const applicable = days.filter((day) => day.status !== 'none');
  if (applicable.length === 0) return 0;

  const complete = applicable.filter((day) => day.status === 'complete').length;
  return Math.round((complete / applicable.length) * 1e4) / 1e4;
}
