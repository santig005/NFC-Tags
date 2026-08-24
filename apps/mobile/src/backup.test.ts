/**
 * A backup, tested the only way a backup means anything: by restoring it onto a
 * database that has never seen any of it and asking whether the two agree.
 *
 * Run against a real SQLite rather than a fake, for the reason `snapshot.test.ts`
 * gives — the upserts *are* the behaviour, and a Map-backed double would pass
 * while `ON CONFLICT` did the wrong thing.
 *
 * What this is not: a wiped phone. `retiring-the-server.md` §7 says a restore
 * has to be tested against one, and it still does. This is the strongest thing
 * that can run in CI, and it is what would catch a field being dropped.
 */

import type { HabitDefinition } from '@nfc-tags/schemas';
import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildBackup, NothingToBackUp, restoreBackup } from './backup';
import { migrate } from './migrations';
import { importSnapshot, readEvents, readHabits, readProfile } from './snapshot';
import type { SqlDatabase, SqlValue } from './sql';
import { bindTag, listTags } from './tags';
import { readVersions } from './versions';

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

const HYDRATION: HabitDefinition = {
  key: 'hydration',
  name: 'Water',
  type: 'count',
  unit: 'ml',
  target_value: 2000,
  step_value: 800,
  schedule: { kind: 'distributed', start: '07:00', end: '20:00', carry_over: true },
  reminders: { offsets_minutes: [15], max_per_day: 4 },
  dedupe_seconds: 10,
  backfill_hours: 36,
  active: true,
};

const AT = Date.parse('2026-08-23T12:00:00-05:00');

/** A phone with a profile, a habit, a couple of taps and two stickers. */
async function lived(): Promise<SqlDatabase> {
  const db = inMemory();
  await migrate(db);

  await importSnapshot(
    db,
    {
      exported_at: new Date(AT).toISOString(),
      profile: {
        timezone: 'America/Bogota',
        day_start: '04:00',
        quiet_from: '22:30',
        quiet_to: '06:30',
      },
      habits: [
        {
          id: 'habit-1',
          archived_at: null,
          created_at: new Date(AT - 86_400_000).toISOString(),
          definition: HYDRATION,
          versions: [
            {
              effective_from: '2026-08-01',
              plan: {
                // What the habit used to ask for: a smaller thermos, more of
                // them. This is the whole reason versions are in the backup.
                schedule: { kind: 'distributed', start: '07:00', end: '20:00', carry_over: true },
                target_value: 2500,
                step_value: 500,
                unit: 'ml',
              },
              origin: 'backfilled',
              created_at: new Date(AT - 86_400_000).toISOString(),
            },
          ],
        },
      ],
      events: [
        {
          client_event_id: 'evt-00000001',
          habit_key: 'hydration',
          source: 'nfc',
          occurred_at: new Date(AT - 7_200_000).toISOString(),
          value: 800,
          voided_at: null,
          tag_id: 'k3n9fj2mq7x1',
          corrected_for: null,
          entered_at: null,
        },
        {
          client_event_id: 'evt-00000002',
          habit_key: 'hydration',
          source: 'manual',
          occurred_at: new Date(AT - 3_600_000).toISOString(),
          value: 800,
          // Undone, and the undoing is itself a fact with a time.
          voided_at: new Date(AT - 1_800_000).toISOString(),
          tag_id: null,
          corrected_for: null,
          entered_at: null,
        },
      ],
    },
    AT,
  );

  await bindTag(
    db,
    'k3n9fj2mq7x1',
    { habitKey: 'hydration', label: 'kitchen', valueOverride: null },
    AT - 86_400_000,
  );
  await bindTag(
    db,
    'r7p2wq5xz8bn',
    { habitKey: 'hydration', label: 'desk', valueOverride: 400 },
    AT - 3_600_000,
  );

  return db;
}

describe('building one', () => {
  let db: SqlDatabase;
  beforeEach(async () => {
    db = await lived();
  });

  it('stamps the version the phone wrote it with', async () => {
    // Decision 2: the blob is opaque to the server and versioned by the phone,
    // so the version has to travel inside it.
    expect((await buildBackup(db, AT)).schema_version).toBe(1);
  });

  it('carries the stickers, which the export does not', async () => {
    const backup = await buildBackup(db, AT);
    expect(backup.tag_bindings.map((binding) => binding.tag_id)).toEqual([
      'k3n9fj2mq7x1',
      'r7p2wq5xz8bn',
    ]);
  });

  it('carries an entry that was undone, and when', async () => {
    // Dropping voided rows would restore a phone that remembers the undo but
    // not what was undone — and the quota cadence replays the log as it stood
    // on each past day, so it would change what those days were nudged about.
    const backup = await buildBackup(db, AT);
    const undone = backup.events.find((event) => event.client_event_id === 'evt-00000002');
    expect(undone?.voided_at).not.toBeNull();
  });

  it('refuses to write one for a phone that has nothing', async () => {
    // An empty backup is worse than none: it is a file that looks like safety.
    const empty = inMemory();
    await migrate(empty);
    await expect(buildBackup(empty, AT)).rejects.toBeInstanceOf(NothingToBackUp);
  });
});

describe('restoring one onto a device that has never seen it', () => {
  let source: SqlDatabase;
  let wiped: SqlDatabase;

  beforeEach(async () => {
    source = await lived();
    wiped = inMemory();
    await migrate(wiped);
    await restoreBackup(wiped, await buildBackup(source, AT), AT);
  });

  it('brings back the profile', async () => {
    expect(await readProfile(wiped)).toEqual(await readProfile(source));
  });

  it('brings back the habits, with what they used to ask for', async () => {
    expect(await readHabits(wiped)).toEqual(await readHabits(source));
    // The versions matter more than the definitions: without them a restore
    // rebuilds every past day from today's goal, manufacturing a past through
    // the one path meant to preserve it.
    expect(await readVersions(wiped, 'hydration')).toEqual(await readVersions(source, 'hydration'));
  });

  it('brings back the log', async () => {
    const range = [AT - 172_800_000, AT + 86_400_000] as const;
    expect(await readEvents(wiped, 'hydration', range[0], range[1])).toEqual(
      await readEvents(source, 'hydration', range[0], range[1]),
    );
  });

  it('brings back what each chip means', async () => {
    // The defect this whole file exists for. Without the bindings the log and
    // the goals come back and every sticker already stuck to a bottle resolves
    // to nothing — a tap that queues and is attributed to nobody.
    //
    // Compared on meaning rather than on the whole row, because `pendingPush`
    // is deliberately not the same on both sides and the test below owns that.
    const meaning = (tags: Awaited<ReturnType<typeof listTags>>) =>
      tags.map(({ pendingPush, ...rest }) => rest);

    expect(meaning(await listTags(wiped))).toEqual(meaning(await listTags(source)));
  });

  it('does not announce every restored sticker to the server', async () => {
    // They came from a backup this device uploaded. Marking them unsent would
    // make the next sync re-push every sticker the phone has ever had.
    expect((await listTags(wiped)).every((tag) => !tag.pendingPush)).toBe(true);
  });

  it('is idempotent, because a restore can be interrupted and retried', async () => {
    const before = await listTags(wiped);
    await restoreBackup(wiped, await buildBackup(source, AT), AT);

    expect(await listTags(wiped)).toEqual(before);
    expect(await readHabits(wiped)).toEqual(await readHabits(source));
  });

  it('round-trips: a backup of the restore equals the backup that made it', async () => {
    // The strongest statement available without a real device. Anything dropped
    // on the way out or on the way in shows up here as a difference.
    const original = await buildBackup(source, AT);
    const again = await buildBackup(wiped, AT);
    expect(again).toEqual(original);
  });
});
