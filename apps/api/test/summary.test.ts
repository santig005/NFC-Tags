import { describe, it, expect } from 'vitest';
import { eq } from 'drizzle-orm';
import { addDays, toInstant } from '@nfc-tags/core';
import type { WindowStatus } from '@nfc-tags/core';
import type { SummaryHabit, WeeklySummaryResponse } from '@nfc-tags/schemas';
import { events, habits, windows } from '../src/db/schema.js';
import { TZ, at, createHarness, gymProfile } from './helpers.js';

type Harness = ReturnType<typeof createHarness>;

/** A complete week in the past, so nothing depends on where "today" sits. */
const WEEK = '2026-07-20'; // Monday
const PREVIOUS = '2026-07-13'; // the Monday before

let seq = 0;

/** Writes a day of history: the windows, and the events that filled them. */
function seedDay(
  harness: Harness,
  key: string,
  localDate: string,
  spec: { status: WindowStatus; logged?: number },
): void {
  const habit = harness.db.select().from(habits).where(eq(habits.key, key)).get();
  if (!habit) throw new Error(`No habit seeded for "${key}"`);

  harness.db
    .insert(windows)
    .values({
      id: `w-${(seq += 1)}`,
      userId: habit.userId,
      habitId: habit.id,
      localDate,
      idx: 0,
      opensAt: toInstant(localDate, '07:00', TZ),
      dueAt: toInstant(localDate, '20:00', TZ),
      expectedValue: 500,
      filledValue: spec.status === 'satisfied' ? 500 : 0,
      status: spec.status,
      satisfiedAt: null,
      remindersSent: 0,
    })
    .run();

  const logged = spec.logged ?? (spec.status === 'satisfied' ? 1 : 0);
  for (let index = 0; index < logged; index += 1) {
    harness.db
      .insert(events)
      .values({
        id: `e-${(seq += 1)}`,
        userId: habit.userId,
        habitId: habit.id,
        windowId: null,
        tagId: null,
        deviceId: null,
        value: 500,
        occurredAt: toInstant(localDate, '12:00', TZ),
        receivedAt: toInstant(localDate, '12:00', TZ),
        source: 'nfc',
        clientEventId: `seed-${seq}`,
        status: 'applied',
        allocations: null,
      })
      .run();
  }
}

/** Fills a run of consecutive days starting at `from`. */
function seedRun(harness: Harness, key: string, from: string, statuses: WindowStatus[]): void {
  statuses.forEach((status, offset) => seedDay(harness, key, addDays(from, offset), { status }));
}

async function summary(harness: Harness, query = ''): Promise<WeeklySummaryResponse> {
  const response = await harness.request(`/v1/summary${query}`);
  expect(response.status).toBe(200);
  return (await response.json()) as WeeklySummaryResponse;
}

function forHabit(payload: WeeklySummaryResponse, key: string): SummaryHabit {
  const entry = payload.habits.find((candidate) => candidate.habit.key === key);
  if (!entry) throw new Error(`No summary for "${key}"`);
  return entry;
}

const kept = (days: number): WindowStatus[] =>
  Array.from({ length: 7 }, (_, index): WindowStatus => (index < days ? 'satisfied' : 'missed'));

describe('GET /v1/summary', () => {
  it('defaults to the week containing today', async () => {
    // DATE is Tuesday 2026-07-28, so the current week runs from Monday the 27th.
    const payload = await summary(createHarness({ now: at('08:00') }));

    expect(payload).toMatchObject({
      from: '2026-07-27',
      to: '2026-08-02',
      previous_from: '2026-07-20',
      previous_to: '2026-07-26',
      timezone: TZ,
    });
  });

  it('reports the week asked for', async () => {
    const payload = await summary(createHarness({ now: at('08:00') }), `?week=${WEEK}`);

    expect(payload.from).toBe(WEEK);
    expect(payload.to).toBe('2026-07-26');
    expect(payload.previous_from).toBe(PREVIOUS);
  });

  it('accepts any day inside the week', async () => {
    const payload = await summary(createHarness({ now: at('08:00') }), '?week=2026-07-24');
    expect(payload.from).toBe(WEEK);
  });

  it('rejects a date that is not a date', async () => {
    const harness = createHarness({ now: at('08:00') });
    const response = await harness.request('/v1/summary?week=last-week');
    expect(response.status).toBe(400);
  });
});

describe('the comparison', () => {
  it('reads a real gain as one', async () => {
    const harness = createHarness({ now: at('08:00') });
    seedRun(harness, 'hydration', PREVIOUS, kept(2));
    seedRun(harness, 'hydration', WEEK, kept(6));

    const entry = forHabit(await summary(harness, `?week=${WEEK}`), 'hydration');

    expect(entry.trend).toBe('improved');
    expect(entry.message).toBe('6 of 7 days, up from 2.');
    expect(entry.attention).toBe('none');
  });

  it('reads a real loss as one', async () => {
    const harness = createHarness({ now: at('08:00') });
    seedRun(harness, 'hydration', PREVIOUS, kept(7));
    seedRun(harness, 'hydration', WEEK, kept(2));

    const entry = forHabit(await summary(harness, `?week=${WEEK}`), 'hydration');

    expect(entry.trend).toBe('slipped');
    expect(entry.message).toBe('2 of 7 days, down from 7.');
    expect(entry.attention).toBe('watch');
  });

  it('stays quiet about a steady week', async () => {
    const harness = createHarness({ now: at('08:00') });
    seedRun(harness, 'hydration', PREVIOUS, kept(6));
    seedRun(harness, 'hydration', WEEK, kept(6));

    const entry = forHabit(await summary(harness, `?week=${WEEK}`), 'hydration');

    expect(entry.trend).toBe('held');
    expect(entry.attention).toBe('none');
  });

  it('names a habit that stopped being logged', async () => {
    // The failure the whole summary exists to catch: windows still generated,
    // nothing recorded against them, and no single day bad enough to notice.
    const harness = createHarness({ now: at('08:00') });
    seedRun(harness, 'hydration', PREVIOUS, kept(5));
    seedRun(harness, 'hydration', WEEK, kept(0));

    const entry = forHabit(await summary(harness, `?week=${WEEK}`), 'hydration');

    expect(entry.trend).toBe('dormant');
    expect(entry.events).toBe(0);
    expect(entry.attention).toBe('urgent');
    expect(entry.message).toBe('Nothing logged this week — 5 the week before.');
  });

  it('tells silence apart from trying and failing', async () => {
    // Logged every day, never enough to finish one. Zero days kept, same as
    // dormant — but this person did not walk away, and must not be told so.
    const harness = createHarness({ now: at('08:00') });
    seedRun(harness, 'hydration', PREVIOUS, kept(5));
    for (let offset = 0; offset < 7; offset += 1) {
      seedDay(harness, 'hydration', addDays(WEEK, offset), { status: 'missed', logged: 1 });
    }

    const entry = forHabit(await summary(harness, `?week=${WEEK}`), 'hydration');

    expect(entry.events).toBe(7);
    expect(entry.trend).toBe('slipped');
    expect(entry.attention).toBe('watch');
  });

  it('has nothing to compare a first week against', async () => {
    const harness = createHarness({ now: at('08:00') });
    seedRun(harness, 'hydration', WEEK, kept(3));

    const entry = forHabit(await summary(harness, `?week=${WEEK}`), 'hydration');

    expect(entry.trend).toBe('new');
    expect(entry.delta).toBeNull();
    expect(entry.previous_rate).toBeNull();
    // A first week is never scolded for being weak.
    expect(entry.attention).toBe('none');
  });
});

describe('what needs attention', () => {
  it('ranks silence above a slip, and lists nothing when all is well', async () => {
    const harness = createHarness({ now: at('08:00') });

    // Hydration slips; wind-down goes quiet entirely.
    seedRun(harness, 'hydration', PREVIOUS, kept(7));
    seedRun(harness, 'hydration', WEEK, kept(3));
    seedRun(harness, 'wind-down', PREVIOUS, kept(6));
    seedRun(harness, 'wind-down', WEEK, kept(0));

    const payload = await summary(harness, `?week=${WEEK}`);

    expect(payload.needs_attention).toEqual(['wind-down', 'hydration']);
  });

  it('says nothing when both habits are healthy', async () => {
    const harness = createHarness({ now: at('08:00') });
    for (const key of ['hydration', 'wind-down']) {
      seedRun(harness, key, PREVIOUS, kept(6));
      seedRun(harness, key, WEEK, kept(7));
    }

    expect((await summary(harness, `?week=${WEEK}`)).needs_attention).toEqual([]);
  });

  it('flags a habit that is weak week after week without changing', async () => {
    const harness = createHarness({ now: at('08:00') });
    seedRun(harness, 'hydration', PREVIOUS, kept(2));
    seedRun(harness, 'hydration', WEEK, kept(2));

    const entry = forHabit(await summary(harness, `?week=${WEEK}`), 'hydration');

    expect(entry.trend).toBe('held');
    // Two of seven twice running is a goal set wrong, not a bad week.
    expect(entry.attention).toBe('watch');
  });
});

describe('quota habits', () => {
  function seedGymWeek(
    harness: Harness,
    periodStart: string,
    done: number,
    status?: WindowStatus,
  ): void {
    const habit = harness.db.select().from(habits).where(eq(habits.key, 'gym')).get();
    if (!habit) throw new Error('no gym habit');

    harness.db
      .insert(windows)
      .values({
        id: `gw-${(seq += 1)}`,
        userId: habit.userId,
        habitId: habit.id,
        localDate: periodStart,
        idx: 0,
        opensAt: toInstant(periodStart, '00:00', TZ),
        dueAt: toInstant(addDays(periodStart, 7), '00:00', TZ),
        expectedValue: 3,
        filledValue: done,
        status: status ?? (done >= 3 ? 'satisfied' : 'missed'),
        satisfiedAt: null,
        remindersSent: 0,
      })
      .run();

    for (let index = 0; index < done; index += 1) {
      harness.db
        .insert(events)
        .values({
          id: `ge-${(seq += 1)}`,
          userId: habit.userId,
          habitId: habit.id,
          windowId: null,
          tagId: null,
          deviceId: null,
          value: 1,
          occurredAt: toInstant(addDays(periodStart, index), '18:00', TZ),
          receivedAt: toInstant(addDays(periodStart, index), '18:00', TZ),
          source: 'nfc',
          clientEventId: `gym-seed-${seq}`,
          status: 'applied',
          allocations: null,
        })
        .run();
    }
  }

  it('counts sessions, not the one window the week holds', async () => {
    const harness = createHarness({ now: at('08:00'), profile: gymProfile });
    seedGymWeek(harness, PREVIOUS, 3);
    seedGymWeek(harness, WEEK, 2);

    const entry = forHabit(await summary(harness, `?week=${WEEK}`), 'gym');

    // "0 of 1 period" would be true and useless; two of three is what happened.
    expect(entry.opportunities).toBe(3);
    expect(entry.achieved).toBe(2);
    expect(entry.message).toBe('2 of 3 sessions, down from 3.');
  });

  it('counts a period deliberately taken off as kept', async () => {
    // `skipped` is the escape hatch, and the streak rules already honour it.
    // Counting sessions alone would report a week off as zero of three — and a
    // habit whose escape hatch gets it reported as abandoned is one nobody will
    // dare use the escape hatch on.
    const harness = createHarness({ now: at('08:00'), profile: gymProfile });
    seedGymWeek(harness, PREVIOUS, 3);
    seedGymWeek(harness, WEEK, 0, 'skipped');

    const entry = forHabit(await summary(harness, `?week=${WEEK}`), 'gym');

    expect(entry.achieved).toBe(3);
    expect(entry.rate).toBe(1);
    expect(entry.attention).toBe('none');
    expect(entry.trend).not.toBe('dormant');
  });

  it('reports a quota week that was never touched', async () => {
    const harness = createHarness({ now: at('08:00'), profile: gymProfile });
    seedGymWeek(harness, PREVIOUS, 3);
    seedGymWeek(harness, WEEK, 0);

    const entry = forHabit(await summary(harness, `?week=${WEEK}`), 'gym');

    expect(entry.trend).toBe('dormant');
    expect(entry.attention).toBe('urgent');
  });
});

describe('untouched history', () => {
  it('reports a week nothing was scheduled in without inventing failure', async () => {
    const harness = createHarness({ now: at('08:00') });
    const payload = await summary(harness, `?week=${WEEK}`);

    for (const entry of payload.habits) {
      expect(entry.opportunities).toBe(0);
      expect(entry.message).toBe('Did not apply this week.');
      expect(entry.attention).toBe('none');
    }
    expect(payload.needs_attention).toEqual([]);
  });

  it('materialises nothing', async () => {
    const harness = createHarness({ now: at('08:00') });
    await summary(harness, `?week=${WEEK}`);

    expect(harness.db.select().from(windows).all()).toHaveLength(0);
  });

  it('carries the streak alongside the week', async () => {
    const harness = createHarness({ now: at('08:00') });
    seedRun(harness, 'hydration', '2026-07-26', ['satisfied', 'satisfied', 'satisfied']);

    // Seeded through to DATE itself, so the streak is still running.
    const entry = forHabit(await summary(harness), 'hydration');
    expect(entry.current_streak).toBe(3);
    expect(entry.done).toBeGreaterThan(0);
  });
});
