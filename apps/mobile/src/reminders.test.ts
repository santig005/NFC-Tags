/**
 * The plan the phone leaves behind for something that will still be awake.
 *
 * Everything here is about the app not being alive at any of the moments it is
 * describing. It writes the whole day at once, and whatever it gets wrong will
 * be wrong hours later with nothing running to notice.
 */

import { describe, expect, it, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { migrate } from './migrations';
import { importSnapshot } from './snapshot';
import { planToday } from './reminders';
import { NOW, SNAPSHOT } from './__fixtures__/serverDay';
import type { ExportResponse } from '@nfc-tags/schemas';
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

/** The fixture, with wind-down asking to be nudged at a wall-clock time. */
function nudging(over: Record<string, unknown> = {}): ExportResponse {
  return {
    ...SNAPSHOT,
    habits: SNAPSHOT.habits.map((habit) =>
      habit.definition.key === 'wind-down'
        ? {
            ...habit,
            definition: {
              ...habit.definition,
              reminders: { at: ['20:45'], offsets_minutes: [0], ...over },
            },
          }
        : habit,
    ),
  } as ExportResponse;
}

describe('planning today', () => {
  let db: SqlDatabase;

  beforeEach(async () => {
    db = inMemory();
    await migrate(db);
  });

  it('names the habit, because a nudge saying nothing is an interruption', async () => {
    await importSnapshot(db, nudging(), NOW);
    const plan = await planToday(db, NOW);

    const entry = plan.entries.find((row) => row.habit_key === 'wind-down');
    expect(entry?.title).toBe('Wind-down routine');
  });

  it('carries the day it covers, so a stale plan is visible', async () => {
    await importSnapshot(db, nudging(), NOW);
    const plan = await planToday(db, NOW);

    expect(plan.local_date).toBe('2026-07-28');
    expect(plan.planned_at).toBe(NOW);
  });

  it('says what is still owed when there is an amount to say', async () => {
    // A nudge that can be acted on without opening anything is the difference
    // between a reminder and an interruption.
    const withHydration = {
      ...SNAPSHOT,
      habits: SNAPSHOT.habits.map((habit) =>
        habit.definition.key === 'hydration'
          ? {
              ...habit,
              definition: {
                ...habit.definition,
                reminders: { at: ['23:00'], offsets_minutes: [0] },
              },
            }
          : habit,
      ),
    } as ExportResponse;

    await importSnapshot(db, withHydration, NOW);
    const plan = await planToday(db, NOW);

    expect(plan.entries.find((row) => row.habit_key === 'hydration')?.body).toContain('ml');
  });

  it('plans nothing at all before a first sync', async () => {
    // No habits and no profile. "I do not know" and "nothing today" have to look
    // the same here, because the only safe reading of either is to register
    // nothing.
    const plan = await planToday(db, NOW);

    expect(plan.entries).toEqual([]);
    expect(plan.local_date).toBe('');
  });

  it('leaves a habit with no reminder config out of it', async () => {
    await importSnapshot(db, SNAPSHOT, NOW);
    const plan = await planToday(db, NOW);

    expect(plan.entries).toEqual([]);
  });

  it('is in time order, so the reader does not have to sort', async () => {
    await importSnapshot(db, nudging({ at: ['22:00', '20:45', '21:30'] }), NOW);
    const plan = await planToday(db, NOW);

    const times = plan.entries.map((entry) => entry.at);
    expect([...times].sort((a, b) => a - b)).toEqual(times);
  });

  it('drops what quiet hours cover rather than moving it', async () => {
    // Deferring it to the end of the quiet window turns tonight's reminder into
    // tomorrow morning's notification about yesterday, which is how an app's
    // notifications get turned off entirely.
    const quiet = nudging({ at: ['23:00'] });
    await importSnapshot(
      db,
      { ...quiet, profile: { ...quiet.profile, quiet_from: '22:30', quiet_to: '06:30' } },
      NOW,
    );

    expect((await planToday(db, NOW)).entries).toEqual([]);
  });

  it('keeps one that lands just before quiet hours start', async () => {
    // The boundary matters more than the middle: a nudge at 22:00 is the last
    // useful one of the evening, and losing it to an off-by-one would look like
    // the feature simply not working.
    const quiet = nudging({ at: ['22:00'] });
    await importSnapshot(
      db,
      { ...quiet, profile: { ...quiet.profile, quiet_from: '22:30', quiet_to: '06:30' } },
      NOW,
    );

    expect((await planToday(db, NOW)).entries).toHaveLength(1);
  });
});
