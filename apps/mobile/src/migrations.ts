/**
 * The app's local schema, and the only place that knows what version it is at.
 *
 * Two tables, and they are here together because they share a database file and
 * therefore share a version counter. Splitting the list per feature would mean
 * two counters over one `user_version`, which is the kind of thing that works
 * until the day it silently does not.
 */

import type { SqlDatabase } from './sql';

export const QUEUE_TABLE = 'queue';
export const SETTINGS_TABLE = 'settings';
export const CACHE_TABLE = 'cache';

/**
 * The three the engine needs to compute a day without asking anyone.
 *
 * `habits` and `events` are the inputs — definitions and the log. `windows` is
 * derived from them and stored anyway, because generating one needs the habit
 * config that was in effect on that date, and re-deriving a year of days on
 * every read would be the one expensive thing in an otherwise cheap model.
 *
 * Note what is *not* here: streaks, progress, "behind by". Anything computable
 * from these three in a single indexed pass is computed on read, so it can never
 * disagree with the log — see docs/moving-the-engine.md §3.2.
 */
export const HABITS_TABLE = 'habits';
export const EVENTS_TABLE = 'events';
export const WINDOWS_TABLE = 'windows';

/**
 * What the habit asked for, and from when.
 *
 * The comment above `windows` says a window row is stored because generating one
 * "needs the habit config that was in effect on that date". This table is that
 * config. Once it exists a window row stops being the only record of the plan
 * and becomes what it always looked like — a cache of a pure function of the log
 * and the versions. See docs/goals-that-evolve.md §1.
 */
export const VERSIONS_TABLE = 'habit_versions';

/**
 * What a sticker means — written here, replicated outwards.
 *
 * It began as a cache. `labels.json` already held `id → display name` for the
 * Kotlin toast; the habit each sticker stood for was fetched and thrown away,
 * which stopped being tenable the moment the day was computed here — without
 * this table a tap is captured, queued and invisible until a round trip
 * attributes it, and on a phone whose server is asleep that is never.
 *
 * It is no longer a cache. Once ids are minted on this device the phone is the
 * only place a new binding exists, so the rows are owned here and `pending_push`
 * marks the ones the server has yet to be told about — the same arrangement
 * `habits` arrived at, for the same reason.
 */
export const BINDINGS_TABLE = 'tag_bindings';

/**
 * Ordered and append-only. Each entry runs once, on a database whose
 * `user_version` is below its index. Never edit one that has shipped — the
 * phones that already ran it will not run it again.
 */
const MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS ${QUEUE_TABLE} (
     client_event_id        TEXT PRIMARY KEY NOT NULL,
     kind                   TEXT,
     target_client_event_id TEXT,
     tag_id                 TEXT,
     habit_key              TEXT,
     value                  REAL,
     source                 TEXT    NOT NULL,
     occurred_at            INTEGER NOT NULL,
     status                 TEXT    NOT NULL,
     attempts               INTEGER NOT NULL DEFAULT 0,
     next_attempt_at        INTEGER NOT NULL,
     last_error             TEXT
   );
   -- Covers the drain query end to end: the filter, then the ordering.
   CREATE INDEX IF NOT EXISTS idx_queue_due
     ON ${QUEUE_TABLE} (status, next_attempt_at, occurred_at);`,

  `CREATE TABLE IF NOT EXISTS ${SETTINGS_TABLE} (
     key   TEXT PRIMARY KEY NOT NULL,
     value TEXT NOT NULL
   );`,

  // The last answer the server gave, so opening the app with the server
  // unreachable shows the day as of a stated moment rather than nothing at all.
  // Deliberately not the source of truth: it is stamped and displayed as stale.
  `CREATE TABLE IF NOT EXISTS ${CACHE_TABLE} (
     key        TEXT PRIMARY KEY NOT NULL,
     value      TEXT    NOT NULL,
     fetched_at INTEGER NOT NULL
   );`,

  // The engine's own tables. Written by an import from the server today; owned
  // outright once the day is computed here rather than fetched.
  `CREATE TABLE IF NOT EXISTS ${HABITS_TABLE} (
     id          TEXT PRIMARY KEY NOT NULL,
     key         TEXT    NOT NULL UNIQUE,
     -- The habit definition verbatim, as the shared schema defines it. Stored
     -- whole rather than as columns because it is validated by that schema on
     -- the way in and handed to core untouched on the way out; splitting it
     -- would mean a migration here every time a schedule gains a field.
     definition  TEXT    NOT NULL,
     archived_at INTEGER,
     created_at  INTEGER NOT NULL
   );

   CREATE TABLE IF NOT EXISTS ${EVENTS_TABLE} (
     -- The key generated at the tap. Primary key here for the same reason it is
     -- one on the server: replaying an import, or draining a queue twice, must
     -- collapse rather than double-count.
     client_event_id TEXT PRIMARY KEY NOT NULL,
     habit_key       TEXT    NOT NULL,
     source          TEXT    NOT NULL,
     occurred_at     INTEGER NOT NULL,
     value           REAL    NOT NULL,
     voided_at       INTEGER
   );
   -- Replaying a day reads one habit over one instant range, in order.
   CREATE INDEX IF NOT EXISTS idx_events_habit_time
     ON ${EVENTS_TABLE} (habit_key, occurred_at);

   CREATE TABLE IF NOT EXISTS ${WINDOWS_TABLE} (
     id             TEXT PRIMARY KEY NOT NULL,
     habit_key      TEXT    NOT NULL,
     local_date     TEXT    NOT NULL,
     idx            INTEGER NOT NULL,
     opens_at       INTEGER NOT NULL,
     due_at         INTEGER NOT NULL,
     expected_value REAL,
     filled_value   REAL    NOT NULL DEFAULT 0,
     status         TEXT    NOT NULL,
     satisfied_at   INTEGER,
     reminders_sent INTEGER NOT NULL DEFAULT 0
   );
   -- One window per habit, date and index: rebuilding a day must replace its
   -- windows rather than accumulate a second set beside them.
   CREATE UNIQUE INDEX IF NOT EXISTS idx_windows_identity
     ON ${WINDOWS_TABLE} (habit_key, local_date, idx);
   -- The streak walk and the calendar both read a date range for one habit.
   CREATE INDEX IF NOT EXISTS idx_windows_habit_date
     ON ${WINDOWS_TABLE} (habit_key, local_date);`,

  `CREATE TABLE IF NOT EXISTS ${BINDINGS_TABLE} (
     tag_id         TEXT PRIMARY KEY NOT NULL,
     habit_key      TEXT    NOT NULL,
     -- What this particular sticker is worth, when it differs from the habit's
     -- step. A small glass by the desk and a bottle in the kitchen are the same
     -- habit at different amounts.
     value_override REAL,
     active         INTEGER NOT NULL DEFAULT 1
   );`,

  // The correction envelope, stored beside the entry it authorises.
  //
  // It has to be durable rather than rebuilt at send time: the drain can be days
  // after the assertion, and by then `entered_at` is unrecoverable and `for_date`
  // could only be re-derived from a profile that may since have changed. Without
  // it the envelope would survive the first attempt and vanish on the retry —
  // which is the attempt that matters, since a correction made offline has no
  // first attempt that lands.
  //
  // JSON rather than two columns: it is one indivisible assertion, it is never
  // queried by its parts, and it goes to the wire as an object.
  `ALTER TABLE ${QUEUE_TABLE} ADD COLUMN correction TEXT;`,

  // What the habit was asking for, over a run of dates.
  //
  // Schema only, and that is a decision rather than an omission. Minting the
  // first version for habits that predate this table cannot live here: `migrate`
  // runs at cold start, before any snapshot has been imported, so on a fresh
  // install this statement would see an empty `habits` table and every habit
  // arriving later would be version-less forever. The mint is a JS pass in
  // `versions.ts`, which runs at every point a habit can enter.
  //
  // This entry can never be edited once it has shipped, so it deliberately
  // contains nothing that could ever need editing — no data, no dependence on
  // the profile, no reading of another table.
  `CREATE TABLE IF NOT EXISTS ${VERSIONS_TABLE} (
     habit_key      TEXT    NOT NULL,
     -- A local date. A goal is a property of a day; an instant would make
     -- window generation depend on the time of day a goal was edited, and a day
     -- would have two plans in it.
     effective_from TEXT    NOT NULL,
     -- The versioned subset of the definition, as JSON. Stored whole for the
     -- same reason the definition is: it is validated by the shared schema on
     -- the way in and handed to core untouched on the way out.
     plan           TEXT    NOT NULL,
     -- 'asserted' | 'backfilled'. A claim that it was always this way has to be
     -- labelled as one.
     origin         TEXT    NOT NULL,
     created_at     INTEGER NOT NULL
   );
   -- One version per distinct effective date, never one per edit: two versions
   -- sharing a date means one of them owns zero days, which exists only to be a
   -- bug in ORDER BY effective_from DESC LIMIT 1. An edit upserts.
   CREATE UNIQUE INDEX IF NOT EXISTS idx_versions_identity
     ON ${VERSIONS_TABLE} (habit_key, effective_from);`,

  // A habit written here that the server has not been told about yet.
  //
  // The replication channel used to carry only events, so a habit could only
  // ever arrive *down*. Now that the phone is the writer it has to go up too,
  // and the order is not optional: an event referring to a habit the server does
  // not know comes back 422, which the queue treats as permanent. So the sweep
  // runs before the drain and the drain holds back anything still flagged here.
  //
  // A flag rather than a queue, because a habit has one current state rather
  // than a history of edits to replay: pushing it twice is pushing the same
  // thing, and the last write is the one that matters.
  `ALTER TABLE ${HABITS_TABLE} ADD COLUMN pending_push INTEGER NOT NULL DEFAULT 0;`,

  // Taps this device stopped retrying, filed as if the server had refused them.
  //
  // `rejected` used to mean two things: the server answered no, and this phone
  // gave up after twelve attempts. Only the first is permanent. The second is a
  // transport verdict — the laptop was asleep — and burying it under the same
  // status made the entries unreachable to every future drain while they went on
  // counting in the local log. On the device this was first measured, five real
  // taps had been sitting there for two days: three glasses of water, one more,
  // and a wind-down.
  //
  // Recoverable because the set is identifiable: the give-up path was the only
  // writer of that message. Anything the server actually refused carries its own
  // reason and is left exactly where it is.
  `UPDATE ${QUEUE_TABLE}
      SET status = 'stalled'
    WHERE status = 'rejected' AND last_error LIKE 'gave up after%';`,

  // What turns `tag_bindings` from a mirror of the server's list into a table
  // this phone writes.
  //
  // The comment on the table above describes a cache: `saveBindings` deleted
  // every row and wrote the server's answer back over it. That was correct
  // while the server minted every id — and it is exactly what would delete a
  // sticker written from this app on the next successful sync, silently, some
  // hours after it was written. So the columns a *writer* needs arrive first,
  // and `pending_push` is the one that matters: it is what tells the merge which
  // rows the server has simply never heard of.
  //
  // `created_at` defaults to 0 rather than to a timestamp, because a migration
  // cannot know when a row it did not write was made, and 0 sorts oldest —
  // which is true of every row that predates this.
  `ALTER TABLE ${BINDINGS_TABLE} ADD COLUMN label TEXT;
   ALTER TABLE ${BINDINGS_TABLE} ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE ${BINDINGS_TABLE} ADD COLUMN pending_push INTEGER NOT NULL DEFAULT 0;`,

  // Which sticker an entry came from.
  //
  // The log carried `habit_key` and threw the tag away, because the only screen
  // that asked "has this sticker ever worked?" asked the server, which keeps
  // `events.tag_id` of its own. Now that a tag can be minted here and the server
  // may never hear of it, that question has to be answerable from this device —
  // and it is the question the whole Stickers screen is built on: a sticker that
  // has never recorded anything is unwritten, mis-written or unstuck.
  `ALTER TABLE ${EVENTS_TABLE} ADD COLUMN tag_id TEXT;
   CREATE INDEX IF NOT EXISTS idx_events_tag
     ON ${EVENTS_TABLE} (tag_id, occurred_at);`,
];

/**
 * Applies what has not been applied yet, and returns the version left behind.
 *
 * `user_version` is a SQLite integer that costs nothing to read and survives
 * everything, which is the whole job of a migration counter here.
 */
export async function migrate(db: SqlDatabase): Promise<number> {
  const rows = await db.all<{ user_version: number }>('PRAGMA user_version');
  const current = rows[0]?.user_version ?? 0;

  for (let version = current; version < MIGRATIONS.length; version += 1) {
    const statement = MIGRATIONS[version];
    if (statement) await db.execute(statement);
  }

  if (current < MIGRATIONS.length) {
    // Interpolated because PRAGMA does not accept a bound parameter. The value
    // is an array length, so there is nothing here a caller can reach.
    await db.execute(`PRAGMA user_version = ${MIGRATIONS.length}`);
  }

  return MIGRATIONS.length;
}
