/**
 * The weekly summary.
 *
 * Two weeks of history, per habit, with the engine's verdict on what changed.
 * It exists because nothing else in the system can see a habit being abandoned:
 * every reminder is about one window, and no single window is bad enough to say
 * "you have stopped doing this."
 *
 * The day-by-day reading comes from the calendar rather than being recomputed
 * here. "What counts as a day kept" is a rule that already exists, and a second
 * copy of it would eventually disagree with the first — a habit reading
 * complete on the heatmap and missed in the summary is worse than either.
 */

import { and, eq, gte, inArray, isNull, lt } from 'drizzle-orm';
import {
  addDays,
  resolveLocalDate,
  startOfWeek,
  summariseWeek,
  toInstant,
} from '@nfc-tags/core';
import type { LocalDate, PeriodTotals } from '@nfc-tags/core';
import type { CalendarDay, SummaryHabit, WeeklySummaryResponse } from '@nfc-tags/schemas';
import type { Db } from '../db/client.js';
import { coreHabitOn } from './habitVersions.js';
import { events, habits } from '../db/schema.js';
import type { HabitRow, UserRow } from '../db/schema.js';
import { toCoreHabit } from '../domain/mappers.js';
import { getCalendar } from './calendar.js';
import { summariseStreaks } from './streak.js';

const DAYS_PER_WEEK = 7;

export type SummaryOutcome =
  | { ok: true; summary: WeeklySummaryResponse }
  | { ok: false; error: 'invalid_range'; message: string };

export function getWeeklySummary(
  db: Db,
  user: UserRow,
  now: number,
  query: { week?: LocalDate },
): SummaryOutcome {
  // Weeks start on Monday. A quota carries its own `week_starts_on` for pacing,
  // but the summary is a fixed grid the habits are read against, not a per-habit
  // calendar — otherwise no two rows would cover the same days.
  const from = startOfWeek(query.week ?? localToday(user, now), 1);
  const to = addDays(from, DAYS_PER_WEEK - 1);
  const previousFrom = addDays(from, -DAYS_PER_WEEK);
  const previousTo = addDays(from, -1);

  // One call spanning both weeks: the calendar is the expensive part, and
  // asking twice would also recompute every streak twice.
  const calendar = getCalendar(db, user, now, { from: previousFrom, to });
  if (!calendar.ok) {
    return { ok: false, error: 'invalid_range', message: calendar.message };
  }

  const habitRows = liveHabits(db, user);
  const byKey = new Map(habitRows.map((row) => [row.key, row]));
  const eventCounts = countEvents(db, user, habitRows, previousFrom, to);

  const summaries: SummaryHabit[] = [];

  for (const entry of calendar.calendar.habits) {
    const row = byKey.get(entry.habit.key);
    if (!row) continue;

    const previousDays = entry.days.slice(0, DAYS_PER_WEEK);
    const currentDays = entry.days.slice(DAYS_PER_WEEK);

    const current = totalsFor(row, currentDays, eventCounts.current.get(row.id) ?? 0);
    const previous = totalsFor(row, previousDays, eventCounts.previous.get(row.id) ?? 0);

    const verdict = summariseWeek({ habit: coreHabitOn(db, row, from), current, previous });

    summaries.push({
      habit: entry.habit,
      trend: verdict.trend,
      attention: verdict.attention,
      rate: verdict.rate,
      previous_rate: verdict.previous_rate,
      delta: verdict.delta,
      opportunities: current.opportunities,
      achieved: current.achieved,
      events: current.events,
      done: round(currentDays.reduce((sum, day) => sum + day.done, 0)),
      current_streak: summariseStreaks(db, row, localToday(user, now)).current,
      message: verdict.message,
    });
  }

  return {
    ok: true,
    summary: {
      from,
      to,
      previous_from: previousFrom,
      previous_to: previousTo,
      timezone: user.timezone,
      needs_attention: rankAttention(summaries),
      habits: summaries,
    },
  };
}

/**
 * A habit's week in the terms the engine compares: chances taken out of chances
 * had.
 *
 * A quota is the exception, and has to be. Its week holds exactly one window,
 * so counting days would report "0 of 1" for a week with two of three sessions
 * done — true, and useless. Sessions are what the person did and what they can
 * act on.
 */
function totalsFor(habit: HabitRow, days: CalendarDay[], eventCount: number): PeriodTotals {
  if (habit.type === 'quota') {
    // The period's window may be filed under any day in the range, depending on
    // where the quota's own week starts, so it is found rather than assumed.
    const period = days.find((day) => day.windows_total > 0);
    const target = period?.target ?? 0;

    return {
      opportunities: target,
      // A skipped period counts as kept, matching the streak rule. Counting
      // sessions alone would report a week deliberately taken off as zero, and
      // a habit whose escape hatch gets it reported as abandoned is a habit
      // nobody will dare use the escape hatch on.
      achieved: period?.status === 'complete' ? target : Math.min(period?.done ?? 0, target),
      events: eventCount,
    };
  }

  // `none` means the habit did not apply, which is neither success nor failure.
  const applicable = days.filter((day) => day.status !== 'none');

  return {
    opportunities: applicable.length,
    achieved: applicable.filter((day) => day.status === 'complete').length,
    events: eventCount,
  };
}

function liveHabits(db: Db, user: UserRow): HabitRow[] {
  return db
    .select()
    .from(habits)
    .where(and(eq(habits.userId, user.id), eq(habits.active, true), isNull(habits.archivedAt)))
    .orderBy(habits.key)
    .all();
}

/**
 * Events per habit in each week.
 *
 * Counted separately from the calendar because a rate cannot tell silence from
 * failure: a habit logged every day and never completed, and a habit not
 * touched at all, both read as zero days kept. Only the second one has been
 * abandoned.
 */
function countEvents(
  db: Db,
  user: UserRow,
  habitRows: HabitRow[],
  previousFrom: LocalDate,
  to: LocalDate,
): { current: Map<string, number>; previous: Map<string, number> } {
  const current = new Map<string, number>();
  const previous = new Map<string, number>();
  if (habitRows.length === 0) return { current, previous };

  const start = dayBoundary(user, previousFrom);
  const split = dayBoundary(user, addDays(previousFrom, DAYS_PER_WEEK));
  const end = dayBoundary(user, addDays(to, 1));

  const rows = db
    .select({ habitId: events.habitId, occurredAt: events.occurredAt })
    .from(events)
    .where(
      and(
        eq(events.userId, user.id),
        eq(events.status, 'applied'),
        inArray(
          events.habitId,
          habitRows.map((row) => row.id),
        ),
        gte(events.occurredAt, start),
        lt(events.occurredAt, end),
      ),
    )
    .all();

  for (const row of rows) {
    const bucket = row.occurredAt < split ? previous : current;
    bucket.set(row.habitId, (bucket.get(row.habitId) ?? 0) + 1);
  }

  return { current, previous };
}

/** The user's day boundary on a date, which is where a logical day begins. */
function dayBoundary(user: UserRow, date: LocalDate): number {
  return toInstant(date, user.dayStart, user.timezone);
}

function localToday(user: UserRow, now: number): LocalDate {
  return resolveLocalDate(now, user.timezone, user.dayStart);
}

/** Most urgent first, and within a level the one doing worst. */
function rankAttention(summaries: SummaryHabit[]): string[] {
  const weight = { urgent: 0, watch: 1, none: 2 } as const;

  return summaries
    .filter((entry) => entry.attention !== 'none')
    .sort((a, b) => weight[a.attention] - weight[b.attention] || a.rate - b.rate)
    .map((entry) => entry.habit.key);
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
