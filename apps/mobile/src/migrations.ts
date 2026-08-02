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
