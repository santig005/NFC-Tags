/**
 * Everything that has to be true for a tap to reach the server, assembled once.
 *
 * The interesting decisions are all upstream of here — `packages/client` owns
 * retries, backoff and idempotency, `ingest.ts` owns the file-to-row handover,
 * `queueStorage.ts` owns durability. This module is the wiring, and it is worth
 * keeping boring.
 *
 * One thing it does decide: **ingest before draining, always.** A tap captured
 * thirty seconds ago is still a file on disk, and a drain that ran first would
 * report "nothing to send" while a tap sat next to it unnoticed.
 */

import * as SQLite from 'expo-sqlite';
import { ApiClient, EventQueue } from '@nfc-tags/client';
import type { FetchLike } from '@nfc-tags/client';
import { fromExpoSqlite } from './sql';
import type { SqlDatabase } from './sql';
import { migrate } from './migrations';
import { SqliteQueueStorage } from './queueStorage';
import { ingestSpool } from './ingest';
import type { IngestResult } from './ingest';
import { readSettings } from './settings';
import type { Settings } from './settings';
import { refreshLabels } from './labels';
import { labelSink, spoolSource } from './spool';
import { traced } from './trace';

const DATABASE = 'nfc-tags.db';

/** Sent entries older than this are dropped; rejected ones are kept forever. */
const PRUNE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

let handle: SqlDatabase | null = null;

/**
 * Opens the database once and migrates it.
 *
 * Cached because every screen wants it and opening SQLite twice in one process
 * is how you get two connections disagreeing about a write.
 */
export async function database(): Promise<SqlDatabase> {
  if (handle) return handle;

  const opened = await SQLite.openDatabaseAsync(DATABASE);
  // WAL is what lets a read for the pending count happen while a drain is
  // writing, instead of one of them getting SQLITE_BUSY.
  await opened.execAsync('PRAGMA journal_mode = WAL');

  const db = fromExpoSqlite(opened);
  await migrate(db);

  handle = db;
  return db;
}

export interface SyncOutcome {
  ingest: IngestResult;
  sent: number;
  rejected: number;
  /** Still queued after this run — offline, or waiting out a backoff. */
  remaining: number;
  /** The server's own sentences, ready to display verbatim. */
  messages: string[];
  /** How many stickers the tap can now name. Absent when the refresh failed. */
  labelled?: number;
  /** Set when the run could not even start. Never thrown: offline is normal. */
  error?: string;
  /**
   * Why the queue is not moving, taken from the entry itself.
   *
   * Without this a failed drain renders as "1 tap waiting" and nothing else,
   * which is indistinguishable from a tap that simply has not been tried yet —
   * and that is exactly how a release build unable to speak cleartext looks.
   */
  stalledBecause?: string;
}

/**
 * Ingests the spool and sends what is due.
 *
 * Safe to call on any signal — app foregrounded, a button, later a `WorkManager`
 * job — because both halves are idempotent and self-limiting.
 */
export async function syncNow(): Promise<SyncOutcome> {
  const db = await database();
  const storage = new SqliteQueueStorage(db);

  // Ingestion first, and it runs even with no settings: capturing a tap into
  // durable storage must never depend on knowing where the server is.
  const ingest = await ingestSpool(spoolSource(), storage);

  const settings = await readSettings(db);
  if (!settings) {
    return {
      ingest,
      sent: 0,
      rejected: 0,
      remaining: await storage.pendingCount(),
      messages: [],
      error: 'Not set up yet — enter the server address and a device token.',
    };
  }

  const api = buildApi(settings);
  const queue = buildQueue(api, storage);
  const result = await traced('sync: drain queue', () => queue.drain());
  await traced('sync: prune queue', () => queue.prune(PRUNE_AFTER_MS));

  // After the drain, not before: delivering taps is what this is for, and a tag
  // list is never worth delaying one for. It cannot throw, so it cannot cost the
  // drain anything either.
  const labelled = await refreshLabels(api, labelSink());

  return {
    ingest,
    sent: result.sent,
    rejected: result.rejected,
    remaining: result.remaining,
    messages: result.responses.map((response) => response.message),
    ...(labelled === null ? {} : { labelled }),
    ...(await stallReason(storage, result.sent)),
  };
}

/** The most recent failure still holding something up, if anything is. */
async function stallReason(
  storage: SqliteQueueStorage,
  sent: number,
): Promise<{ stalledBecause?: string }> {
  if (sent > 0) return {};

  const stuck = (await storage.all())
    .filter((entry) => entry.status === 'pending' && entry.last_error)
    .sort((a, b) => b.occurred_at - a.occurred_at)[0];

  return stuck?.last_error ? { stalledBecause: stuck.last_error } : {};
}

export function buildApi(settings: Settings): ApiClient {
  return new ApiClient({
    baseUrl: settings.baseUrl,
    token: settings.token,
    fetch: reactNativeFetch,
  });
}

export function buildQueue(api: ApiClient, storage: SqliteQueueStorage): EventQueue {
  return new EventQueue({ api, storage, now: () => Date.now(), newId });
}

/**
 * React Native's `fetch` behind the port's shape.
 *
 * Narrowed rather than passed straight through, so a platform that decides to
 * return something slightly different breaks here, once, instead of inside the
 * queue's error handling where it would look like a network fault.
 */
const reactNativeFetch: FetchLike = async (input, init) => {
  // Traced here rather than per call site: this is the one funnel every request
  // passes through, and the path is what identifies it on the Diagnostics
  // screen. The query string is dropped — it is noise, and a device token has no
  // business in a buffer that gets read out loud.
  const response = await traced(`GET ${pathOf(input)}`, () => fetch(input, init));
  return {
    status: response.status,
    ok: response.ok,
    text: () => response.text(),
  };
};

/** Just the path, so `/v1/today` and `/v1/today?x=1` read as one thing. */
function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

/**
 * Idempotency keys for entries this app originates — a manual entry, an undo.
 *
 * Taps do not come through here: their id is generated in Kotlin at the moment
 * of the tap, which is what makes delivery retryable. `crypto.randomUUID` is not
 * reliably present on Hermes, and a dependency for this would be initialised in
 * `Application.onCreate`, which is the thing being measured.
 */
function newId(): string {
  return `app-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
