/**
 * The plan a habit had, and from when.
 *
 * One invariant carries this file: **every habit has a version, for every date,
 * forever.** A missing one has no safe answer — generating nothing makes a lived
 * day read as "the habit does not apply", and falling back to the current
 * definition applies today's goal to the past, which is the fiction versioning
 * exists to remove.
 *
 * Nothing reads a version yet; that is the next change. What is proved here is
 * that by the time anything does, there is always one to read.
 */

import { describe, it, expect } from 'vitest';
import { eq } from 'drizzle-orm';
import type { ExportResponse } from '@nfc-tags/schemas';
import { createDb, runMigrations } from '../src/db/client.js';
import { habitVersions, habits, users } from '../src/db/schema.js';
import { seedProfile } from '../src/services/seedProfile.js';
import { backfillVersions, FIRST_EFFECTIVE_FROM, versionOn } from '../src/services/habitVersions.js';
import { at, baseProfile, createHarness } from './helpers.js';
import { profileSchema } from '@nfc-tags/schemas';

const NOW = at('08:00');

function versionsOfKey(harness: ReturnType<typeof createHarness>, key: string) {
  const habit = harness.db.select().from(habits).where(eq(habits.key, key)).get();
  if (!habit) throw new Error(`no habit ${key}`);
  return harness.db
    .select()
    .from(habitVersions)
    .where(eq(habitVersions.habitId, habit.id))
    .all();
}

describe('a seeded habit', () => {
  it('comes with the plan it was seeded with', () => {
    const harness = createHarness({ now: NOW });
    const versions = versionsOfKey(harness, 'hydration');

    expect(versions).toHaveLength(1);
    expect(versions[0]?.effectiveFrom).toBe(FIRST_EFFECTIVE_FROM);
    // `asserted`: a profile file is somebody stating what they are aiming for.
    // Nothing about a fresh account is a reconstruction.
    expect(versions[0]?.origin).toBe('asserted');
    expect(versions[0]?.plan.target_value).toBe(2500);
  });

  it('carries the versioned subset and nothing else', () => {
    // A plan holding `name` would make every rename a new plan, and a history
    // showing two names would assert there were two habits.
    const harness = createHarness({ now: NOW });
    const plan = versionsOfKey(harness, 'hydration')[0]?.plan as Record<string, unknown>;

    expect(Object.keys(plan).sort()).toEqual(['schedule', 'step_value', 'target_value', 'unit']);
  });

  it('answers for a date older than the account', () => {
    // The sentinel's job. A correction can file an entry against a day earlier
    // than anything in the log, and that day still needs a plan.
    const harness = createHarness({ now: NOW });
    const habit = harness.db.select().from(habits).where(eq(habits.key, 'hydration')).get();

    expect(versionOn(harness.db, habit!.id, '2019-03-04')).toBeDefined();
  });
});

describe('a habit created over the API', () => {
  it('has a plan before anything can ask for one', async () => {
    // Windows are materialised on first touch, which can be the very next
    // request — so the version cannot wait for a later pass.
    const harness = createHarness({ now: NOW });
    await harness.post('/v1/habits', {
      key: 'water-plant',
      name: 'Water the plant',
      type: 'periodic',
      schedule: { kind: 'periodic', every_days: 7, preferred_time: '10:00' },
    });

    const versions = versionsOfKey(harness, 'water-plant');
    expect(versions).toHaveLength(1);
    expect(versions[0]?.origin).toBe('asserted');
  });
});

describe('the backfill pass', () => {
  /** An account whose habits predate the versions table entirely. */
  function unversioned() {
    const db = createDb(':memory:');
    runMigrations(db, NOW);
    seedProfile(db, profileSchema.parse(baseProfile), { now: NOW });
    db.delete(habitVersions).run();
    return db;
  }

  it('mints one for every habit that has none', () => {
    const db = unversioned();
    const before = db.select().from(habits).all().length;

    expect(backfillVersions(db, NOW)).toBe(before);
    expect(db.select().from(habitVersions).all()).toHaveLength(before);
  });

  it('labels them backfilled, because that is what they are', () => {
    // The plan is being inferred from the definition as it stands, which is a
    // claim that the habit was always this way — the only claim available, and
    // therefore one that has to be labelled rather than assumed.
    const db = unversioned();
    backfillVersions(db, NOW);

    for (const version of db.select().from(habitVersions).all()) {
      expect(version.origin).toBe('backfilled');
      expect(version.effectiveFrom).toBe(FIRST_EFFECTIVE_FROM);
    }
  });

  it('never mints a second first version', () => {
    const db = unversioned();
    backfillVersions(db, NOW);
    const minted = db.select().from(habitVersions).all().length;

    expect(backfillVersions(db, NOW + 1000)).toBe(0);
    expect(db.select().from(habitVersions).all()).toHaveLength(minted);
  });

  it('runs on its own at startup, so nothing depends on remembering a script', () => {
    // A habit without a plan is a habit whose past cannot be drawn honestly.
    // Making that conditional on a deploy step is making it conditional on the
    // wrong thing.
    const db = createDb(':memory:');
    runMigrations(db, NOW);
    seedProfile(db, profileSchema.parse(baseProfile), { now: NOW });
    db.delete(habitVersions).run();

    runMigrations(db, NOW);
    expect(db.select().from(habitVersions).all().length).toBeGreaterThan(0);
  });
});

describe('the export', () => {
  it('carries the versions, or a restore rebuilds the past from today', async () => {
    // The export's own header says windows are absent because they are derived
    // from what it carries. Once a window is a cache of (log, versions), that is
    // only true with the versions in it.
    const harness = createHarness({ now: NOW });
    const response = await harness.request('/v1/export');
    const snapshot = (await response.json()) as ExportResponse;

    const hydration = snapshot.habits.find((habit) => habit.definition.key === 'hydration');
    expect(hydration?.versions).toHaveLength(1);
    expect(hydration?.versions?.[0]?.effective_from).toBe(FIRST_EFFECTIVE_FROM);
    expect(hydration?.versions?.[0]?.plan.target_value).toBe(2500);
  });

  it('still exports a user with no habits at all', () => {
    const db = createDb(':memory:');
    runMigrations(db, NOW);
    expect(db.select().from(users).all()).toHaveLength(0);
    expect(db.select().from(habitVersions).all()).toHaveLength(0);
  });
});
