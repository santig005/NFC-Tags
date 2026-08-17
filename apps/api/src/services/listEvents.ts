/**
 * What was logged, as opposed to how it is going.
 *
 * `/v1/today` returns progress per habit, which is an aggregate — and an
 * aggregate cannot be undone. Removing an accidental tap needs the taps
 * themselves, each carrying the `client_event_id` an undo is addressed by. Without
 * this endpoint the escape hatch only exists for the seconds a confirmation
 * toast is on screen, which is half an escape hatch.
 */

import type { LocalDate } from '@nfc-tags/core';
import { addDays, resolveLocalDate, toInstant } from '@nfc-tags/core';
import type { EventEntry, EventListResponse } from '@nfc-tags/schemas';
import { and, desc, eq, gte, lt } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import type { UserRow } from '../db/schema.js';
import { events, habits } from '../db/schema.js';
import { versionOn } from './habitVersions.js';

export interface ListEventsQuery {
  date?: LocalDate | undefined;
  habitKey?: string | undefined;
}

export function listEvents(
  db: Db,
  user: UserRow,
  query: ListEventsQuery,
  now: number,
): EventListResponse {
  const localDate = query.date ?? resolveLocalDate(now, user.timezone, user.dayStart);

  // A local date runs from `day_start` on that date to `day_start` on the next,
  // which is exactly what `resolveLocalDate` assigns against — so the range is
  // precise and nothing has to be re-checked in memory.
  const from = toInstant(localDate, user.dayStart, user.timezone);
  const to = toInstant(addDays(localDate, 1), user.dayStart, user.timezone);

  const rows = db
    .select({ event: events, habit: habits })
    .from(events)
    .innerJoin(habits, eq(habits.id, events.habitId))
    .where(
      and(
        eq(events.userId, user.id),
        eq(events.status, 'applied'),
        gte(events.occurredAt, from),
        lt(events.occurredAt, to),
        ...(query.habitKey ? [eq(habits.key, query.habitKey)] : []),
      ),
    )
    .orderBy(desc(events.occurredAt))
    .all();

  const entries: EventEntry[] = rows.map(({ event, habit }) => ({
    client_event_id: event.clientEventId,
    habit_key: habit.key,
    habit_name: habit.name,
    value: event.value,
    // The unit of the day being listed, not the current one. It looks like
    // presentation and is not: 2500 recorded under `ml` and rendered under a
    // later `L` reads as "2500 L". This endpoint is scoped to one local date, so
    // the version for that date is the right one for every row in the answer.
    unit: versionOn(db, habit.id, localDate)?.plan.unit ?? habit.unit,
    occurred_at: new Date(event.occurredAt).toISOString(),
    source: event.source,
    tag_id: event.tagId,
    voided: event.voidedAt !== null,
    corrected_for: event.correctedFor,
    entered_at: event.enteredAt === null ? null : new Date(event.enteredAt).toISOString(),
  }));

  return { local_date: localDate, timezone: user.timezone, entries };
}
