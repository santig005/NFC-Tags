/**
 * A streak must not depend on which screens someone opened.
 *
 * The phone stores window rows and closes them as a side effect of computing a
 * day, and it only ever computes today — so yesterday kept whatever status it
 * held when the app was last open, which for any habit whose last window closes
 * after that is `pending`. The walk read that as "not finished" and stopped, and
 * **the streak could not exceed 1** unless the person happened to open History,
 * which rebuilds a range and repairs the rows on the way past
 * (`docs/what-two-engines-cost.md` §3.1). A fresh install was worse: an import
 * writes no window rows at all, so the whole past read as incomplete. The server
 * swept every pending row on each tick and that sweep had no owner here.
 *
 * So this is stated as a property rather than as a fixture, because a fixture
 * would have to name a number and the bug is precisely that the number depends on
 * something invisible: **asking about today alone must answer what materialising
 * every day answers.** The log is built, only `computeToday` is called, and the
 * result is held against a full `computeHistory` pass over a database that has
 * seen nothing else.
 */

import type { ExportResponse } from '@nfc-tags/schemas';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { computeHistory, computeToday } from './engine';
import { migrate } from './migrations';
import { addDays } from './month';
import { importSnapshot } from './snapshot';
import type { SqlDatabase, SqlValue } from './sql';

/** 2026-07-28 16:30 in Bogotá, which is before the day's window opens at 20:00. */
const NOW = Date.UTC(2026, 6, 28, 21, 30);
const TODAY = '2026-07-28';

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

/**
 * A wind-down habit finished on each of the `days` local dates before today.
 *
 * Deliberately a `deadline` habit: one window a day, opening at 20:00 and due at
 * 21:30, so today's is still ahead and every past day's has long closed. That is
 * the shape the defect needed — a habit whose window closes after the last time
 * anybody looked.
 */
function loggedOn(days: readonly string[]): ExportResponse {
  return {
    exported_at: '2026-07-28T21:30:00.000Z',
    profile: {
      timezone: 'America/Bogota',
      day_start: '04:00',
      quiet_from: null,
      quiet_to: null,
    },
    habits: [
      {
        id: '3a57f8b7-16ff-4233-953a-33eb1058cb65',
        archived_at: null,
        created_at: '2026-06-30T05:00:00.000Z',
        definition: {
          key: 'wind-down',
          name: 'Wind-down routine',
          type: 'deadline',
          unit: null,
          target_value: null,
          step_value: null,
          schedule: { kind: 'deadline', opens_at: '20:00', due_at: '21:30' },
          dedupe_seconds: 60,
          backfill_hours: 36,
          active: true,
        },
      },
    ],
    events: days.map((date, index) => ({
      client_event_id: `test-event-${String(index).padStart(6, '0')}`,
      habit_key: 'wind-down',
      source: 'manual',
      // 20:30 in Bogotá on `date`, which is half past one the next morning in UTC
      // and still that local date under an 04:00 day boundary.
      occurred_at: `${addDays(date, 1)}T01:30:00.000Z`,
      value: 1,
      voided_at: null,
      corrected_for: null,
      entered_at: null,
    })),
  } as ExportResponse;
}

/** The days immediately before today, oldest first. */
function runOf(length: number): string[] {
  return Array.from({ length }, (_, index) => addDays(TODAY, index - length));
}

async function seeded(snapshot: ExportResponse): Promise<SqlDatabase> {
  const db = inMemory();
  await migrate(db);
  await importSnapshot(db, snapshot, NOW);
  return db;
}

async function streakOf(db: SqlDatabase, now = NOW): Promise<number> {
  const today = await computeToday(db, now);
  return today?.habits[0]?.streak_days ?? -1;
}

describe.each([1, 2, 5, 9])('a run of %i days ending yesterday', (length) => {
  const snapshot = loggedOn(runOf(length));

  it('is the whole run, from asking about today and nothing else', async () => {
    expect(await streakOf(await seeded(snapshot))).toBe(length);
  });

  it('answers what materialising every day answers', async () => {
    // The property. One database is asked about today only; the other has had
    // every day of the lookback computed first, which is what opening History
    // does and what used to be the difference between a streak of nine and a
    // streak of nothing.
    const asked = await seeded(snapshot);
    const walked = await seeded(snapshot);

    await computeHistory(walked, addDays(TODAY, -30), TODAY, NOW);

    expect(await streakOf(asked)).toBe(await streakOf(walked));
  });
});

describe('what still breaks a run', () => {
  it('stops at a day that was missed', async () => {
    // Five days, with the third from last skipped entirely. Repairing the rows
    // must not paper over a day that genuinely did not happen.
    const days = runOf(5).filter((date) => date !== addDays(TODAY, -3));

    expect(await streakOf(await seeded(loggedOn(days)))).toBe(2);
  });

  it('is nothing at all when yesterday was missed', async () => {
    expect(await streakOf(await seeded(loggedOn(runOf(5).slice(0, -1))))).toBe(0);
  });

  it('counts today once it is finished, without waiting for tomorrow', async () => {
    // A run of five ends at five while today's window is still ahead. Once the
    // day's own entry satisfies it, six — and today is the one date the walk may
    // not repair, because a window pending today is pending rather than stale.
    const db = await seeded(loggedOn([...runOf(5), TODAY]));

    // 21:00 in Bogotá, half an hour after this evening's entry and before its
    // window is even due.
    expect(await streakOf(db, Date.UTC(2026, 6, 29, 2, 0))).toBe(6);
  });
});
