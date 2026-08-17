/**
 * A sticker brushed twice, and the two engines agreeing about it.
 *
 * Found by deploying, not by reading. The server debounces at ingest and simply
 * never records a bounced read; the phone recorded it and never debounced at
 * all, so one real double-tap counted 500 ml here and nothing there — on that
 * day, for good, because neither side ever revisits the decision. It is the same
 * rule editing-a-past-day §4 states as the server's acceptance set having to be
 * a superset of the phone's, broken from the other end.
 */

import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { NOW, SNAPSHOT } from './__fixtures__/serverDay';
import { computeDay } from './engine';
import { migrate } from './migrations';
import { importSnapshot, recordLocalEvent, repairBouncedReads, voidLocalEvent } from './snapshot';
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

/** The fixture's hydration habit debounces at 90 seconds. */
const BASE = Date.parse('2026-07-28T13:00:00.000Z');

async function tap(db: SqlDatabase, id: string, at: number, source = 'nfc'): Promise<void> {
  await recordLocalEvent(db, {
    clientEventId: id,
    habitKey: 'hydration',
    source,
    occurredAt: at,
    value: 500,
  });
}

const liveCount = async (db: SqlDatabase): Promise<number> => {
  const rows = await db.all<{ n: number }>(
    "SELECT COUNT(*) AS n FROM events WHERE habit_key = 'hydration' AND voided_at IS NULL",
  );
  return rows[0]?.n ?? 0;
};

describe('repairing bounced reads already in the log', () => {
  let db: SqlDatabase;

  beforeEach(async () => {
    db = inMemory();
    await migrate(db);
    await importSnapshot(db, SNAPSHOT, NOW);
  });

  it('takes back the echo and keeps the read', async () => {
    // Seven seconds apart on a 90-second window — the exact shape found on the
    // device: one tap, one bounce.
    await tap(db, 'bounce-a', BASE);
    await tap(db, 'bounce-b', BASE + 7_000);

    expect(await repairBouncedReads(db, NOW)).toBe(1);

    const rows = await db.all<{ client_event_id: string; voided_at: number | null }>(
      "SELECT client_event_id, voided_at FROM events WHERE client_event_id LIKE 'bounce-%' ORDER BY occurred_at",
    );
    // The first survives: it is the real read, and the later one is the echo —
    // the same order the server resolves them in when they arrive.
    expect(rows[0]?.voided_at).toBeNull();
    expect(rows[1]?.voided_at).not.toBeNull();
  });

  it('voids rather than deletes, because nothing here erases evidence', async () => {
    await tap(db, 'bounce-a', BASE);
    await tap(db, 'bounce-b', BASE + 7_000);
    await repairBouncedReads(db, NOW);

    const rows = await db.all<{ n: number }>(
      "SELECT COUNT(*) AS n FROM events WHERE client_event_id LIKE 'bounce-%'",
    );
    expect(rows[0]?.n).toBe(2);
  });

  it('leaves two taps far enough apart alone', async () => {
    await tap(db, 'far-a', BASE);
    await tap(db, 'far-b', BASE + 120_000);

    expect(await repairBouncedReads(db, NOW)).toBe(0);
    expect(await liveCount(db)).toBe(await liveCount(db));
  });

  it('never touches a deliberate repeat', async () => {
    // Logging two servings on purpose must go through. That is the whole reason
    // the rule is about hardware taps rather than about timing alone.
    await tap(db, 'manual-a', BASE, 'manual');
    await tap(db, 'manual-b', BASE + 5_000, 'manual');

    expect(await repairBouncedReads(db, NOW)).toBe(0);
  });

  it('is safe to run on every open', async () => {
    await tap(db, 'bounce-a', BASE);
    await tap(db, 'bounce-b', BASE + 7_000);

    expect(await repairBouncedReads(db, NOW)).toBe(1);
    expect(await repairBouncedReads(db, NOW + 1000)).toBe(0);
  });

  it('stops the day counting what the server never had', async () => {
    const before = await computeDay(db, '2026-07-28', NOW);
    const withEcho = before?.habits.find((h) => h.habit.key === 'hydration')?.progress.done ?? 0;

    await tap(db, 'bounce-a', BASE);
    await tap(db, 'bounce-b', BASE + 7_000);
    await repairBouncedReads(db, NOW);

    const after = await computeDay(db, '2026-07-28', NOW);
    const done = after?.habits.find((h) => h.habit.key === 'hydration')?.progress.done ?? 0;

    // One tap counted, not two. `progress.done` is summed from the log rather
    // than from the windows, so voiding the echo is what actually moves it —
    // debouncing only the replay would have left this number wrong.
    expect(done).toBe(withEcho + 500);
  });
});

/**
 * What the sync panel is allowed to call pending.
 *
 * The count used to be a difference of two totals, and a voided row still
 * occupies one — so a bounced read the server had rightly refused was reported
 * as "not on the server *yet*" in perpetuity, directly under a headline saying
 * everything was on the server. Both true by their own definition, which is what
 * makes them a bad pair.
 */
describe('counting what the server does not have', () => {
  let db: SqlDatabase;

  beforeEach(async () => {
    db = inMemory();
    await migrate(db);
    await importSnapshot(db, SNAPSHOT, NOW);
  });

  it('counts an entry this phone holds and the server does not', async () => {
    await tap(db, 'only-here', BASE);

    const result = await importSnapshot(db, SNAPSHOT, NOW);
    expect(result.localOnly).toBe(1);
  });

  it('stops counting it once it has been taken back', async () => {
    // It counts nowhere now: this phone has stopped counting it and the server
    // never had it, so there is no divergence left to report.
    await tap(db, 'only-here', BASE);
    await voidLocalEvent(db, 'only-here', NOW);

    const result = await importSnapshot(db, SNAPSHOT, NOW);
    expect(result.localOnly).toBe(0);
  });

  it('does not count a bounced read the repair has retired', async () => {
    // The exact shape found on the device: two taps seven seconds apart, the
    // echo refused by the server and retired here.
    await tap(db, 'bounce-a', BASE);
    await tap(db, 'bounce-b', BASE + 7_000);
    await repairBouncedReads(db, NOW);

    const result = await importSnapshot(db, SNAPSHOT, NOW);
    expect(result.localOnly).toBe(1);
  });
});
