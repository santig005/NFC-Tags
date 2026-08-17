/**
 * The queue's SQL, run against a real SQLite rather than a stand-in.
 *
 * `expo-sqlite` needs a device, but SQLite does not need `expo-sqlite`: the
 * statements are the thing under test and they are the same either way. A fake
 * that returned rows from a Map would pass while the real `ORDER BY` sorted on
 * the wrong column.
 */

import type { QueuedEvent } from '@nfc-tags/client';
import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { migrate } from './migrations';
import { SqliteQueueStorage } from './queueStorage';
import type { SqlDatabase, SqlValue } from './sql';

function inMemory(): SqlDatabase {
  const db = new Database(':memory:');
  return {
    async execute(sql: string) {
      db.exec(sql);
    },
    async run(sql: string, params: SqlValue[] = []) {
      db.prepare(sql).run(...params);
    },
    async all<T>(sql: string, params: SqlValue[] = []) {
      return db.prepare(sql).all(...params) as T[];
    },
  };
}

function tap(overrides: Partial<QueuedEvent> = {}): QueuedEvent {
  return {
    client_event_id: 'tap-1',
    kind: 'log',
    tag_id: 'water',
    source: 'nfc',
    occurred_at: 1_000,
    status: 'pending',
    attempts: 0,
    next_attempt_at: 1_000,
    ...overrides,
  };
}

describe('SqliteQueueStorage', () => {
  let db: SqlDatabase;
  let storage: SqliteQueueStorage;

  beforeEach(async () => {
    db = inMemory();
    await migrate(db);
    storage = new SqliteQueueStorage(db);
  });

  it('migrates once and is safe to run again', async () => {
    const version = await migrate(db);
    expect(version).toBeGreaterThan(0);

    await storage.append(tap());
    expect(await storage.pendingCount()).toBe(1);
  });

  it('round-trips an entry without turning absent fields into null', async () => {
    await storage.append(tap());

    const found = await storage.find('tap-1');
    expect(found).toMatchObject({ client_event_id: 'tap-1', tag_id: 'water', source: 'nfc' });
    // The distinction the API depends on: `habit_key: null` is a request the
    // server rejects, `habit_key` absent is a request it accepts.
    expect(found && 'habit_key' in found ? found.habit_key : 'missing').toBeUndefined();
    expect(found?.value).toBeUndefined();
  });

  it('keeps the first write when the same id arrives twice', async () => {
    await storage.append(tap({ attempts: 0, status: 'pending' }));
    await storage.update('tap-1', { status: 'sent', attempts: 3 });

    // Re-ingesting the same spool file after a crash must not resurrect it.
    await storage.append(tap({ attempts: 0, status: 'pending' }));

    const found = await storage.find('tap-1');
    expect(found?.status).toBe('sent');
    expect(found?.attempts).toBe(3);
  });

  it('returns only pending entries that are due, oldest tap first', async () => {
    await storage.append(tap({ client_event_id: 'b', occurred_at: 2_000, next_attempt_at: 0 }));
    await storage.append(tap({ client_event_id: 'a', occurred_at: 1_000, next_attempt_at: 0 }));
    await storage.append(
      tap({ client_event_id: 'later', occurred_at: 500, next_attempt_at: 9_999 }),
    );
    await storage.append(tap({ client_event_id: 'done', occurred_at: 100, status: 'sent' }));

    const due = await storage.due(5_000, 10);
    expect(due.map((entry) => entry.client_event_id)).toEqual(['a', 'b']);
  });

  it('honours the batch limit', async () => {
    for (let index = 0; index < 5; index += 1) {
      await storage.append(tap({ client_event_id: `t${index}`, occurred_at: index }));
    }

    expect(await storage.due(5_000, 2)).toHaveLength(2);
  });

  it('patches only the columns it was given', async () => {
    await storage.append(tap());
    await storage.update('tap-1', { attempts: 2, last_error: 'offline' });

    const found = await storage.find('tap-1');
    expect(found?.attempts).toBe(2);
    expect(found?.last_error).toBe('offline');
    expect(found?.tag_id).toBe('water');
    expect(found?.status).toBe('pending');
  });

  it('treats an empty patch as a no-op rather than a syntax error', async () => {
    await storage.append(tap());
    await expect(storage.update('tap-1', {})).resolves.toBeUndefined();
  });

  it('prunes settled entries and keeps rejected ones', async () => {
    await storage.append(tap({ client_event_id: 'sent', occurred_at: 100, status: 'sent' }));
    await storage.append(
      tap({ client_event_id: 'cancelled', occurred_at: 100, status: 'cancelled' }),
    );
    await storage.append(
      tap({ client_event_id: 'rejected', occurred_at: 100, status: 'rejected' }),
    );
    await storage.append(tap({ client_event_id: 'recent', occurred_at: 900, status: 'sent' }));

    const removed = await storage.prune(500);
    expect(removed).toBe(2);

    const remaining = (await storage.all()).map((entry) => entry.client_event_id);
    // `rejected` survives because it is the only record of why a tap never
    // arrived; `recent` survives because it is not old enough yet.
    expect(remaining.sort()).toEqual(['recent', 'rejected']);
  });

  it('counts only what is still pending', async () => {
    await storage.append(tap({ client_event_id: 'a' }));
    await storage.append(tap({ client_event_id: 'b', status: 'sent' }));
    await storage.append(tap({ client_event_id: 'c', status: 'rejected' }));

    expect(await storage.pendingCount()).toBe(1);
  });

  it('stores a queued reversal with its target', async () => {
    await storage.append(
      tap({
        client_event_id: 'void:tap-1',
        kind: 'void',
        target_client_event_id: 'tap-1',
        tag_id: undefined,
      }),
    );

    const found = await storage.find('void:tap-1');
    expect(found?.kind).toBe('void');
    expect(found?.target_client_event_id).toBe('tap-1');
    expect(found?.tag_id).toBeUndefined();
  });
});

/**
 * The correction envelope, across a restart.
 *
 * The queue declares it durable; only this file can prove it, because the
 * in-memory storage the client tests use would keep an object no column exists
 * for. Losing it here would be silent and would only show on the *retry* — the
 * attempt that matters, since a correction made offline has no first attempt
 * that lands.
 */
describe('the correction envelope', () => {
  let db: SqlDatabase;
  let storage: SqliteQueueStorage;

  const correction = { for_date: '2026-07-28', entered_at: '2026-08-04T10:12:33.000Z' };

  beforeEach(async () => {
    db = inMemory();
    await migrate(db);
    storage = new SqliteQueueStorage(db);
  });

  it('comes back off disk exactly as it went in', async () => {
    await storage.append(tap({ client_event_id: 'fix-1', source: 'manual', correction }));

    expect((await storage.find('fix-1'))?.correction).toEqual(correction);
  });

  it('is still there after the attempt that failed', async () => {
    await storage.append(tap({ client_event_id: 'fix-1', source: 'manual', correction }));
    await storage.update('fix-1', { status: 'pending', attempts: 1, last_error: 'offline' });

    const due = await storage.due(2_000, 10);
    expect(due[0]?.correction).toEqual(correction);
  });

  it('is absent rather than null on an ordinary tap', async () => {
    // `undefined`, not `null`: the request builder omits the field on absence,
    // and a `null` would typecheck and then serialise into the body.
    await storage.append(tap());

    expect((await storage.find('tap-1'))?.correction).toBeUndefined();
  });

  it('reads a row written before corrections existed', async () => {
    await storage.append(tap({ client_event_id: 'old' }));
    await db.run('UPDATE queue SET correction = NULL WHERE client_event_id = ?', ['old']);

    expect((await storage.find('old'))?.correction).toBeUndefined();
  });

  it('treats an unreadable envelope as absent rather than failing the drain', async () => {
    // One row this app cannot parse must not strand every tap behind it.
    await storage.append(tap({ client_event_id: 'corrupt' }));
    await db.run('UPDATE queue SET correction = ? WHERE client_event_id = ?', [
      '{not json',
      'corrupt',
    ]);

    expect((await storage.find('corrupt'))?.correction).toBeUndefined();
  });
});
