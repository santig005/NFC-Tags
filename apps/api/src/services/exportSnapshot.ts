/**
 * Everything needed to run the engine somewhere that is not this process.
 *
 * The rest of the API answers questions. This hands over the inputs those
 * answers are derived from — the profile that defines a day, the habit
 * definitions that generate windows, and the event log — so that a client
 * holding them can compute every other endpoint for itself.
 *
 * That is the whole of what `docs/moving-the-engine.md` phase 1 needs, and it is
 * also the shape a backup takes in phase 5. One endpoint serves both, because
 * they are the same request: give me the facts, not your reading of them.
 *
 * What is deliberately absent: windows. They are derived from the three things
 * here, and shipping them would mean two copies of a computation that must agree
 * — exactly the "two opinions" problem the architecture is being changed to
 * avoid. A client materialises its own.
 */

import type { ExportedEvent, ExportedHabit, ExportResponse } from '@nfc-tags/schemas';
import { and, asc, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import type { HabitRow, UserRow } from '../db/schema.js';
import { events, habits } from '../db/schema.js';
import { toDefinition } from '../domain/mappers.js';
import { versionsOf } from './habitVersions.js';

export function exportSnapshot(db: Db, user: UserRow, now: number): ExportResponse {
  const habitRows = db
    .select()
    .from(habits)
    .where(eq(habits.userId, user.id))
    .orderBy(asc(habits.key))
    .all();

  const eventRows = db
    .select({ event: events, habitKey: habits.key })
    .from(events)
    .innerJoin(habits, eq(habits.id, events.habitId))
    .where(
      and(
        eq(events.userId, user.id),
        // Duplicates and rejections are audit trail. Replaying a duplicate would
        // change nothing, and replaying a rejection would re-run a decision the
        // engine already made against state that no longer exists.
        eq(events.status, 'applied'),
      ),
    )
    // Oldest first: an importer that replays in order never has to sort, and one
    // that does not replay is unaffected by the order it arrived in.
    .orderBy(asc(events.occurredAt))
    .all();

  return {
    exported_at: new Date(now).toISOString(),
    profile: {
      timezone: user.timezone,
      day_start: user.dayStart,
      quiet_from: user.quietFrom,
      quiet_to: user.quietTo,
    },
    // Archived habits are included. Their history exists, and a client that
    // dropped them would hold events it could not attribute to anything.
    habits: habitRows.map((row) => toExportedHabit(db, row)),
    events: eventRows.map(
      ({ event, habitKey }): ExportedEvent => ({
        client_event_id: event.clientEventId,
        habit_key: habitKey,
        source: event.source,
        occurred_at: new Date(event.occurredAt).toISOString(),
        value: event.value,
        voided_at: event.voidedAt === null ? null : new Date(event.voidedAt).toISOString(),
        tag_id: event.tagId,
        // A restore has to arrive knowing which days were reconstructed. Dropping
        // these would launder a hand-made entry into an observed one, and the
        // export is exactly where that would go unnoticed.
        corrected_for: event.correctedFor,
        entered_at: event.enteredAt === null ? null : new Date(event.enteredAt).toISOString(),
      }),
    ),
  };
}

function toExportedHabit(db: Db, row: HabitRow): ExportedHabit {
  return {
    id: row.id,
    archived_at: row.archivedAt === null ? null : new Date(row.archivedAt).toISOString(),
    created_at: new Date(row.createdAt).toISOString(),
    definition: toDefinition(row),
    /**
     * Every plan this habit has had, oldest first.
     *
     * The header above says windows are absent because they are derived from
     * what is here. That stays true only with these: once a window is a cache of
     * a pure function of (log, versions), a snapshot carrying habits and events
     * alone hands over half the inputs, and a restore would rebuild every past
     * day from today's goal — manufacturing a past, through the one path meant
     * to preserve it.
     */
    versions: versionsOf(db, row.id).map((version) => ({
      effective_from: version.effectiveFrom,
      plan: version.plan,
      origin: version.origin,
      created_at: new Date(version.createdAt).toISOString(),
    })),
  };
}
