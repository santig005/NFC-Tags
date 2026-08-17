/**
 * The import's SQL, run against a real SQLite for the same reason the queue's
 * tests are: the upserts *are* the behaviour, and a fake backed by a Map would
 * pass while `ON CONFLICT` did the wrong thing.
 */

import type { ExportResponse } from '@nfc-tags/schemas';
import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { migrate } from './migrations';
import { importSnapshot, readEvents, readHabits, readImportedAt, readProfile } from './snapshot';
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

const HYDRATION = {
  id: 'habit-1',
  archived_at: null,
  created_at: '2026-07-30T01:31:48.341Z',
  definition: {
    key: 'hydration',
    name: 'Agua',
    icon: '💧',
    type: 'count',
    unit: 'ml',
    target_value: 2500,
    step_value: 500,
    schedule: { kind: 'distributed', start: '07:00', end: '20:00', carry_over: true },
    dedupe_seconds: 90,
    backfill_hours: 36,
    active: true,
  },
} as ExportResponse['habits'][number];

function snapshot(over: Partial<ExportResponse> = {}): ExportResponse {
  return {
    exported_at: '2026-08-03T23:50:16.955Z',
    profile: {
      timezone: 'America/Bogota',
      day_start: '04:00',
      quiet_from: '22:30',
      quiet_to: '06:30',
    },
    habits: [HYDRATION],
    events: [
      {
        client_event_id: 'e-1',
        habit_key: 'hydration',
        source: 'nfc',
        occurred_at: '2026-08-03T15:00:00.000Z',
        value: 500,
        voided_at: null,
        tag_id: null,
        corrected_for: null,
        entered_at: null,
      },
    ],
    ...over,
  } as ExportResponse;
}

describe('importSnapshot', () => {
  let db: SqlDatabase;

  beforeEach(async () => {
    db = inMemory();
    await migrate(db);
  });

  it('lands the profile, the habits and the log', async () => {
    const result = await importSnapshot(db, snapshot(), 5_000);

    // `backfilled: 1` because this snapshot carries no versions — an export from
    // a server that predates them. The phone mints one from the definition so
    // every habit has a plan, and counts it so the number is visible rather than
    // silent.
    expect(result).toEqual({ habits: 1, events: 1, localOnly: 0, backfilled: 1 });
    expect(await readProfile(db)).toEqual({
      timezone: 'America/Bogota',
      dayStart: '04:00',
      quietFrom: '22:30',
      quietTo: '06:30',
    });
    expect(await readImportedAt(db)).toBe(5_000);
  });

  it('keeps the habit definition whole, so core can be handed it untouched', async () => {
    await importSnapshot(db, snapshot(), 0);

    const [habit] = await readHabits(db);
    expect(habit?.definition.schedule).toEqual({
      kind: 'distributed',
      start: '07:00',
      end: '20:00',
      carry_over: true,
    });
    expect(habit?.definition.dedupe_seconds).toBe(90);
  });

  it('converges when the same snapshot is applied twice', async () => {
    await importSnapshot(db, snapshot(), 0);
    await importSnapshot(db, snapshot(), 1_000);

    expect(await readHabits(db)).toHaveLength(1);
    expect(await readEvents(db, 'hydration', 0, Number.MAX_SAFE_INTEGER)).toHaveLength(1);
  });

  it('picks up an undo that happened after the first import', async () => {
    await importSnapshot(db, snapshot(), 0);

    const undone = snapshot({
      events: [{ ...snapshot().events[0]!, voided_at: '2026-08-03T16:00:00.000Z' }],
    });
    await importSnapshot(db, undone, 1_000);

    const [event] = await readEvents(db, 'hydration', 0, Number.MAX_SAFE_INTEGER);
    expect(event?.voidedAt).toBe(Date.parse('2026-08-03T16:00:00.000Z'));
  });

  it('never rewrites when a tap happened or what it was worth', async () => {
    await importSnapshot(db, snapshot(), 0);

    // A server that re-times or re-values an entry is a server with a bug; the
    // tap is a fact fixed at the moment it happened.
    const tampered = snapshot({
      events: [
        {
          ...snapshot().events[0]!,
          occurred_at: '2026-08-03T20:00:00.000Z',
          value: 9_999,
        },
      ],
    });
    await importSnapshot(db, tampered, 1_000);

    const [event] = await readEvents(db, 'hydration', 0, Number.MAX_SAFE_INTEGER);
    expect(event?.occurredAt).toBe(Date.parse('2026-08-03T15:00:00.000Z'));
    expect(event?.value).toBe(500);
  });

  it('leaves a tap the server has not seen alone, and counts it', async () => {
    // The exact shape of an offline tap: captured here, still in the queue, and
    // therefore absent from anything the server can export.
    await db.run(
      `INSERT INTO events (client_event_id, habit_key, source, occurred_at, value, voided_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
      ['local-only', 'hydration', 'nfc', Date.parse('2026-08-03T18:00:00.000Z'), 500],
    );

    const result = await importSnapshot(db, snapshot(), 0);

    expect(result.localOnly).toBe(1);
    const ids = (await readEvents(db, 'hydration', 0, Number.MAX_SAFE_INTEGER)).map(
      (event) => event.clientEventId,
    );
    expect(ids.sort()).toEqual(['e-1', 'local-only']);
  });

  it('clears a quiet-hours setting the profile no longer has', async () => {
    await importSnapshot(db, snapshot(), 0);
    await importSnapshot(
      db,
      snapshot({
        profile: {
          timezone: 'America/Bogota',
          day_start: '04:00',
          quiet_from: null,
          quiet_to: null,
        },
      }),
      1_000,
    );

    expect(await readProfile(db)).toMatchObject({ quietFrom: null, quietTo: null });
  });

  it('reports no profile before anything has been imported', async () => {
    expect(await readProfile(db)).toBeNull();
    expect(await readImportedAt(db)).toBeNull();
  });
});

describe('readEvents', () => {
  let db: SqlDatabase;

  beforeEach(async () => {
    db = inMemory();
    await migrate(db);
    await importSnapshot(
      db,
      snapshot({
        events: [
          {
            client_event_id: 'early',
            habit_key: 'hydration',
            source: 'nfc',
            occurred_at: '2026-08-03T10:00:00.000Z',
            value: 500,
            voided_at: null,
            tag_id: null,
            corrected_for: null,
            entered_at: null,
          },
          {
            client_event_id: 'late',
            habit_key: 'hydration',
            source: 'nfc',
            occurred_at: '2026-08-03T20:00:00.000Z',
            value: 500,
            voided_at: null,
            tag_id: null,
            corrected_for: null,
            entered_at: null,
          },
          {
            client_event_id: 'other-habit',
            habit_key: 'gym',
            source: 'nfc',
            occurred_at: '2026-08-03T12:00:00.000Z',
            value: 1,
            voided_at: null,
            tag_id: null,
            corrected_for: null,
            entered_at: null,
          },
        ],
      }),
      0,
    );
  });

  it('returns one habit inside the range, oldest first', async () => {
    const events = await readEvents(
      db,
      'hydration',
      Date.parse('2026-08-03T09:00:00.000Z'),
      Date.parse('2026-08-03T21:00:00.000Z'),
    );

    expect(events.map((event) => event.clientEventId)).toEqual(['early', 'late']);
  });

  it('excludes the upper bound, so a day boundary belongs to one day only', async () => {
    const events = await readEvents(
      db,
      'hydration',
      Date.parse('2026-08-03T10:00:00.000Z'),
      Date.parse('2026-08-03T20:00:00.000Z'),
    );

    expect(events.map((event) => event.clientEventId)).toEqual(['early']);
  });
});
