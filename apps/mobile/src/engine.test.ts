/**
 * The phone's engine, held to the server's own answer.
 *
 * This is the test that decides whether the inversion is safe. Both sides run
 * `packages/core`, so the domain arithmetic was never in doubt; what is being
 * checked is everything around it — which events belong to which day under a
 * 04:00 boundary, what a voided entry contributes, when a window closes, and
 * whether replaying a log lands in the same place as mutating rows as taps
 * arrive.
 *
 * The expected values are not written here. They come from
 * `__fixtures__/serverDay.ts`, captured from `apps/api`'s test harness on a
 * frozen clock, so a disagreement is a real disagreement rather than a guess
 * about what the server would have said.
 */

import { describe, expect, it, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { migrate } from './migrations';
import { computeDay, computeHistory, computeToday, schedulableWindows } from './engine';
import { importSnapshot } from './snapshot';
import { BACKFILL_EFFECTIVE_FROM, upsertVersion } from './versions';
import { NOW, SERVER_TODAY, SNAPSHOT } from './__fixtures__/serverDay';
import type { SqlDatabase, SqlValue } from './sql';
import type { TodayHabit, TodayResponse } from '@nfc-tags/schemas';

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

const byKey = (today: TodayResponse, key: string): TodayHabit | undefined =>
  today.habits.find((entry) => entry.habit.key === key);

describe('computeToday', () => {
  let db: SqlDatabase;

  beforeEach(async () => {
    db = inMemory();
    await migrate(db);
    await importSnapshot(db, SNAPSHOT, NOW);
  });

  it('resolves the same day the server did', async () => {
    const today = await computeToday(db, NOW);

    expect(today?.local_date).toBe(SERVER_TODAY.local_date);
    expect(today?.timezone).toBe(SERVER_TODAY.timezone);
    expect(today?.day_start).toBe('04:00');
  });

  it('reproduces every habit’s progress exactly', async () => {
    const today = await computeToday(db, NOW);

    for (const expected of SERVER_TODAY.habits) {
      const actual = byKey(today!, expected.habit.key);
      expect(actual, `missing habit ${expected.habit.key}`).toBeDefined();
      expect(actual?.progress, expected.habit.key).toEqual(expected.progress);
    }
  });

  it('produces the same sentence, which every client displays verbatim', async () => {
    const today = await computeToday(db, NOW);

    for (const expected of SERVER_TODAY.habits) {
      expect(byKey(today!, expected.habit.key)?.message).toBe(expected.message);
    }
  });

  it('draws the same shape of day: the windows and their statuses', async () => {
    const today = await computeToday(db, NOW);

    for (const expected of SERVER_TODAY.habits) {
      const actual = byKey(today!, expected.habit.key);
      // Ids are deliberately not compared: the server mints a UUID per window
      // and the phone derives one from habit, date and index so that rebuilding
      // a day is stable. Everything the id stands for is compared instead.
      expect(
        actual?.windows.map(({ id: _id, ...rest }) => rest),
        expected.habit.key,
      ).toEqual(expected.windows.map(({ id: _id, ...rest }) => rest));
    }
  });

  it('points at the same window to act on', async () => {
    const today = await computeToday(db, NOW);
    const hydration = byKey(today!, 'hydration');
    const serverHydration = byKey(SERVER_TODAY, 'hydration');

    const chosenIndex = hydration?.windows.findIndex(
      (window) => window.id === hydration.current_window_id,
    );
    const serverIndex = serverHydration?.windows.findIndex(
      (window) => window.id === serverHydration.current_window_id,
    );

    expect(chosenIndex).toBe(serverIndex);
  });

  it('leaves a voided entry out of the totals but keeps it in the log', async () => {
    // The fixture contains four hydration taps, one of them undone. 1.5 L rather
    // than 2 L is the whole assertion, and the server agrees.
    const today = await computeToday(db, NOW);

    expect(byKey(today!, 'hydration')?.progress.done).toBe(1500);
    expect(SNAPSHOT.events.filter((event) => event.voided_at !== null)).toHaveLength(1);
  });

  it('says nothing rather than nothing-yet when no snapshot has been imported', async () => {
    const empty = inMemory();
    await migrate(empty);

    // Null is not an empty day. A fresh install that has never reached the
    // server must not render as "you have no habits".
    expect(await computeToday(empty, NOW)).toBeNull();
  });

  it('is stable when the same day is computed twice', async () => {
    const first = await computeToday(db, NOW);
    const second = await computeToday(db, NOW);

    // Rebuilding is the update path for every edit, so it has to be a fixed
    // point: the second pass reads the rows the first one wrote.
    expect(second).toEqual(first);
  });
});

describe('the plan for a day is frozen once it is materialised', () => {
  let db: SqlDatabase;

  beforeEach(async () => {
    db = inMemory();
    await migrate(db);
    await importSnapshot(db, SNAPSHOT, NOW);
  });

  it('does not rewrite a past day when the goal changes', async () => {
    // The day happens under a 2.5 L target, and the windows are written down.
    const before = await computeToday(db, NOW);
    const expectedBefore = byKey(before!, 'hydration')?.windows.map((w) => w.expected_value);
    expect(expectedBefore).toEqual([500, 500, 500, 500, 500]);

    // The goal is raised afterwards, the way editing a habit would raise it.
    const raised = {
      ...SNAPSHOT,
      habits: SNAPSHOT.habits.map((habit) =>
        habit.definition.key === 'hydration'
          ? { ...habit, definition: { ...habit.definition, target_value: 5000, step_value: 1000 } }
          : habit,
      ),
    };
    await importSnapshot(db, raised, NOW);

    // Editing an entry rebuilds the day. Without the freeze this is where last
    // Tuesday quietly becomes a 5 L day that was failed.
    const after = await computeToday(db, NOW);
    expect(byKey(after!, 'hydration')?.windows.map((w) => w.expected_value)).toEqual(
      expectedBefore,
    );
  });

  it('still recomputes the fill from the log, so an undo takes effect', async () => {
    await computeToday(db, NOW);

    // Take back one of the three applied entries.
    const target = SNAPSHOT.events.find((event) => event.voided_at === null)!;
    await db.run('UPDATE events SET voided_at = ? WHERE client_event_id = ?', [
      NOW,
      target.client_event_id,
    ]);

    const after = await computeToday(db, NOW);
    // 1.5 L less the 500 ml just undone. The shape is frozen; the fill is not.
    expect(byKey(after!, 'hydration')?.progress.done).toBe(1000);
  });

  it('does not double-count when the same day is rebuilt repeatedly', async () => {
    await computeToday(db, NOW);
    await computeToday(db, NOW);
    const third = await computeToday(db, NOW);

    // The reason `filled_value` is reset before the replay: reusing the stored
    // fill would accumulate the log again on every pass.
    expect(byKey(third!, 'hydration')?.progress.done).toBe(1500);
  });
});

describe('history', () => {
  let db: SqlDatabase;

  beforeEach(async () => {
    db = inMemory();
    await migrate(db);
    await importSnapshot(db, SNAPSHOT, NOW);
  });

  it('computes any past day with the same pass as today', async () => {
    const day = await computeDay(db, '2026-07-28', NOW);
    expect(day?.local_date).toBe('2026-07-28');
    expect(byKey(day!, 'hydration')?.progress.done).toBe(1500);
  });

  it('invents nothing for days before the habit existed', async () => {
    // The habit was created on 2026-07-28. Without the guard, asking for the
    // 20th would generate five windows from today's config and close every one
    // as missed — a past of failures that never happened, written to disk.
    const day = await computeDay(db, '2026-07-20', NOW);

    expect(byKey(day!, 'hydration')?.windows).toEqual([]);
    const rows = await db.all<{ n: number }>(
      "SELECT COUNT(*) AS n FROM windows WHERE local_date = '2026-07-20'",
    );
    expect(rows[0]?.n).toBe(0);
  });

  it('rolls a range up into one row per day', async () => {
    const history = await computeHistory(db, '2026-07-26', '2026-07-28', NOW);

    expect(history.map((row) => row.localDate)).toEqual([
      '2026-07-26',
      '2026-07-27',
      '2026-07-28',
    ]);
    // Nothing applied before the habits existed, which is different from
    // everything having been missed.
    expect(history[0]?.applicable).toBe(0);
    expect(history[2]?.applicable).toBeGreaterThan(0);
    expect(history[2]?.anyLogged).toBe(true);
  });
});

/**
 * The anchor a `periodic` schedule counts from.
 *
 * goals-that-evolve §5.1, and it is a prerequisite rather than a follow-up: the
 * fourteen-day list touches few enough past days to hide it, and a month grid
 * generates enough to make it fire on almost every cell.
 */
describe('a periodic habit on a past day', () => {
  let db: SqlDatabase;

  /** Created early enough that no day under test predates it. */
  const bedsheets = {
    ...SNAPSHOT,
    habits: [
      {
        id: 'bedsheets-id',
        archived_at: null,
        created_at: '2026-07-01T05:00:00.000Z',
        definition: {
          key: 'bedsheets',
          name: 'Bedsheets',
          type: 'periodic' as const,
          unit: null,
          target_value: null,
          step_value: null,
          schedule: { kind: 'periodic' as const, every_days: 7, preferred_time: '10:00' },
          dedupe_seconds: 60,
          backfill_hours: 36,
          active: true,
        },
      },
    ],
    events: [],
  };

  beforeEach(async () => {
    db = inMemory();
    await migrate(db);
    await importSnapshot(db, bedsheets, NOW);
  });

  it('does not let a later completion erase an earlier day', async () => {
    // Materialise the 26th first and mark it done — the ordinary thing to have
    // happened. Then look at the 20th, as a calendar scrolling backwards does.
    await computeDay(db, '2026-07-26', NOW);
    await db.run("UPDATE windows SET status = 'satisfied' WHERE local_date = '2026-07-26'");

    const earlier = await computeDay(db, '2026-07-20', NOW);

    // Without the date bound the anchor is the 26th, six days *after* the day
    // being generated. The interval reads as negative, which is shorter than
    // seven, so the habit silently reports as not applying — on a day it plainly
    // did, and with nowhere for an entry on it to land.
    expect(byKey(earlier!, 'bedsheets')?.windows).toHaveLength(1);
  });

  it('anchors on the last completion before the day, not the last one there is', async () => {
    // The test the query has to pass on its own. Two completions, one on each
    // side of the day being asked about.
    //
    // Ignoring a future anchor is not enough here: with the 26th discarded and
    // the 15th never looked at, the habit reads as never completed and the 20th
    // comes back due — five days after it was done, on a seven-day interval.
    // Only a query bounded by the day gets the 15th, and only the 15th gives the
    // right answer.
    await computeDay(db, '2026-07-15', NOW);
    await db.run("UPDATE windows SET status = 'satisfied' WHERE local_date = '2026-07-15'");
    await computeDay(db, '2026-07-26', NOW);
    await db.run("UPDATE windows SET status = 'satisfied' WHERE local_date = '2026-07-26'");

    const inside = await computeDay(db, '2026-07-20', NOW);
    expect(byKey(inside!, 'bedsheets')?.windows).toEqual([]);
  });
});

/**
 * A goal that moved, and a past day that must not move with it.
 *
 * This is the point of the whole versions change, and it cannot be proved by the
 * tests above: with one version minted from the definition, a versioned read and
 * an unversioned one give identical answers. It takes two versions and a day on
 * each side of the boundary.
 */
describe('two plans, one habit', () => {
  let db: SqlDatabase;

  const water = {
    ...SNAPSHOT,
    habits: [
      {
        id: 'water-id',
        archived_at: null,
        created_at: '2026-07-01T05:00:00.000Z',
        definition: {
          key: 'hydration',
          name: 'Hydration',
          type: 'count' as const,
          unit: 'ml',
          target_value: 2500,
          step_value: 500,
          schedule: {
            kind: 'distributed' as const,
            start: '07:00',
            end: '20:00',
            carry_over: true,
          },
          dedupe_seconds: 60,
          backfill_hours: 36,
          active: true,
        },
      },
    ],
    events: [],
  };

  const targetOn = async (date: string): Promise<number | null> => {
    const day = await computeDay(db, date, NOW);
    return byKey(day!, 'hydration')?.progress.target ?? null;
  };

  const askedFor = async (date: string): Promise<number> => {
    const day = await computeDay(db, date, NOW);
    const windows = byKey(day!, 'hydration')?.windows ?? [];
    return windows.reduce((sum, window) => sum + (window.expected_value ?? 0), 0);
  };

  beforeEach(async () => {
    db = inMemory();
    await migrate(db);
    await importSnapshot(db, water, NOW);
    // From the 3rd of August, ask for less.
    await upsertVersion(db, {
      habitKey: 'hydration',
      effectiveFrom: '2026-08-03',
      plan: {
        schedule: { kind: 'distributed', start: '07:00', end: '20:00', carry_over: true },
        unit: 'ml',
        target_value: 1000,
        step_value: 500,
      },
      origin: 'asserted',
      createdAt: NOW,
    });
  });

  it('asks a past day for what it was asked for then', async () => {
    // The day before the new plan takes effect keeps the old one. Without the
    // version this rebuilds under today's goal, and lowering a target would
    // retroactively turn a failed day into a met one.
    expect(await askedFor('2026-08-02')).toBe(2500);
    expect(await targetOn('2026-08-02')).toBe(2500);
  });

  it('asks a day inside the new plan for the new amount', async () => {
    expect(await askedFor('2026-08-04')).toBe(1000);
    expect(await targetOn('2026-08-04')).toBe(1000);
  });

  it('changes on the effective date itself, not the day after', async () => {
    // `effective_from` owns its own date. Off by one here would put the boundary
    // somewhere nobody asked for, and silently.
    expect(await askedFor('2026-08-03')).toBe(1000);
  });

  it('keeps the plan and the target agreeing on every day', async () => {
    // The live bug in §0.3 is exactly these two disagreeing: windows generated
    // from one plan and `progress.target` read from another, so a day asked for
    // 2.5 L while reporting a target of 2 L.
    for (const date of ['2026-08-01', '2026-08-02', '2026-08-03', '2026-08-04']) {
      expect(await askedFor(date)).toBe(await targetOn(date));
    }
  });
});

/**
 * A goal edit taking effect, which it did not before.
 *
 * §0.3, and it was live: `rebuildDay` reused whatever window rows it found, so a
 * changed goal left the old plan standing on screen while `progress.target`
 * moved — a day asking for 2.5 L and reporting a target of 2 L. Decision 4 is
 * the fix, and it is a *delete*: the version becomes the single record of the
 * plan, and a cached row that survived would be a second one.
 */
describe('a version landing on a day the cache already holds', () => {
  let db: SqlDatabase;

  const water = {
    ...SNAPSHOT,
    habits: [
      {
        id: 'water-id',
        archived_at: null,
        created_at: '2026-07-01T05:00:00.000Z',
        definition: {
          key: 'hydration',
          name: 'Hydration',
          type: 'count' as const,
          unit: 'ml',
          target_value: 2500,
          step_value: 500,
          schedule: {
            kind: 'distributed' as const,
            start: '07:00',
            end: '20:00',
            carry_over: true,
          },
          dedupe_seconds: 60,
          backfill_hours: 36,
          active: true,
        },
      },
    ],
    events: [],
  };

  const smaller = {
    schedule: { kind: 'distributed' as const, start: '07:00', end: '20:00', carry_over: true },
    unit: 'ml',
    target_value: 1000,
    step_value: 500,
  };

  const rowsOn = async (date: string): Promise<number> => {
    const rows = await db.all<{ n: number }>(
      'SELECT COUNT(*) AS n FROM windows WHERE habit_key = ? AND local_date = ?',
      ['hydration', date],
    );
    return rows[0]?.n ?? 0;
  };

  const askedFor = async (date: string): Promise<number> => {
    const day = await computeDay(db, date, NOW);
    return (byKey(day!, 'hydration')?.windows ?? []).reduce(
      (sum, window) => sum + (window.expected_value ?? 0),
      0,
    );
  };

  beforeEach(async () => {
    db = inMemory();
    await migrate(db);
    await importSnapshot(db, water, NOW);
    // Materialise the days first, so there is a cache for the version to have
    // to get past. Without this the test proves nothing about deleting.
    await computeDay(db, '2026-08-01', NOW);
    await computeDay(db, '2026-08-04', NOW);
    expect(await rowsOn('2026-08-04')).toBeGreaterThan(0);
  });

  it('takes effect on the day it is effective from', async () => {
    await upsertVersion(db, {
      habitKey: 'hydration',
      effectiveFrom: '2026-08-04',
      plan: smaller,
      origin: 'asserted',
      createdAt: NOW,
    });

    // The cached rows for that day are gone rather than rewritten.
    expect(await rowsOn('2026-08-04')).toBe(0);
    // And regenerate under the plan that was just asserted.
    expect(await askedFor('2026-08-04')).toBe(1000);
  });

  it('leaves the days before it exactly as they were', async () => {
    await upsertVersion(db, {
      habitKey: 'hydration',
      effectiveFrom: '2026-08-04',
      plan: smaller,
      origin: 'asserted',
      createdAt: NOW,
    });

    expect(await rowsOn('2026-08-01')).toBeGreaterThan(0);
    expect(await askedFor('2026-08-01')).toBe(2500);
  });

  it('does nothing when the plan has not actually changed', async () => {
    // An import replays every version on every sync. Dropping the cache each
    // time would regenerate every window several times an hour for nothing.
    const before = await db.all<{ id: string }>('SELECT id FROM windows ORDER BY id');

    await importSnapshot(db, water, NOW);

    const after = await db.all<{ id: string }>('SELECT id FROM windows ORDER BY id');
    expect(after).toEqual(before);
  });

  it('never lets a backfilled version delete anything', async () => {
    // Its effective date is the sentinel, so "from there forward" is everything
    // — and on a phone upgrading from the frozen-window model those rows are the
    // only surviving record of what past days actually asked for. A backfilled
    // version is a claim, not a record.
    await upsertVersion(db, {
      habitKey: 'hydration',
      effectiveFrom: BACKFILL_EFFECTIVE_FROM,
      plan: smaller,
      origin: 'backfilled',
      createdAt: NOW,
    });

    expect(await rowsOn('2026-08-01')).toBeGreaterThan(0);
    expect(await rowsOn('2026-08-04')).toBeGreaterThan(0);
  });

  it('arrives through an ordinary sync, which is how a goal edit reaches here', async () => {
    // The path that matters in practice, and the one §5.6 says does not exist:
    // the phone does not regenerate on a habit edit at all, where the server
    // does. It edits, the export carries the new version, the import applies it,
    // and the day it governs regenerates. Nothing else pushes a goal down here.
    await importSnapshot(
      db,
      {
        ...water,
        habits: water.habits.map((habit) => ({
          ...habit,
          versions: [
            {
              effective_from: '2026-08-04',
              plan: smaller,
              origin: 'asserted' as const,
              created_at: new Date(NOW).toISOString(),
            },
          ],
        })),
      },
      NOW,
    );

    expect(await askedFor('2026-08-04')).toBe(1000);
    expect(await askedFor('2026-08-01')).toBe(2500);
  });
});

/**
 * A weekly quota across the days of its period.
 *
 * goals-that-evolve decision 9. A gym target of three a week filed under one
 * Monday and blank for the other six reads as a habit that failed six days a
 * week, which is the opposite of what happened. The period's state belongs to
 * the whole period.
 */
describe('a quota habit on the days of its period', () => {
  let db: SqlDatabase;

  const gym = {
    ...SNAPSHOT,
    habits: [
      {
        id: 'gym-id',
        archived_at: null,
        created_at: '2026-07-01T05:00:00.000Z',
        definition: {
          key: 'gym',
          name: 'Gym',
          type: 'quota' as const,
          unit: 'sessions',
          target_value: null,
          step_value: 1,
          schedule: { kind: 'quota' as const, period: 'week' as const, target_count: 3 },
          dedupe_seconds: 60,
          backfill_hours: 36,
          active: true,
        },
      },
    ],
    events: [],
  };

  beforeEach(async () => {
    db = inMemory();
    await migrate(db);
    await importSnapshot(db, gym, NOW);
  });

  it('applies on every day of the week, not only on the window date', () => {
    // Nothing to assert about rendering here — what the grid needs is for the
    // engine to report the habit as applicable across the period, so a day in
    // the middle of the week is not "nothing was asked of you".
    return Promise.all(
      // 2026-07-27 is a Monday; the rest of that week follows.
      ['2026-07-27', '2026-07-29', '2026-08-01', '2026-08-02'].map(async (date) => {
        const day = await computeDay(db, date, NOW);
        expect(byKey(day!, 'gym')?.windows.length, date).toBeGreaterThan(0);
      }),
    );
  });

  it('reports the same period state on each of those days', async () => {
    // One period, one verdict. A day in the middle showing a different progress
    // than its Monday would mean the grid could draw the same week two ways.
    const monday = await computeDay(db, '2026-07-27', NOW);
    const thursday = await computeDay(db, '2026-07-30', NOW);

    expect(byKey(thursday!, 'gym')?.progress).toEqual(byKey(monday!, 'gym')?.progress);
    expect(byKey(thursday!, 'gym')?.windows).toEqual(byKey(monday!, 'gym')?.windows);
  });

  it('still paces its sentence from the day being asked about', () => {
    // The one thing that legitimately differs across the band, and it should:
    // "4 days left" is true on Thursday and "7 days left" is not. The state is
    // the period's; the urgency is the day's.
    return Promise.all(
      [
        ['2026-07-27', '7 days left'],
        ['2026-07-30', '4 days left'],
      ].map(async ([date, expected]) => {
        const day = await computeDay(db, date!, NOW);
        expect(byKey(day!, 'gym')?.message, date).toContain(expected!);
      }),
    );
  });

  it('rolls the whole week up as applicable rather than as six blanks', async () => {
    const history = await computeHistory(db, '2026-07-27', '2026-08-02', NOW);

    expect(history).toHaveLength(7);
    expect(history.every((row) => row.applicable === 1)).toBe(true);
  });
});

/**
 * The one door scheduling is allowed through.
 *
 * editing-a-past-day §5's second hazard, and this exists *before* the hazard
 * can: `rebuildDay` is where the windows are, so scheduling would naturally be
 * put there — and then correcting an entry on a day in July would schedule
 * July's reminders, every one already in the past, all firing at once.
 */
describe('schedulableWindows', () => {
  const day = (localDate: string, statuses: string[]): TodayResponse =>
    ({
      local_date: localDate,
      timezone: 'America/Bogota',
      day_start: '04:00',
      habits: [
        {
          habit: { key: 'hydration', name: 'Agua' },
          progress: {
            done: 0,
            target: 2500,
            unit: 'ml',
            behind_by: 0,
            remaining: 2500,
            next_due_at: null,
            windows_satisfied: 0,
            windows_total: statuses.length,
          },
          message: '',
          current_window_id: null,
          streak_days: 0,
          windows: statuses.map((status, index) => ({
            id: `w-${index}`,
            index,
            opens_at: '2026-08-06T12:00:00.000Z',
            due_at: '2026-08-06T13:00:00.000Z',
            expected_value: 500,
            filled_value: 0,
            status,
          })),
        },
      ],
    }) as TodayResponse;

  it('offers the windows still owed something today', () => {
    const windows = schedulableWindows(day('2026-08-06', ['pending', 'satisfied']), '2026-08-06');
    expect(windows.map((window) => window.id)).toEqual(['w-0']);
  });

  it('offers nothing at all for any day but the one happening now', () => {
    // The whole point. A rebuild of a past day reaches this with a full set of
    // windows and must come away with none.
    expect(schedulableWindows(day('2026-07-28', ['pending', 'pending']), '2026-08-06')).toEqual([]);
  });

  it('still offers a window an undo re-opened today', () => {
    // Keyed on the date rather than on "was this a rebuild", which gets the
    // legitimate case right for free: voiding a duplicate logged this morning
    // re-opens a window whose reminder should fire again.
    const windows = schedulableWindows(day('2026-08-06', ['pending']), '2026-08-06');
    expect(windows).toHaveLength(1);
  });
});
