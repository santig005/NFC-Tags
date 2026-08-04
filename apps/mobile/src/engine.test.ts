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
import { computeDay, computeHistory, computeToday } from './engine';
import { importSnapshot } from './snapshot';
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
