/**
 * A habit written here, on its way up.
 *
 * The replication channel used to carry only events: the import wrote habits and
 * the export returned them, and nothing pushed one the other way. So a habit
 * created or edited on the phone — which is now the writer — had no way to reach
 * the server at all.
 *
 * The ordering is the whole of the correctness. An event referring to a habit
 * the server has never heard of comes back 422, and the queue treats a 422 as
 * permanent, so the entry is lost for good. Habits go first, and anything that
 * did not land holds its entries back behind it.
 */

import { describe, expect, it, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { migrate } from './migrations';
import {
  importSnapshot,
  readHabits,
  recordLocalEvent,
  setLocalArchived,
  writeLocalHabit,
} from './snapshot';
import { listEntries } from './engine';
import { readVersions } from './versions';
import { NOW, SNAPSHOT } from './__fixtures__/serverDay';
import type { SqlDatabase, SqlValue } from './sql';
import type { HabitDefinition } from '@nfc-tags/schemas';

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

const definition = (over: Partial<HabitDefinition> = {}): HabitDefinition =>
  ({
    key: 'stretch',
    name: 'Stretch',
    type: 'deadline',
    unit: null,
    target_value: null,
    step_value: null,
    schedule: { kind: 'deadline', opens_at: '06:00', due_at: '23:59' },
    dedupe_seconds: 60,
    backfill_hours: 36,
    active: true,
    ...over,
  }) as HabitDefinition;

const pendingKeys = async (db: SqlDatabase): Promise<string[]> => {
  const rows = await db.all<{ key: string }>(
    'SELECT key FROM habits WHERE pending_push = 1 ORDER BY key',
  );
  return rows.map((row) => row.key);
};

describe('a habit written on the device', () => {
  let db: SqlDatabase;

  beforeEach(async () => {
    db = inMemory();
    await migrate(db);
    await importSnapshot(db, SNAPSHOT, 5_000);
  });

  it('is flagged for the server, because nothing else would tell it', async () => {
    await writeLocalHabit(
      db,
      { id: 'stretch-id', key: 'stretch', definition: definition(), createdAt: 5_000 },
      '2026-07-28',
      5_000,
    );

    expect(await pendingKeys(db)).toEqual(['stretch']);
  });

  it('gets a plan in the same call, or its day cannot be generated', async () => {
    await writeLocalHabit(
      db,
      { id: 'stretch-id', key: 'stretch', definition: definition(), createdAt: 5_000 },
      '2026-07-28',
      5_000,
    );

    const versions = await readVersions(db, 'stretch');
    expect(versions).toHaveLength(1);
    expect(versions[0]?.origin).toBe('asserted');
    expect(versions[0]?.effectiveFrom).toBe('2026-07-28');
  });

  it('survives an import that would otherwise overwrite it', async () => {
    // The superset rule, applied to habits. Editing offline and then syncing
    // pushes the edit up — and if that push failed while the export succeeded,
    // an unguarded upsert would pull the old definition straight back over it.
    await writeLocalHabit(
      db,
      {
        id: 'hydration-id',
        key: 'hydration',
        definition: definition({ key: 'hydration', name: 'Agua', target_value: 3000 }),
        createdAt: 5_000,
      },
      '2026-07-28',
      5_000,
    );

    await importSnapshot(db, SNAPSHOT, 9_000);

    const habit = (await readHabits(db)).find((row) => row.key === 'hydration');
    expect(habit?.definition.name).toBe('Agua');
    expect(await pendingKeys(db)).toEqual(['hydration']);
  });

  it('lets the server win again once the write has landed', async () => {
    await writeLocalHabit(
      db,
      {
        id: 'hydration-id',
        key: 'hydration',
        definition: definition({ key: 'hydration', name: 'Agua' }),
        createdAt: 5_000,
      },
      '2026-07-28',
      5_000,
    );
    // What the sweep does after a successful push.
    await db.run('UPDATE habits SET pending_push = 0 WHERE key = ?', ['hydration']);

    await importSnapshot(db, SNAPSHOT, 9_000);

    const habit = (await readHabits(db)).find((row) => row.key === 'hydration');
    expect(habit?.definition.name).toBe('Hydration');
  });

  it('flags an archive too, since that is a change the server has to hear', async () => {
    await setLocalArchived(db, 'hydration', 9_000);

    expect(await pendingKeys(db)).toEqual(['hydration']);
    const habit = (await readHabits(db)).find((row) => row.key === 'hydration');
    expect(habit?.archivedAt).toBe(9_000);
  });
});

/**
 * Listing a day that is not today.
 *
 * The reason a past day had no way to add or remove an entry was never the
 * plumbing — the correction envelope has ridden the queue since it landed. It
 * was that the list only ever answered for today, so there was nothing to press.
 */
describe('a past day’s entries', () => {
  let db: SqlDatabase;

  beforeEach(async () => {
    db = inMemory();
    await migrate(db);
    await importSnapshot(db, SNAPSHOT, 5_000);
  });

  it('answers for the day it is asked about, not for today', async () => {
    const day = '2026-07-26';
    await recordLocalEvent(db, {
      clientEventId: 'past-1',
      habitKey: 'hydration',
      source: 'manual',
      // Midday of that day in the profile's zone, which is what a correction
      // dates itself to.
      occurredAt: Date.parse('2026-07-26T17:00:00.000Z'),
      value: 500,
    });

    const listed = await listEntries(db, 'hydration', NOW, day);
    expect(listed?.map((entry) => entry.client_event_id)).toEqual(['past-1']);

    // And today's list is unaffected, which is the half that would break first.
    const todays = await listEntries(db, 'hydration', NOW);
    expect(todays?.some((entry) => entry.client_event_id === 'past-1')).toBe(false);
  });

  it('still defaults to today when no day is given', async () => {
    const listed = await listEntries(db, 'hydration', NOW);
    expect(listed).not.toBeNull();
  });
});
