/**
 * The last answer the server gave, kept so the app has something to show when
 * it cannot reach it.
 *
 * The server is a laptop on the same Wi-Fi. It is off at night, off when the lid
 * is closed, and unreachable from anywhere else — so "cannot reach the server"
 * is the normal state of this app, not its failure mode. A dashboard that goes
 * blank in that state is a dashboard that is empty most of the time.
 *
 * Two rules keep it honest. Every entry is stamped with when it arrived, and
 * every screen showing one says so. And nothing here is ever a source of truth:
 * the queue holds what has not been sent, the server holds what has, and this
 * holds a photograph of the second one.
 */

import { CACHE_TABLE } from './migrations';
import type { SqlDatabase } from './sql';

export interface Cached<T> {
  value: T;
  /** When the server answered, not when this was read. */
  fetchedAt: number;
}

export async function readCache<T>(db: SqlDatabase, key: string): Promise<Cached<T> | null> {
  const rows = await db.all<{ value: string; fetched_at: number }>(
    `SELECT value, fetched_at FROM ${CACHE_TABLE} WHERE key = ?`,
    [key],
  );

  const row = rows[0];
  if (!row) return null;

  try {
    return { value: JSON.parse(row.value) as T, fetchedAt: row.fetched_at };
  } catch {
    // A payload written by an older version of the app, or a truncated write.
    // Treated as absent: a stale shape rendering into a crash would be a worse
    // outcome than one fetch.
    return null;
  }
}

export async function writeCache(
  db: SqlDatabase,
  key: string,
  value: unknown,
  fetchedAt: number,
): Promise<void> {
  await db.run(
    `INSERT INTO ${CACHE_TABLE} (key, value, fetched_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, fetched_at = excluded.fetched_at`,
    [key, JSON.stringify(value), fetchedAt],
  );
}
