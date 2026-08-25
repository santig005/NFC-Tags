/**
 * Taking a copy of everything the engine needs, and keeping it.
 *
 * This is the first half of the inversion in `docs/moving-the-engine.md`: the
 * phone stops being a client that displays the server's answer and starts
 * holding the inputs that answer is derived from. Nothing computes anything
 * locally yet — that is phase 2 — but after this runs, everything needed to is
 * on the device.
 *
 * Two rules shape the whole file.
 *
 * **Importing is idempotent.** Every write is an upsert keyed by something the
 * server and the phone already agree on: a habit's `key`, an event's
 * `client_event_id`. Running an import twice, or against a snapshot that
 * overlaps one already applied, converges rather than accumulates. That matters
 * more than it sounds: the import will eventually run on a schedule, on a
 * connection that drops, and a half-applied snapshot must be safe to re-apply.
 *
 * **The local log is a superset, never a subset.** The snapshot carries what the
 * server knows. The phone may hold taps the server has not seen — sitting in the
 * queue, captured offline — and an import must not erase them. So it inserts and
 * updates; it never deletes an event.
 */

import { isBouncedRead } from '@nfc-tags/core';
import type { ExportResponse, HabitDefinition } from '@nfc-tags/schemas';
import { toHabitPlan } from '@nfc-tags/schemas';
import { EVENTS_TABLE, HABITS_TABLE, SETTINGS_TABLE } from './migrations';
import type { SqlDatabase } from './sql';
import { ensureBackfilled, fromWire, upsertVersion } from './versions';

/** The day's shape, as the engine needs it. Mirrors the server's `users` row. */
export interface Profile {
  timezone: string;
  dayStart: string;
  quietFrom: string | null;
  quietTo: string | null;
}

export interface StoredHabit {
  id: string;
  key: string;
  definition: HabitDefinition;
  archivedAt: number | null;
  createdAt: number;
}

export interface StoredEvent {
  clientEventId: string;
  habitKey: string;
  source: string;
  occurredAt: number;
  value: number;
  voidedAt: number | null;
}

export interface ImportResult {
  habits: number;
  events: number;
  /** Entries already on the device that the snapshot did not mention. */
  localOnly: number;
  /**
   * Habits that had no plan on record and were given one from their current
   * definition. Non-zero on the first import after versioning, and on any
   * import from a server that does not send versions yet. Zero thereafter — a
   * number that keeps climbing means the two sides are not converging.
   */
  backfilled: number;
}

const PROFILE_KEYS = {
  timezone: 'profile_timezone',
  dayStart: 'profile_day_start',
  quietFrom: 'profile_quiet_from',
  quietTo: 'profile_quiet_to',
  importedAt: 'snapshot_imported_at',
} as const;

/** The profile the engine resolves days against, or null before the first import. */
export async function readProfile(db: SqlDatabase): Promise<Profile | null> {
  const rows = await db.all<{ key: string; value: string }>(
    `SELECT key, value FROM ${SETTINGS_TABLE}`,
  );
  const map = new Map(rows.map((row) => [row.key, row.value]));

  const timezone = map.get(PROFILE_KEYS.timezone);
  const dayStart = map.get(PROFILE_KEYS.dayStart);
  if (!timezone || !dayStart) return null;

  return {
    timezone,
    dayStart,
    quietFrom: map.get(PROFILE_KEYS.quietFrom) ?? null,
    quietTo: map.get(PROFILE_KEYS.quietTo) ?? null,
  };
}

/** When a snapshot was last applied. Null when none ever has been. */
export async function readImportedAt(db: SqlDatabase): Promise<number | null> {
  const rows = await db.all<{ value: string }>(
    `SELECT value FROM ${SETTINGS_TABLE} WHERE key = ?`,
    [PROFILE_KEYS.importedAt],
  );
  const raw = rows[0]?.value;
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

export async function importSnapshot(
  db: SqlDatabase,
  snapshot: ExportResponse,
  now: number,
): Promise<ImportResult> {
  await writeProfile(db, snapshot.profile);

  for (const habit of snapshot.habits) {
    // Keyed by `key`, not `id`. The key is what an event refers to and what a
    // sticker resolves to, and it is the one identifier that survives an account
    // being re-seeded — which is how this database will most often meet a habit
    // it already has under a different id.
    await db.run(
      // The `WHERE` is the superset rule applied to habits, and it is the same
      // rule the event upsert follows: a local write the server has not seen yet
      // must survive an import. Without it, editing a habit offline and then
      // syncing would push the edit up, and — if the push failed while the export
      // succeeded — pull the old definition straight back over it. The flag is
      // cleared only once the server has actually been told, so this is
      // self-clearing rather than a state to reconcile later.
      `INSERT INTO ${HABITS_TABLE} (id, key, definition, archived_at, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         id          = excluded.id,
         definition  = excluded.definition,
         archived_at = excluded.archived_at,
         created_at  = excluded.created_at
       WHERE ${HABITS_TABLE}.pending_push = 0`,
      [
        habit.id,
        habit.definition.key,
        JSON.stringify(habit.definition),
        habit.archived_at === null ? null : Date.parse(habit.archived_at),
        Date.parse(habit.created_at),
      ],
    );

    // The habit's own versions, immediately after it and before anything else.
    //
    // Order is the whole of the correctness here. `ensureBackfilled` below mints
    // a first version only for a habit that has none, so the snapshot's versions
    // have to land first — otherwise the phone mints one from the definition it
    // just overwrote, stamps it with its own clock, and the two databases
    // disagree about which days are reconstructed.
    //
    // `undefined` is not an empty list. A server that predates versions sends no
    // field at all, and that says "leave what you hold alone"; an empty array
    // would say "this habit has none", which is a licence to erase.
    for (const version of habit.versions ?? []) {
      await upsertVersion(db, fromWire(habit.definition.key, version));
    }
  }

  // After every habit, and after every version the snapshot carried. Covers the
  // fresh install, the restore, and the re-seed — none of which the migration
  // could reach, because it runs before any habit exists.
  const backfilled = await ensureBackfilled(db, now);

  for (const event of snapshot.events) {
    // `occurred_at` and `value` are deliberately not updated on conflict: they
    // are facts about the tap, fixed when it happened. Only `voided_at` moves,
    // because undoing is the one thing that can happen to an entry afterwards.
    await db.run(
      `INSERT INTO ${EVENTS_TABLE}
         (client_event_id, habit_key, source, occurred_at, value, voided_at, tag_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(client_event_id) DO UPDATE SET
         voided_at = excluded.voided_at,
         -- Only ever fills a gap. A local row already knows which sticker it
         -- came from; a snapshot from a build that predates the column carries
         -- null, and letting that win would erase the provenance on re-import.
         tag_id    = COALESCE(${EVENTS_TABLE}.tag_id, excluded.tag_id)`,
      [
        event.client_event_id,
        event.habit_key,
        event.source,
        Date.parse(event.occurred_at),
        event.value,
        event.voided_at === null ? null : Date.parse(event.voided_at),
        event.tag_id,
      ],
    );
  }

  await db.run(
    `INSERT INTO ${SETTINGS_TABLE} (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [PROFILE_KEYS.importedAt, String(now)],
  );

  // What the server does not have, counted rather than subtracted.
  //
  // This used to be `countEvents() - snapshot.events.length`, and a difference
  // of two totals is exactly as honest as its two definitions agreeing — which
  // they did not. A locally voided entry still occupies a row, so a bounced read
  // the server rightly refused went on being reported as "not on the server
  // *yet*" forever, next to a headline saying everything was.
  //
  // Voided entries are excluded because they count nowhere: the phone has
  // stopped counting them and the server never had them, so there is no
  // divergence left to report. What remains is the real thing worth surfacing —
  // an entry this device counts and the server does not.
  const known = new Set(snapshot.events.map((event) => event.client_event_id));
  const rows = await db.all<{ client_event_id: string; voided_at: number | null }>(
    `SELECT client_event_id, voided_at FROM ${EVENTS_TABLE}`,
  );
  const localOnly = rows.filter(
    (row) => !known.has(row.client_event_id) && row.voided_at === null,
  ).length;

  return {
    habits: snapshot.habits.length,
    events: snapshot.events.length,
    localOnly: Math.max(0, localOnly),
    backfilled,
  };
}

/**
 * Puts an entry into the local log the moment it is made.
 *
 * The queue exists to deliver a tap; this exists to make it *count* — the engine
 * reads this table, so without it a tap would sit in the queue and the number on
 * screen would not move until a sync came back. Which is exactly the complaint
 * the whole inversion is answering.
 *
 * Keyed by `client_event_id`, so the snapshot that eventually brings the same
 * entry back from the server collapses onto this row rather than doubling it.
 */
export async function recordLocalEvent(
  db: SqlDatabase,
  event: {
    clientEventId: string;
    habitKey: string;
    source: string;
    occurredAt: number;
    value: number;
    /** The sticker this came from, when it came from one. */
    tagId?: string | null;
  },
): Promise<void> {
  await db.run(
    `INSERT INTO ${EVENTS_TABLE}
       (client_event_id, habit_key, source, occurred_at, value, voided_at, tag_id)
     VALUES (?, ?, ?, ?, ?, NULL, ?)
     ON CONFLICT(client_event_id) DO NOTHING`,
    [
      event.clientEventId,
      event.habitKey,
      event.source,
      event.occurredAt,
      event.value,
      event.tagId ?? null,
    ],
  );
}

/** Marks an entry undone locally, so the day stops counting it immediately. */
export async function voidLocalEvent(
  db: SqlDatabase,
  clientEventId: string,
  at: number,
): Promise<void> {
  await db.run(
    `UPDATE ${EVENTS_TABLE} SET voided_at = ? WHERE client_event_id = ? AND voided_at IS NULL`,
    [at, clientEventId],
  );
}

/**
 * When an entry says it happened, for callers that hold only its id.
 *
 * Exists so a write can answer "did this touch today" without the caller having
 * to carry a date down from whichever screen it came from. `null` when the row
 * is unknown, which is not an error: an entry pruned after a week, or one that
 * arrived from the browser landing, is exactly the kind this is asked about.
 */
export async function occurredAtOf(db: SqlDatabase, clientEventId: string): Promise<number | null> {
  const rows = await db.all<{ occurred_at: number }>(
    `SELECT occurred_at FROM ${EVENTS_TABLE} WHERE client_event_id = ? LIMIT 1`,
    [clientEventId],
  );

  return rows[0]?.occurred_at ?? null;
}

export async function readHabits(db: SqlDatabase): Promise<StoredHabit[]> {
  const rows = await db.all<{
    id: string;
    key: string;
    definition: string;
    archived_at: number | null;
    created_at: number;
  }>(`SELECT id, key, definition, archived_at, created_at FROM ${HABITS_TABLE} ORDER BY key`);

  return rows.flatMap((row) => {
    try {
      return [
        {
          id: row.id,
          key: row.key,
          definition: JSON.parse(row.definition) as HabitDefinition,
          archivedAt: row.archived_at,
          createdAt: row.created_at,
        },
      ];
    } catch {
      // A definition written by a build whose schema has since changed shape.
      // Skipped rather than thrown: one unreadable habit must not take the
      // dashboard down with it, and the next import replaces it.
      return [];
    }
  });
}

/**
 * The events for one habit inside an instant range, oldest first.
 *
 * Voided entries are returned and flagged rather than filtered out, for the same
 * reason the server returns them: whether an undone tap counts is the engine's
 * decision, and a reader that hides them cannot show a day's history honestly.
 */
export async function readEvents(
  db: SqlDatabase,
  habitKey: string,
  from: number,
  to: number,
): Promise<StoredEvent[]> {
  const rows = await db.all<{
    client_event_id: string;
    habit_key: string;
    source: string;
    occurred_at: number;
    value: number;
    voided_at: number | null;
  }>(
    `SELECT client_event_id, habit_key, source, occurred_at, value, voided_at
       FROM ${EVENTS_TABLE}
      WHERE habit_key = ? AND occurred_at >= ? AND occurred_at < ?
      ORDER BY occurred_at`,
    [habitKey, from, to],
  );

  return rows.map((row) => ({
    clientEventId: row.client_event_id,
    habitKey: row.habit_key,
    source: row.source,
    occurredAt: row.occurred_at,
    value: row.value,
    voidedAt: row.voided_at,
  }));
}

/**
 * When the log begins, or null if nothing has ever been recorded.
 *
 * The anchor `boundsFor` walks the calendar back to, and it is deliberately not
 * the earliest habit creation: `importSnapshot` overwrites `created_at` on every
 * sync, so a history anchored there can have its left edge moved by a sync that
 * changed nothing a person did.
 *
 * Voided entries count. Retracting a log does not unmake the fact that the app
 * was recording then, and this is only ever asked where the history starts.
 */
export async function firstRecordedAt(db: SqlDatabase): Promise<number | null> {
  const rows = await db.all<{ occurred_at: number }>(
    `SELECT occurred_at FROM ${EVENTS_TABLE} ORDER BY occurred_at LIMIT 1`,
  );
  return rows[0]?.occurred_at ?? null;
}

async function writeProfile(db: SqlDatabase, profile: ExportResponse['profile']): Promise<void> {
  const entries: [string, string | null][] = [
    [PROFILE_KEYS.timezone, profile.timezone],
    [PROFILE_KEYS.dayStart, profile.day_start],
    [PROFILE_KEYS.quietFrom, profile.quiet_from],
    [PROFILE_KEYS.quietTo, profile.quiet_to],
  ];

  for (const [key, value] of entries) {
    if (value === null) {
      await db.run(`DELETE FROM ${SETTINGS_TABLE} WHERE key = ?`, [key]);
      continue;
    }
    await db.run(
      `INSERT INTO ${SETTINGS_TABLE} (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [key, value],
    );
  }
}

async function _countEvents(db: SqlDatabase): Promise<number> {
  const rows = await db.all<{ n: number }>(`SELECT COUNT(*) AS n FROM ${EVENTS_TABLE}`);
  return rows[0]?.n ?? 0;
}

/**
 * Writes a habit this device is the author of.
 *
 * Marked `pending_push`, which is what makes the sweep in `sync.ts` pick it up
 * before the next drain. The flag is cleared only when the server has actually
 * been told — being offline leaves it set, and the entries logged against the
 * habit wait behind it rather than going out to a server that would refuse them.
 *
 * The version is written in the same call, because a habit and what it asks for
 * arrive together or the day cannot be generated at all. `origin: 'asserted'` —
 * somebody chose this, here, now.
 */
export async function writeLocalHabit(
  db: SqlDatabase,
  habit: { id: string; key: string; definition: HabitDefinition; createdAt: number },
  effectiveFrom: string,
  now: number,
): Promise<void> {
  await db.run(
    `INSERT INTO ${HABITS_TABLE} (id, key, definition, archived_at, created_at, pending_push)
     VALUES (?, ?, ?, NULL, ?, 1)
     ON CONFLICT(key) DO UPDATE SET
       definition   = excluded.definition,
       pending_push = 1`,
    [habit.id, habit.key, JSON.stringify(habit.definition), habit.createdAt],
  );

  await upsertVersion(db, {
    habitKey: habit.key,
    effectiveFrom,
    plan: toHabitPlan(habit.definition),
    origin: 'asserted',
    createdAt: now,
  });
}

/**
 * Archives or restores locally, and flags it to replicate.
 *
 * Never a delete: the habit's history is days that happened, and the events
 * referring to it would be left pointing at nothing.
 */
export async function setLocalArchived(
  db: SqlDatabase,
  habitKey: string,
  archivedAt: number | null,
): Promise<void> {
  await db.run(`UPDATE ${HABITS_TABLE} SET archived_at = ?, pending_push = 1 WHERE key = ?`, [
    archivedAt,
    habitKey,
  ]);
}

/**
 * Events for one habit close enough in time to be a bounced read of the same tap.
 *
 * The phone's equivalent of the server's `findRecentEvents`. Voided ones are
 * excluded: an entry the user took back cannot debounce the next one, or undoing
 * a tap would silently swallow the tap you made to replace it.
 */
export async function recentEventsFor(
  db: SqlDatabase,
  habitKey: string,
  occurredAt: number,
  spanMs: number,
): Promise<{ occurred_at: number }[]> {
  const rows = await db.all<{ occurred_at: number }>(
    `SELECT occurred_at FROM ${EVENTS_TABLE}
      WHERE habit_key = ? AND voided_at IS NULL
        AND occurred_at >= ? AND occurred_at <= ?`,
    [habitKey, occurredAt - spanMs, occurredAt + spanMs],
  );
  // Snake case here and nowhere else in this file, because it is what the core
  // rule takes — translating it per call is how the two drift.
  return rows.map((row) => ({ occurred_at: row.occurred_at }));
}

/**
 * Marks bounced reads already in the log as taken back.
 *
 * A repair, and a one-off in spirit even though it is safe to run always: until
 * the ingest path learned to debounce, every physically repeated read of a
 * sticker was recorded here and refused by the server, so the two sides
 * disagreed about those days permanently. On the device this was found on, one
 * pair seven seconds apart had been counting 500 ml that the server never had.
 *
 * `voided_at` rather than a delete, because that is what this system already
 * means by "this no longer counts": the row stays, the day stops counting it,
 * and the entry list can still show it struck through. Nothing here erases
 * evidence.
 *
 * Idempotent by construction — an already-voided row is skipped, and the ingest
 * path now prevents new ones — so it needs no flag to run once.
 */
export async function repairBouncedReads(db: SqlDatabase, now: number): Promise<number> {
  const habits = await readHabits(db);
  let repaired = 0;

  for (const habit of habits) {
    const rows = await db.all<{ client_event_id: string; source: string; occurred_at: number }>(
      `SELECT client_event_id, source, occurred_at FROM ${EVENTS_TABLE}
        WHERE habit_key = ? AND voided_at IS NULL
        ORDER BY occurred_at ASC`,
      [habit.key],
    );

    // Walked forwards, keeping what survives: the *first* of a bounced pair is
    // the real read and the later one is the echo, which is the same order the
    // server resolves them in when they arrive.
    const kept: { occurred_at: number }[] = [];
    for (const row of rows) {
      const bounced = isBouncedRead(
        { dedupe_seconds: habit.definition.dedupe_seconds },
        { source: row.source as never, occurred_at: row.occurred_at },
        kept,
      );

      if (!bounced) {
        kept.push({ occurred_at: row.occurred_at });
        continue;
      }

      await voidLocalEvent(db, row.client_event_id, now);
      repaired += 1;
    }
  }

  return repaired;
}
