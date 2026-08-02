/**
 * What the screens ask for, and everything that has to be true to answer.
 *
 * One rule runs through all of it: **a screen never fails because the server is
 * unreachable.** It shows the last thing the server said, stamped with when it
 * said it, and logging keeps working the whole time because logging goes through
 * the queue rather than through the network.
 */

import type { EventEntry, TagView, TodayResponse } from '@nfc-tags/schemas';
import { readCache, writeCache } from './cache';
import { readSettings } from './settings';
import { buildApi, buildQueue, database } from './sync';
import { SqliteQueueStorage } from './queueStorage';

const TODAY_KEY = 'today';
const TAGS_KEY = 'tags';

/**
 * A payload plus how much to trust it.
 *
 * `fetchedAt` is null only before the first successful fetch; `stale` says the
 * value on screen came from the cache because this attempt did not land.
 */
export interface Fetched<T> {
  value: T | null;
  fetchedAt: number | null;
  stale: boolean;
  /** Why the attempt failed, when it did. Shown, never thrown. */
  error?: string;
}

/** The day, from the server when it can be reached and from disk when it cannot. */
export async function loadToday(): Promise<Fetched<TodayResponse>> {
  return load<TodayResponse>(TODAY_KEY, (api) => api.today());
}

/** Every sticker, with the habit it means and when it last proved it works. */
export async function loadTags(): Promise<Fetched<{ tags: TagView[] }>> {
  return load<{ tags: TagView[] }>(TAGS_KEY, (api) => api.tags());
}

/**
 * A habit's entries for the day.
 *
 * Not cached, because it exists to be acted on: a list of things to delete has
 * to be the real list, and offering an undo for an entry that may already be
 * gone is worse than saying the server cannot be reached.
 */
export async function loadEntries(habitKey: string): Promise<Fetched<EventEntry[]>> {
  const settings = await readSettings(await database());
  if (!settings) return { value: null, fetchedAt: null, stale: false, error: NOT_SET_UP };

  try {
    const response = await buildApi(settings).events({ habit: habitKey });
    return { value: response.entries, fetchedAt: Date.now(), stale: false };
  } catch (cause) {
    return { value: null, fetchedAt: null, stale: false, error: describe(cause) };
  }
}

export interface LogOutcome {
  /** True when the server has it. False means queued, which is not a failure. */
  synced: boolean;
  /** The server's own sentence, when there is one. */
  message?: string;
  error?: string;
}

/**
 * Logs by hand — the tag is on a wall in one room, and the day happens
 * everywhere else.
 *
 * Goes through the same queue a tap does, so it survives having no connectivity
 * and collapses on retry the same way. `manual` rather than `nfc` is not a
 * detail: the debounce that absorbs a bounced NFC read must never swallow two
 * servings somebody logged on purpose.
 */
export async function logManual(habitKey: string, value?: number): Promise<LogOutcome> {
  const db = await database();
  const settings = await readSettings(db);
  if (!settings) return { synced: false, error: NOT_SET_UP };

  const queue = buildQueue(buildApi(settings), new SqliteQueueStorage(db));
  const result = await queue.tap({
    habit_key: habitKey,
    source: 'manual',
    ...(value === undefined ? {} : { value }),
  });

  if (result.status === 'synced') {
    return { synced: true, message: result.response.message };
  }
  if (result.status === 'rejected') {
    return { synced: false, error: result.reason };
  }
  return { synced: false };
}

/**
 * Takes an entry back.
 *
 * The queue owns the interesting half: an entry it still holds is dropped
 * rather than sent and reversed, and a reversal of one the server already has is
 * queued so it survives being offline. What the queue cannot answer for is an
 * entry it never saw — logged from the browser landing, or before the app was
 * reinstalled — and those are exactly the ones on this user's server today. For
 * those the reversal goes straight out, which means it needs connectivity, which
 * is the honest limitation rather than a silent no-op.
 */
export async function undoEntry(clientEventId: string): Promise<LogOutcome> {
  const db = await database();
  const settings = await readSettings(db);
  if (!settings) return { synced: false, error: NOT_SET_UP };

  const api = buildApi(settings);
  const result = await buildQueue(api, new SqliteQueueStorage(db)).undo(clientEventId);

  if (result.status === 'undone') return { synced: true, message: result.response.message };
  if (result.status === 'cancelled') return { synced: true };
  if (result.status === 'queued') return { synced: false };
  if (result.status === 'rejected') return { synced: false, error: result.reason };

  try {
    const response = await api.voidEvent(clientEventId);
    return { synced: true, message: response.message };
  } catch (cause) {
    return { synced: false, error: describe(cause) };
  }
}

const NOT_SET_UP = 'Not set up yet — add the server address and a device token in Settings.';

async function load<T>(
  key: string,
  fetch: (api: ReturnType<typeof buildApi>) => Promise<T>,
): Promise<Fetched<T>> {
  const db = await database();
  const cached = await readCache<T>(db, key);
  const settings = await readSettings(db);

  if (!settings) {
    return {
      value: cached?.value ?? null,
      fetchedAt: cached?.fetchedAt ?? null,
      stale: cached !== null,
      error: NOT_SET_UP,
    };
  }

  try {
    const value = await fetch(buildApi(settings));
    const fetchedAt = Date.now();
    await writeCache(db, key, value, fetchedAt);
    return { value, fetchedAt, stale: false };
  } catch (cause) {
    // The cache is the answer here, not a consolation: the laptop being asleep
    // is the normal state of this system.
    return {
      value: cached?.value ?? null,
      fetchedAt: cached?.fetchedAt ?? null,
      stale: cached !== null,
      error: describe(cause),
    };
  }
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
