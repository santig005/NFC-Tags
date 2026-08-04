/**
 * `database()` opens once, even when the whole app asks at the same moment.
 *
 * The cold start is the case that matters: `App.tsx`'s mount effect calls
 * `syncNow()` and `TodayScreen` calls `loadToday()` in the same commit, both
 * synchronous up to their first `await`. A cache that is only checked, never
 * held, lets both through — two native handles against one file, one of them
 * migrating while the other starts reading.
 *
 * Tested against the real `database()`, not a copy of its shape. `expo-sqlite`
 * and `expo-file-system` need a device, so they are replaced here — but the
 * SQLite underneath is a real one, the same trick `queueStorage.test.ts` uses,
 * so the migration that runs during the open is the migration that ships.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import type { SqlValue } from './sql';

/** Counts opens across a test, and lets one be held mid-flight. */
let opens = 0;
let release: (() => void) | null = null;
let failNextOpen: Error | null = null;

vi.mock('expo-file-system', () => ({
  Directory: class {},
  File: class {},
  Paths: { document: '/document' },
}));

vi.mock('expo-sqlite', () => ({
  openDatabaseAsync: async () => {
    opens += 1;

    // Held open so a second caller arrives while the first is still working.
    // Resolving immediately would close the race window the test exists to hit.
    if (release) {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }

    if (failNextOpen) {
      const failure = failNextOpen;
      failNextOpen = null;
      throw failure;
    }

    const db = new Database(':memory:');
    return {
      async execAsync(sql: string) {
        db.exec(sql);
      },
      async runAsync(sql: string, params: SqlValue[] = []) {
        db.prepare(sql).run(...params);
      },
      async getAllAsync<T>(sql: string, params: SqlValue[] = []) {
        return db.prepare(sql).all(...params) as T[];
      },
    };
  },
}));

/** A fresh module, because `handle` and `opening` are module-level state. */
async function freshSync() {
  vi.resetModules();
  return import('./sync');
}

beforeEach(() => {
  opens = 0;
  release = null;
  failNextOpen = null;
});

describe('database()', () => {
  it('opens once when several callers arrive in the same tick', async () => {
    // Non-null so the mock parks; reassigned to the resolver from inside it.
    release = () => {};
    const { database } = await freshSync();

    const callers = [database(), database(), database(), database(), database()];

    // Every caller is now past `if (handle)`. Only then is the open allowed to
    // finish, which is exactly the interleaving the old code got wrong.
    await vi.waitFor(() => expect(opens).toBe(1));
    release?.();

    const handles = await Promise.all(callers);

    expect(opens).toBe(1);
    for (const handle of handles) expect(handle).toBe(handles[0]);
  });

  it('serves the cached handle once the first open has settled', async () => {
    const { database } = await freshSync();

    const first = await database();
    const second = await database();

    expect(opens).toBe(1);
    expect(second).toBe(first);
  });

  it('lets a failed open be retried instead of rejecting forever', async () => {
    const { database } = await freshSync();

    failNextOpen = new Error('SQLITE_CANTOPEN');
    await expect(database()).rejects.toThrow('SQLITE_CANTOPEN');

    // `opening` was cleared in the `finally`, so this is a second attempt
    // rather than the first rejection handed out again.
    const handle = await database();
    expect(opens).toBe(2);
    expect(handle).toBeTruthy();
  });
});
