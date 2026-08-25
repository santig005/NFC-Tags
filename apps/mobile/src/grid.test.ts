/**
 * What a grid may say about a date, and what it must refuse to say.
 *
 * Almost every test here is about the refusals. The states that mean something
 * happened are the easy half; the ones that mean *the app does not know* are the
 * reason this module exists, because the table it reads cannot be trusted to
 * distinguish them on its own — browsing a month writes `missed` rows for days
 * the phone was never awake for.
 *
 * So the fixture is materialised the way the app materialises it — by asking
 * `computeHistory` for the range, which is what paging to a month already does —
 * and then the grid is read from the same contaminated table the real screen
 * would read.
 */

import type { ExportResponse } from '@nfc-tags/schemas';
import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { computeHistory } from './engine';
import type { CellState, Grid, GridHabit } from './grid';
import { completionOf, readGrid } from './grid';
import { migrate, WINDOWS_TABLE } from './migrations';
import { importSnapshot } from './snapshot';
import type { SqlDatabase, SqlValue } from './sql';

/** 2026-07-13 10:00 in Bogota, so the whole week below is settled and past. */
const NOW = Date.parse('2026-07-13T15:00:00Z');
const FROM = '2026-07-06';
const TO = '2026-07-12';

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
 * A week with one of everything the states need.
 *
 *  - Mon 06: hydration met in full, so a satisfied cell has something to be.
 *  - Tue 07: one glass of three, which is the cell a paper cross cannot draw.
 *  - Wed 08: no water, but a gym session — the app was plainly awake, so the
 *    water is a real miss.
 *  - Thu 09: nothing at all, from any habit. The phone was off, and every cell
 *    of that day has to say so rather than accuse.
 */
function week(): ExportResponse {
  return {
    exported_at: '2026-07-13T15:00:00.000Z',
    profile: {
      timezone: 'America/Bogota',
      day_start: '04:00',
      quiet_from: null,
      quiet_to: null,
    },
    habits: [
      habit('hydration', 'Agua', {
        type: 'count',
        unit: 'ml',
        target_value: 2000,
        step_value: 800,
        schedule: { kind: 'distributed', start: '07:00', end: '20:00', carry_over: true },
      }),
      habit('gym', 'Gimnasio', {
        type: 'quota',
        unit: 'session',
        target_value: null,
        step_value: 1,
        schedule: { kind: 'quota', period: 'week', target_count: 3, preferred_time: '18:00' },
      }),
      habit('coffee', 'Sin café', {
        type: 'limit',
        unit: 'cup',
        target_value: null,
        step_value: 1,
        schedule: { kind: 'limit', window: 'day', max_value: 0 },
      }),
    ],
    events: [
      water('0001', '2026-07-06T15:00:00Z', 800),
      water('0002', '2026-07-06T18:00:00Z', 800),
      water('0003', '2026-07-06T22:00:00Z', 400),
      water('0004', '2026-07-07T15:00:00Z', 800),
      {
        client_event_id: 'test-grid-0005',
        habit_key: 'gym',
        source: 'api',
        occurred_at: '2026-07-08T23:00:00Z',
        value: 1,
        voided_at: null,
        tag_id: null,
        corrected_for: null,
        entered_at: null,
      },
    ],
  } as ExportResponse;
}

function habit(key: string, name: string, plan: Record<string, unknown>) {
  return {
    id: `id-${key}`,
    archived_at: null,
    // Well before the range, so nothing here is `off` for not existing yet.
    created_at: '2026-06-01T09:00:00.000Z',
    definition: {
      key,
      name,
      ...plan,
      dedupe_seconds: 60,
      backfill_hours: 36,
      active: true,
    },
  };
}

function water(id: string, at: string, value: number) {
  return {
    client_event_id: `test-grid-${id}`,
    habit_key: 'hydration',
    source: 'api',
    occurred_at: at,
    value,
    voided_at: null,
    tag_id: null,
    corrected_for: null,
    entered_at: null,
  };
}

function cellOf(grid: Grid | null, key: string, date: string) {
  return grid?.habits.find((row) => row.key === key)?.cells.find((c) => c.localDate === date);
}

function stateOf(grid: Grid | null, key: string, date: string): CellState | undefined {
  return cellOf(grid, key, date)?.state;
}

describe('reading a grid', () => {
  let db: SqlDatabase;

  beforeEach(async () => {
    db = inMemory();
    await migrate(db);
    await importSnapshot(db, week(), NOW);
    // What paging to a month already does, and what leaves `missed` rows behind
    // for days nothing was recorded on.
    await computeHistory(db, FROM, TO, NOW);
  });

  it('says a day was met when it was met', async () => {
    const grid = await readGrid(db, FROM, TO, NOW);
    expect(stateOf(grid, 'hydration', '2026-07-06')).toBe('satisfied');
  });

  it('keeps the amounts, which is what a cross cannot hold', async () => {
    const grid = await readGrid(db, FROM, TO, NOW);
    const cell = cellOf(grid, 'hydration', '2026-07-07');

    expect(cell?.state).toBe('partial');
    expect(cell?.filled).toBe(800);
    expect(cell?.expected).toBe(2000);
  });

  it('calls a day missed when the app was there to see it', async () => {
    // Wednesday: no water, but the gym was logged, so the phone was awake and
    // the water really was not drunk.
    const grid = await readGrid(db, FROM, TO, NOW);
    expect(stateOf(grid, 'hydration', '2026-07-08')).toBe('missed');
  });

  it('refuses to call a day missed when it has no record of the day at all', async () => {
    // Thursday, and this is the whole point of the module. The stored row says
    // `missed` — `closeIfExpired` wrote it when the range was materialised — and
    // a grid that believed it would accuse somebody of failing on a day their
    // phone was off.
    const rows = await db.all<{ status: string }>(
      `SELECT status FROM ${WINDOWS_TABLE} WHERE habit_key = 'hydration' AND local_date = ?`,
      ['2026-07-09'],
    );
    expect(rows.every((row) => row.status === 'missed')).toBe(true);

    const grid = await readGrid(db, FROM, TO, NOW);
    expect(stateOf(grid, 'hydration', '2026-07-09')).toBe('unknown');
  });

  it('does not hand a ceiling a pass it did not earn', async () => {
    // A limit is met by absence, so an unseen day closes as satisfied whether it
    // was honoured or the phone was off. Wednesday was seen and is a real pass;
    // Thursday was not seen and is not.
    const grid = await readGrid(db, FROM, TO, NOW);

    expect(stateOf(grid, 'coffee', '2026-07-08')).toBe('satisfied');
    expect(stateOf(grid, 'coffee', '2026-07-09')).toBe('unknown');
  });

  it('gives a weekly quota one cell for the week, not seven', async () => {
    const grid = await readGrid(db, FROM, TO, NOW);
    const gym = grid?.habits.find((row) => row.key === 'gym');

    expect(gym?.cadence).toBe('week');
    expect(gym?.cells).toHaveLength(1);
    expect(gym?.cells[0]?.localDate).toBe('2026-07-06');
  });

  it('reads a quota against its period, not against a day', async () => {
    const grid = await readGrid(db, FROM, TO, NOW);
    const cell = grid?.habits.find((row) => row.key === 'gym')?.cells[0];

    expect(cell?.state).toBe('partial');
    expect(cell?.filled).toBe(1);
    expect(cell?.expected).toBe(3);
  });

  it('never leaves a daily row sparse, so a column always has a cell', async () => {
    const grid = await readGrid(db, FROM, TO, NOW);
    const water = grid?.habits.find((row) => row.key === 'hydration');

    expect(water?.cells).toHaveLength(7);
    expect(water?.cells.map((cell) => cell.localDate)).toEqual([
      '2026-07-06',
      '2026-07-07',
      '2026-07-08',
      '2026-07-09',
      '2026-07-10',
      '2026-07-11',
      '2026-07-12',
    ]);
  });

  it('writes nothing', async () => {
    // The refusal the module is built on. Reading a range must not be how days
    // come to exist, or opening a screen would author the history it reports.
    const before = await db.all<{ n: number }>(`SELECT COUNT(*) AS n FROM ${WINDOWS_TABLE}`);
    await readGrid(db, '2026-06-01', '2026-06-30', NOW);
    const after = await db.all<{ n: number }>(`SELECT COUNT(*) AS n FROM ${WINDOWS_TABLE}`);

    expect(after[0]?.n).toBe(before[0]?.n);
  });

  it('has no opinion about days nothing was recorded on, cache or no cache', async () => {
    // June was never materialised, so these cells are projected rather than
    // read — and the projection says the days were missed, because that is what
    // an expired empty window is. The log says nothing at all happened in June,
    // so the grid still refuses to call it a failure.
    const grid = await readGrid(db, '2026-06-10', '2026-06-12', NOW);
    const water = grid?.habits.find((row) => row.key === 'hydration');

    expect(water?.cells.map((cell) => cell.state)).toEqual(['unknown', 'unknown', 'unknown']);
  });

  it('says off for a date before the habit existed', async () => {
    const grid = await readGrid(db, '2026-05-30', '2026-05-31', NOW);
    const water = grid?.habits.find((row) => row.key === 'hydration');

    expect(water?.cells.map((cell) => cell.state)).toEqual(['off', 'off']);
  });

  it('answers null before a first sync, rather than an empty history', async () => {
    const fresh = inMemory();
    await migrate(fresh);

    expect(await readGrid(fresh, FROM, TO, NOW)).toBeNull();
  });
});

describe('a range nothing has ever cached', () => {
  // The restore. The backup carries habits, versions and the log but not the
  // window cache, so a restored phone has an empty windows table and a complete
  // history. Read-only, every one of these cells would have been `unknown`.
  let db: SqlDatabase;

  beforeEach(async () => {
    db = inMemory();
    await migrate(db);
    await importSnapshot(db, week(), NOW);
  });

  it('starts with nothing cached, which is what makes the rest of this a test', async () => {
    const rows = await db.all<{ n: number }>(`SELECT COUNT(*) AS n FROM ${WINDOWS_TABLE}`);
    expect(rows[0]?.n).toBe(0);
  });

  it('reconstructs a met day from the log alone', async () => {
    const grid = await readGrid(db, FROM, TO, NOW);
    expect(stateOf(grid, 'hydration', '2026-07-06')).toBe('satisfied');
  });

  it('reconstructs the amounts, not just the verdict', async () => {
    const grid = await readGrid(db, FROM, TO, NOW);
    const cell = cellOf(grid, 'hydration', '2026-07-07');

    expect(cell?.state).toBe('partial');
    expect(cell?.filled).toBe(800);
    expect(cell?.expected).toBe(2000);
  });

  it('reconstructs a quota against its period', async () => {
    const grid = await readGrid(db, FROM, TO, NOW);
    const cell = grid?.habits.find((row) => row.key === 'gym')?.cells[0];

    expect(cell?.state).toBe('partial');
    expect(cell?.filled).toBe(1);
    expect(cell?.expected).toBe(3);
  });

  it('still writes nothing, having reconstructed a whole week', async () => {
    // The refusal has to survive the projection, or the cure is the disease:
    // scrolling through a restored history would write it down a day at a time.
    await readGrid(db, FROM, TO, NOW);

    const rows = await db.all<{ n: number }>(`SELECT COUNT(*) AS n FROM ${WINDOWS_TABLE}`);
    expect(rows[0]?.n).toBe(0);
  });

  it('agrees with what materialising the same week would have decided', async () => {
    // The point of projecting through the engine rather than reimplementing it.
    // If these two ever disagree there are two opinions about what a day was,
    // which is the failure the whole engine move exists to end.
    const projected = await readGrid(db, FROM, TO, NOW);
    await computeHistory(db, FROM, TO, NOW);
    const materialised = await readGrid(db, FROM, TO, NOW);

    expect(projected).toEqual(materialised);
  });
});

describe('how much of what was asked for was done', () => {
  const row = (...states: CellState[]) =>
    ({
      key: 'x',
      name: 'X',
      icon: null,
      unit: null,
      cadence: 'day',
      cells: states.map((state, index) => ({
        localDate: `2026-07-${String(index + 1).padStart(2, '0')}`,
        state,
        filled: 0,
        expected: null,
      })),
    }) as GridHabit;

  it('is complete days over the days there is a verdict for', () => {
    expect(completionOf(row('satisfied', 'satisfied', 'missed', 'missed'))).toEqual({
      done: 2,
      judged: 4,
      percent: 50,
    });
  });

  it('does not count a day the phone was off against you', () => {
    // The exclusion the whole figure rests on. With `unknown` in the
    // denominator this would be 50%, and the number would be reporting how often
    // the app ran rather than how often the habit was kept.
    expect(completionOf(row('satisfied', 'unknown', 'unknown', 'unknown')).percent).toBe(100);
  });

  it('does not count a day the habit was never asked for', () => {
    expect(completionOf(row('satisfied', 'off', 'off')).percent).toBe(100);
  });

  it('does not count today, which is not over', () => {
    // Otherwise every habit's figure dips at midnight and climbs back by
    // evening, for reasons that are nothing to do with the person.
    expect(completionOf(row('satisfied', 'pending'))).toEqual({
      done: 1,
      judged: 1,
      percent: 100,
    });
  });

  it('counts a part-filled day against, because the question is complete days', () => {
    expect(completionOf(row('satisfied', 'partial')).percent).toBe(50);
  });

  it('has no figure at all rather than a zero it cannot support', () => {
    // Nothing judged. Zero percent would read as total failure; there is simply
    // nothing to divide.
    expect(completionOf(row('unknown', 'off'))).toEqual({ done: 0, judged: 0, percent: null });
  });
});

describe('a window that was cached while it was still open', () => {
  // Found on hardware: a month of a ceiling habit drawn as a wall of misses.
  // A day materialised before its window closed is stored `pending`, and unless
  // something asks about that day again nothing ever re-closes it. The engine
  // re-closes on every rebuild; a reader that trusts the stored status does not.
  it('settles a stale pending window the way the engine would', async () => {
    const db = inMemory();
    await migrate(db);
    await importSnapshot(db, week(), NOW);

    // Monday lunchtime: every window of the day is still open.
    const midday = Date.parse('2026-07-06T17:00:00Z');
    await computeHistory(db, '2026-07-06', '2026-07-06', midday);

    const stale = await db.all<{ status: string }>(
      `SELECT status FROM ${WINDOWS_TABLE} WHERE habit_key = 'coffee' AND local_date = ?`,
      ['2026-07-06'],
    );
    expect(stale[0]?.status).toBe('pending');

    // Read a week later. A ceiling nobody exceeded is a ceiling that was kept.
    const grid = await readGrid(db, FROM, TO, NOW);
    expect(stateOf(grid, 'coffee', '2026-07-06')).toBe('satisfied');
  });
});

describe('a period that began before the range', () => {
  it('finds the week a month starts in the middle of', async () => {
    // August 2026 opens on a Saturday, so its first week is filed under 27 July.
    // Without the lookbehind the grid would report a met week as unknown.
    const db = inMemory();
    await migrate(db);
    await importSnapshot(db, week(), NOW);

    const august = Date.parse('2026-08-10T15:00:00Z');
    await computeHistory(db, '2026-08-01', '2026-08-02', august);

    const grid = await readGrid(db, '2026-08-01', '2026-08-31', august);
    const gym = grid?.habits.find((row) => row.key === 'gym');

    expect(gym?.cells[0]?.localDate).toBe('2026-07-27');
    // Not 'unknown', which is what a row that was never fetched would look like:
    // this is the assertion the lookbehind is actually load-bearing for.
    expect(gym?.cells[0]?.state).toBe('missed');
  });
});
