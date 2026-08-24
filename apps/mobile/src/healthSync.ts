/**
 * The glue between the log and the mirror: which entries to offer, and when.
 *
 * `health.ts` decides what an entry is worth and refuses the ones it cannot
 * convert; this reads them out of the database and hands them over. Split that
 * way because everything in the other file runs in Node with no device, and this
 * one is SQL.
 *
 * The platform adapter is reached through a dynamic import, for the reason
 * `sync.ts` gives about `notifications.ts`: `healthConnect.ts` pulls in
 * `react-native`, which reads Metro-only globals at module scope, so importing
 * it at the top would mean every test that so much as loads `sync.ts` needs a
 * bundler to exist. Nothing else in this file touches the platform.
 *
 * Two callers, and the second is what makes the first allowed to fail.
 *
 * `mirrorOne` runs immediately after an entry is stored, so a glass of water
 * reaches Health Connect while somebody is still looking at the phone. It is
 * after the local write, never before it, and it cannot fail the log.
 *
 * `mirrorRecent` runs on every sync and re-offers the last two days. That is not
 * a retry queue — it is the same entries again, and `clientRecordId` deduplicates
 * them — so anything a refused permission, a sleeping provider or a dead binder
 * dropped is repaired within a quarter of an hour, and nothing is ever written
 * twice. Two days rather than one because a phone that was off overnight has a
 * yesterday worth repairing, and the cost of offering an entry that is already
 * there is one binder call.
 */

import type { HabitDefinition } from '@nfc-tags/schemas';
import type { HealthSink, MirrorReport } from './health';
import { mirror, unmirror } from './health';
import { EVENTS_TABLE } from './migrations';
import { readHabits } from './snapshot';
import type { SqlDatabase } from './sql';
import { note } from './trace';

/** How far back a sync re-offers. See the note above about why it is not one. */
const CATCH_UP_MS = 48 * 60 * 60 * 1000;

interface Row {
  client_event_id: string;
  habit_key: string;
  occurred_at: number;
  value: number;
}

const NOTHING: MirrorReport = {
  written: 0,
  unconvertible: 0,
  blocked: null,
  failed: 0,
  lastError: null,
};

/** The entry just stored, offered while the person is still holding the phone. */
export async function mirrorOne(
  db: SqlDatabase,
  clientEventId: string,
  sink?: HealthSink,
): Promise<MirrorReport> {
  const rows = await db.all<Row>(
    `SELECT client_event_id, habit_key, occurred_at, value
       FROM ${EVENTS_TABLE}
      WHERE client_event_id = ? AND voided_at IS NULL`,
    [clientEventId],
  );

  return offer(db, rows, sink);
}

/**
 * Everything recent, again.
 *
 * Deliberately re-offering rather than tracking what has been sent. A "mirrored"
 * column would be a second thing to keep true — wrong after a restore, wrong
 * after a reinstall, and wrong in exactly the case it exists to cover, which is
 * a write that failed. The deduplicating key makes asking again free.
 */
export async function mirrorRecent(
  db: SqlDatabase,
  now: number,
  sink?: HealthSink,
): Promise<MirrorReport> {
  const rows = await db.all<Row>(
    `SELECT client_event_id, habit_key, occurred_at, value
       FROM ${EVENTS_TABLE}
      WHERE voided_at IS NULL AND occurred_at >= ?
      ORDER BY occurred_at`,
    [now - CATCH_UP_MS],
  );

  return offer(db, rows, sink);
}

/** Takes an entry back out of Health Connect, by the key that put it in. */
export async function unmirrorOne(clientEventId: string, sink?: HealthSink): Promise<boolean> {
  return unmirror(sink ?? (await platform()), clientEventId);
}

async function platform(): Promise<HealthSink> {
  const { healthConnect } = await import('./healthConnect');
  return healthConnect();
}

async function offer(db: SqlDatabase, rows: Row[], sink?: HealthSink): Promise<MirrorReport> {
  if (rows.length === 0) return NOTHING;

  // The habits are read once for the batch and only when there is something to
  // offer. Most phones mirror nothing, and this is on the path a log takes.
  const definitions = new Map<string, HabitDefinition>(
    (await readHabits(db)).map((habit) => [habit.key, habit.definition]),
  );

  const entries = rows.flatMap((row) => {
    const habit = definitions.get(row.habit_key);
    if (habit === undefined) return [];

    return [
      {
        habit,
        entry: {
          clientEventId: row.client_event_id,
          value: row.value,
          occurredAt: row.occurred_at,
        },
      },
    ];
  });

  // The platform is only reached once there is something to offer it, which on
  // most phones is never: a habit that opted out must not cost a module load on
  // the path a log takes.
  if (entries.every(({ habit }) => habit.health_record === undefined)) return NOTHING;

  const report = await mirror(sink ?? (await platform()), entries);

  // Swallowed by `mirror` on purpose, and recorded here for the same reason: a
  // mirror must not fail a log, and a mirror that goes short without saying so
  // is how somebody's health record quietly stops matching their app.
  if (report.failed > 0) {
    note('health: write refused', `${report.failed} of ${entries.length}: ${report.lastError}`);
  }
  if (report.blocked !== null) {
    note('health: nothing written', report.blocked);
  }
  if (report.unconvertible > 0) {
    note('health: unit not convertible', `${report.unconvertible} entries`);
  }

  return report;
}
