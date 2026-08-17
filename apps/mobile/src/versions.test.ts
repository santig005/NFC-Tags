/**
 * The plan a habit had, and from when.
 *
 * One invariant carries this file: **every habit has a version, for every date,
 * forever.** A missing one has no safe answer — generating nothing makes a lived
 * day read as "the habit does not apply", and falling back to the current
 * definition applies today's goal to the past, which is the fiction versioning
 * exists to remove. Most of what is tested here is that invariant surviving the
 * paths that could break it: a fresh install, an upgrade, a re-import, a server
 * that does not speak versions yet, and a server that does.
 */

import type { ExportResponse } from '@nfc-tags/schemas';
import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { SNAPSHOT } from './__fixtures__/serverDay';
import { migrate } from './migrations';
import { importSnapshot, readHabits } from './snapshot';
import type { SqlDatabase, SqlValue } from './sql';
import { BACKFILL_EFFECTIVE_FROM, ensureBackfilled, readVersions, versionOn } from './versions';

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

/** The fixture snapshot, with a server-supplied version for hydration. */
function withVersions(): ExportResponse {
  return {
    ...SNAPSHOT,
    habits: SNAPSHOT.habits.map((habit) =>
      habit.definition.key === 'hydration'
        ? {
            ...habit,
            versions: [
              {
                effective_from: BACKFILL_EFFECTIVE_FROM,
                plan: { schedule: habit.definition.schedule, unit: 'ml', target_value: 2000 },
                origin: 'backfilled' as const,
                created_at: '2026-08-01T00:00:00.000Z',
              },
            ],
          }
        : habit,
    ),
  };
}

describe('the first version', () => {
  let db: SqlDatabase;

  beforeEach(async () => {
    db = inMemory();
    await migrate(db);
  });

  it('is minted for a habit that arrived without one', async () => {
    await importSnapshot(db, SNAPSHOT, 5_000);

    const versions = await readVersions(db, 'hydration');
    expect(versions).toHaveLength(1);
    expect(versions[0]?.origin).toBe('backfilled');
    expect(versions[0]?.effectiveFrom).toBe(BACKFILL_EFFECTIVE_FROM);
  });

  it('carries exactly the versioned subset, and nothing else', async () => {
    // The split is the design: a rename applies retroactively because it is the
    // same habit; a target change does not. A plan carrying `name` would make
    // every cosmetic edit a new plan.
    await importSnapshot(db, SNAPSHOT, 5_000);

    const plan = (await readVersions(db, 'hydration'))[0]?.plan;
    expect(plan).toEqual({
      schedule: { kind: 'distributed', start: '07:00', end: '20:00', carry_over: true },
      unit: 'ml',
      target_value: 2500,
      step_value: 500,
    });
    expect(plan).not.toHaveProperty('name');
    expect(plan).not.toHaveProperty('backfill_hours');
  });

  it('answers for every date, including ones older than the habit', async () => {
    // The reason the effective date is a sentinel rather than the habit's
    // creation date: a correction can file an entry against a day earlier than
    // anything currently in the log, and that day still needs a plan.
    await importSnapshot(db, SNAPSHOT, 5_000);

    expect(await versionOn(db, 'hydration', '2020-01-01')).not.toBeNull();
    expect(await versionOn(db, 'hydration', '2026-07-28')).not.toBeNull();
  });

  it('is stamped with when the claim was made, not with the habit’s birth', async () => {
    // Decision 6 marks a day reconstructed when a backfilled version governs it
    // *and* the day predates the claim. Stamping this with the habit's own
    // creation would put every day after it, and nothing would ever be labelled.
    await importSnapshot(db, SNAPSHOT, 5_000);

    expect((await readVersions(db, 'hydration'))[0]?.createdAt).toBe(5_000);
  });
});

describe('a server that speaks versions', () => {
  let db: SqlDatabase;

  beforeEach(async () => {
    db = inMemory();
    await migrate(db);
  });

  it('wins over anything the phone would have minted', async () => {
    // Order is the correctness here: the snapshot's versions land before the
    // backfill runs, so the backfill sees a habit that already has one and skips
    // it. Reversed, the phone would mint from the definition it just overwrote
    // and stamp it with its own clock.
    const result = await importSnapshot(db, withVersions(), 5_000);

    expect(result.backfilled).toBe(1); // wind-down only
    const version = (await readVersions(db, 'hydration'))[0];
    expect(version?.plan.target_value).toBe(2000);
    expect(version?.createdAt).toBe(Date.parse('2026-08-01T00:00:00.000Z'));
  });

  it('corrects a version the phone minted first', async () => {
    // The upsert is `DO UPDATE`, never `DO NOTHING`. Without that clause an
    // ordering slip would be permanent, and the two databases would disagree
    // about which days are reconstructed with nothing anywhere to say so.
    await importSnapshot(db, SNAPSHOT, 5_000);
    expect((await readVersions(db, 'hydration'))[0]?.plan.target_value).toBe(2500);

    await importSnapshot(db, withVersions(), 9_000);

    const versions = await readVersions(db, 'hydration');
    expect(versions).toHaveLength(1);
    expect(versions[0]?.plan.target_value).toBe(2000);
  });

  it('leaves what the phone holds alone when it sends no versions at all', async () => {
    // Absent is not empty. A server that predates versioning says nothing, and
    // that has to read as "leave mine alone" rather than "this habit has none",
    // which would be a licence to erase.
    await importSnapshot(db, withVersions(), 5_000);
    await importSnapshot(db, SNAPSHOT, 9_000);

    const versions = await readVersions(db, 'hydration');
    expect(versions).toHaveLength(1);
    expect(versions[0]?.plan.target_value).toBe(2000);
  });
});

describe('the backfill pass', () => {
  let db: SqlDatabase;

  beforeEach(async () => {
    db = inMemory();
    await migrate(db);
  });

  it('mints nothing on a database with no habits', async () => {
    // The fresh install, and the reason this is not a SQL migration: `migrate`
    // runs at cold start, before any snapshot has landed, so a backfill written
    // into the migration string would see an empty table and every habit
    // arriving later would be version-less forever.
    expect(await ensureBackfilled(db, 5_000)).toBe(0);
  });

  it('never mints a second first version', async () => {
    await importSnapshot(db, SNAPSHOT, 5_000);

    expect(await ensureBackfilled(db, 9_000)).toBe(0);
    expect(await readVersions(db, 'hydration')).toHaveLength(1);
    // And the original claim keeps its own timestamp rather than being restamped.
    expect((await readVersions(db, 'hydration'))[0]?.createdAt).toBe(5_000);
  });

  it('covers a habit that arrives after the pass has already run', async () => {
    // The upgrading phone runs this once at cold start with nothing to do, then
    // meets its habits on the next sync. Only running it after the import too
    // covers that.
    expect(await ensureBackfilled(db, 5_000)).toBe(0);
    await importSnapshot(db, SNAPSHOT, 9_000);

    for (const habit of await readHabits(db)) {
      expect(await versionOn(db, habit.key, '2026-07-28')).not.toBeNull();
    }
  });
});
