/**
 * What a window set actually holds — the sum of every entry that still counts.
 *
 * Windows are the plan and they fill to what was planned, so a sixth serving
 * against a five-serving goal is stored with nowhere to land. Summing windows
 * therefore answers "how much of the plan happened", which is the right input
 * for `behind_by` and the wrong one for "how much did I drink". Recording
 * something and then not counting it is the worst of the available failures,
 * because nothing on screen ever surfaces the discrepancy.
 *
 * So this is the other half of `computeProgress`, and it lives here rather than
 * in the engine because it is a query: which local date an instant belongs to
 * depends on a timezone and a day boundary, and that is not arithmetic SQL can
 * express.
 */

import { and, eq, gte, inArray, isNull, lte } from 'drizzle-orm';
import { addDays, resolveLocalDate, toInstant, windowDateFor } from '@nfc-tags/core';
import type { LocalDate } from '@nfc-tags/core';
import type { Db } from '../db/client.js';
import { events } from '../db/schema.js';
import type { HabitRow, UserRow } from '../db/schema.js';
import { coreHabitFrom, coreHabitOn, planAt, versionsOf } from './habitVersions.js';

/**
 * How far either side of a window set to look for the events belonging to it.
 *
 * The bounds are instants and the grouping is by local date, so the query is
 * deliberately generous and the exact match is made in memory. The slack only
 * has to outlast a day-start offset and a DST shift.
 */
const EVENT_SEARCH_SLACK_MS = 48 * 60 * 60 * 1000;

/** Totals per habit, then per the local date its window set is filed under. */
export type LoggedTotals = Map<string, Map<LocalDate, number>>;

export interface InstantRange {
  from: number;
  to: number;
}

/**
 * One query for every habit and every date in the range. A per-day loop would
 * turn a quarter of calendar history into ninety round trips.
 */
export function loggedTotals(
  db: Db,
  user: UserRow,
  habitRows: HabitRow[],
  range: InstantRange,
): LoggedTotals {
  const totals: LoggedTotals = new Map();
  if (habitRows.length === 0) return totals;

  const rows = db
    .select({ habitId: events.habitId, value: events.value, occurredAt: events.occurredAt })
    .from(events)
    .where(
      and(
        eq(events.userId, user.id),
        inArray(
          events.habitId,
          habitRows.map((habit) => habit.id),
        ),
        // Only what counts: a duplicate was never applied, and a voided entry
        // has been taken back.
        eq(events.status, 'applied'),
        isNull(events.voidedAt),
        gte(events.occurredAt, range.from - EVENT_SEARCH_SLACK_MS),
        lte(events.occurredAt, range.to + EVENT_SEARCH_SLACK_MS),
      ),
    )
    .all();

  // Versions once per habit, plans resolved per event below. This call buckets
  // entries spanning a whole range, and each one has to be filed under the plan
  // in force on *its own* date: a quota whose period moved between versions
  // belongs to a different key than today's schedule would give it.
  const byHabit = new Map(
    habitRows.map((habit) => [habit.id, { row: habit, versions: versionsOf(db, habit.id) }]),
  );

  for (const row of rows) {
    const entry = byHabit.get(row.habitId);
    if (!entry) continue;

    const eventDate = resolveLocalDate(row.occurredAt, user.timezone, user.dayStart);
    const core = coreHabitFrom(entry.row, planAt(entry.versions, eventDate));

    // A quota's window set spans a period and is filed under its first day, so
    // the key is resolved rather than assumed to be the event's own date.
    const key = windowDateFor(core, eventDate);

    let byDate = totals.get(row.habitId);
    if (!byDate) {
      byDate = new Map();
      totals.set(row.habitId, byDate);
    }
    byDate.set(key, round((byDate.get(key) ?? 0) + row.value));
  }

  return totals;
}

/** The same answer for one habit on one date. */
export function loggedTotal(
  db: Db,
  user: UserRow,
  habit: HabitRow,
  localDate: LocalDate,
  range: InstantRange,
): number {
  const key = windowDateFor(coreHabitOn(db, habit, localDate), localDate);
  return loggedTotals(db, user, [habit], range).get(habit.id)?.get(key) ?? 0;
}

/**
 * The instants a window set covers.
 *
 * Taken from the windows themselves when there are any, which is exact and
 * spans a quota's whole period. With none — a habit that does not apply today,
 * a date before it existed — the local day is the honest fallback, and the
 * slack above covers the rest.
 */
export function rangeOf(
  windows: { opensAt: number; dueAt: number }[],
  fallback: InstantRange,
): InstantRange {
  if (windows.length === 0) return fallback;

  return {
    from: Math.min(...windows.map((window) => window.opensAt)),
    to: Math.max(...windows.map((window) => window.dueAt)),
  };
}

/** The instants one local day covers, from the user's own day boundary. */
export function localDayRange(user: UserRow, localDate: LocalDate): InstantRange {
  return {
    from: toInstant(localDate, user.dayStart, user.timezone),
    to: toInstant(addDays(localDate, 1), user.dayStart, user.timezone),
  };
}

function round(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}
