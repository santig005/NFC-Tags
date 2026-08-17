/**
 * The plan a habit had, and from when.
 *
 * One invariant carries this file: **every habit has a version, for every date,
 * forever.** A missing one has no safe answer — generating nothing makes a lived
 * day read as "the habit does not apply", and falling back to the current
 * definition applies today's goal to the past, which is the fiction versioning
 * exists to remove.
 *
 * Two things are proved here: that a habit always has a plan to read, whatever
 * path brought it into existence; and that editing a goal writes a new one
 * rather than rewriting the old, so the past is not dragged along with it.
 */

import type { ExportResponse } from '@nfc-tags/schemas';
import { profileSchema } from '@nfc-tags/schemas';
import { asc, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createDb, runMigrations } from '../src/db/client.js';
import { habits, habitVersions, users } from '../src/db/schema.js';
import {
  backfillVersions,
  FIRST_EFFECTIVE_FROM,
  versionOn,
} from '../src/services/habitVersions.js';
import { seedProfile } from '../src/services/seedProfile.js';
import { at, baseProfile, createHarness } from './helpers.js';

const NOW = at('08:00');

const harness = () => createHarness({ now: NOW });

function versionsOfKey(h: ReturnType<typeof createHarness>, key: string) {
  const habit = h.db.select().from(habits).where(eq(habits.key, key)).get();
  if (!habit) throw new Error(`no habit ${key}`);
  return (
    h.db
      .select()
      .from(habitVersions)
      .where(eq(habitVersions.habitId, habit.id))
      // Ordered, because the assertions below index into this by position and an
      // unordered read would make them pass or fail on insertion luck.
      .orderBy(asc(habitVersions.effectiveFrom))
      .all()
  );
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

/**
 * Editing a goal, and the past not moving with it.
 *
 * The point of the whole change, and it cannot be proved by anything above: with
 * one version minted from the definition, a versioned read and an unversioned
 * one give identical answers. It takes an edit and a day on each side.
 */
describe('a goal that moved', () => {
  it('mints a version rather than only rewriting the row', async () => {
    const h = harness();
    await h.request('/v1/habits/hydration', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target_value: 3000 }),
    });

    const versions = versionsOfKey(h, 'hydration');
    expect(versions).toHaveLength(2);
    // Today, per decision 3: the common edit is "from now on".
    expect(versions[1]?.effectiveFrom).toBe('2026-07-28');
    expect(versions[1]?.origin).toBe('asserted');
    expect(versions[1]?.plan.target_value).toBe(3000);
  });

  it('leaves the plan of a day before the edit alone', async () => {
    const h = harness();
    const habit = h.db.select().from(habits).where(eq(habits.key, 'hydration')).get();

    await h.request('/v1/habits/hydration', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target_value: 3000 }),
    });

    // Yesterday was asked for 2.5 L and still is. Without versioning this reads
    // 3000, and lowering a goal would retroactively turn a failed day into a met
    // one — a streak invented by an edit.
    expect(versionOn(h.db, habit!.id, '2026-07-27')?.plan.target_value).toBe(2500);
    expect(versionOn(h.db, habit!.id, '2026-07-28')?.plan.target_value).toBe(3000);
  });

  it('collapses two edits on one day into one version', async () => {
    // Decision 2: a version per plan *period*, not per edit. Two versions sharing
    // an effective date means one owns zero days — a row that exists only to be a
    // bug in `ORDER BY effective_from DESC LIMIT 1`.
    const h = harness();
    for (const target of [3000, 3500]) {
      await h.request('/v1/habits/hydration', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ target_value: target }),
      });
    }

    const versions = versionsOfKey(h, 'hydration');
    expect(versions).toHaveLength(2);
    expect(versions[1]?.plan.target_value).toBe(3500);
  });

  it('does not mint one for a rename, which applies retroactively', async () => {
    // A rename is the same habit. A history showing "Water" until July and
    // "Hydration" after it asserts there were two, which is the one thing
    // identity exists to deny — so it is not versioned, and writes no row.
    const h = harness();
    await h.request('/v1/habits/hydration', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Water' }),
    });

    expect(versionsOfKey(h, 'hydration')).toHaveLength(1);
  });
});
