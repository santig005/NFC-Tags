import { describe, it, expect } from 'vitest';
import { eq } from 'drizzle-orm';
import { toInstant } from '@nfc-tags/core';
import type { WindowStatus } from '@nfc-tags/core';
import type { CalendarDay, CalendarHabit, CalendarResponse } from '@nfc-tags/schemas';
import { habits, windows } from '../src/db/schema.js';
import { DATE, TZ, at, createHarness } from './helpers.js';

type Harness = ReturnType<typeof createHarness>;

function calendarHarness(now: number = at('08:00')): Harness {
  return createHarness({ now });
}

interface WindowSpec {
  status: WindowStatus;
  filled?: number;
  due?: string;
}

let seq = 0;

/**
 * Writes history directly. The endpoint is read-only, so the only way to give
 * it a past to report is to put one there.
 */
function seedDay(harness: Harness, key: string, localDate: string, specs: WindowSpec[]): void {
  const habit = harness.db.select().from(habits).where(eq(habits.key, key)).get();
  if (!habit) throw new Error(`No habit seeded for "${key}"`);

  harness.db
    .insert(windows)
    .values(
      specs.map((spec, index) => ({
        id: `window-${(seq += 1)}`,
        userId: habit.userId,
        habitId: habit.id,
        localDate,
        idx: index,
        opensAt: toInstant(localDate, '07:00', TZ),
        dueAt: toInstant(localDate, spec.due ?? '20:00', TZ),
        expectedValue: 500,
        filledValue: spec.filled ?? (spec.status === 'satisfied' ? 500 : 0),
        status: spec.status,
        satisfiedAt: null,
        remindersSent: 0,
      })),
    )
    .run();
}

async function calendar(harness: Harness, query = ''): Promise<CalendarResponse> {
  const response = await harness.request(`/v1/calendar${query}`);
  expect(response.status).toBe(200);
  return (await response.json()) as CalendarResponse;
}

function forHabit(payload: CalendarResponse, key: string): CalendarHabit {
  const entry = payload.habits.find((candidate) => candidate.habit.key === key);
  if (!entry) throw new Error(`No calendar entry for "${key}"`);
  return entry;
}

function dayOf(entry: CalendarHabit, localDate: string): CalendarDay {
  const day = entry.days.find((candidate) => candidate.local_date === localDate);
  if (!day) throw new Error(`No day ${localDate} in range`);
  return day;
}

describe('GET /v1/calendar', () => {
  it('defaults to the ninety local days ending today', async () => {
    const payload = await calendar(calendarHarness());

    expect(payload.to).toBe(DATE);
    expect(payload.from).toBe('2026-04-30');
    expect(payload.timezone).toBe(TZ);
    expect(forHabit(payload, 'hydration').days).toHaveLength(90);
  });

  it('lists every active habit when none is named', async () => {
    const payload = await calendar(calendarHarness());
    expect(payload.habits.map((entry) => entry.habit.key)).toEqual(['hydration', 'wind-down']);
  });

  it('reports an untouched history as none rather than as failure', async () => {
    const entry = forHabit(await calendar(calendarHarness()), 'hydration');

    expect(new Set(entry.days.map((day) => day.status))).toEqual(new Set(['none']));
    expect(entry.completion_rate).toBe(0);
    expect(entry.current_streak).toBe(0);
  });

  it('materialises nothing', async () => {
    // Reading history must never create it, or scrolling back would invent
    // obligations that never existed.
    const harness = calendarHarness();
    await calendar(harness);

    expect(harness.db.select().from(windows).all()).toHaveLength(0);
  });
});

describe('day status', () => {
  it('calls a day complete when every window was satisfied', async () => {
    const harness = calendarHarness();
    seedDay(harness, 'hydration', '2026-07-26', [{ status: 'satisfied' }, { status: 'satisfied' }]);

    const entry = forHabit(await calendar(harness, '?from=2026-07-26&to=2026-07-26'), 'hydration');

    expect(dayOf(entry, '2026-07-26')).toMatchObject({
      status: 'complete',
      done: 1000,
      target: 2500,
      windows_total: 2,
      windows_satisfied: 2,
    });
    expect(entry.completion_rate).toBe(1);
  });

  it('counts a skipped window as done', async () => {
    const harness = calendarHarness();
    seedDay(harness, 'hydration', '2026-07-26', [{ status: 'satisfied' }, { status: 'skipped' }]);

    const entry = forHabit(await calendar(harness, '?from=2026-07-26&to=2026-07-26'), 'hydration');
    expect(dayOf(entry, '2026-07-26').status).toBe('complete');
  });

  it('calls a day partial when only some of it landed', async () => {
    const harness = calendarHarness();
    seedDay(harness, 'hydration', '2026-07-26', [
      { status: 'satisfied' },
      { status: 'missed', filled: 200 },
    ]);

    const entry = forHabit(await calendar(harness, '?from=2026-07-26&to=2026-07-26'), 'hydration');

    expect(dayOf(entry, '2026-07-26')).toMatchObject({
      status: 'partial',
      done: 700,
      windows_satisfied: 1,
    });
    expect(entry.completion_rate).toBe(0);
  });

  it('calls a fully past day with nothing satisfied missed', async () => {
    const harness = calendarHarness();
    // Left pending: the closing job may not have run, and the calendar must
    // still tell the truth about a day that is over.
    seedDay(harness, 'hydration', '2026-07-26', [{ status: 'pending' }, { status: 'missed' }]);

    const entry = forHabit(await calendar(harness, '?from=2026-07-26&to=2026-07-26'), 'hydration');
    expect(dayOf(entry, '2026-07-26').status).toBe('missed');
  });

  it('never calls a day still in progress missed', async () => {
    // 08:00 with nothing logged yet is not a failure — the day is still winnable.
    const harness = calendarHarness(at('08:00'));
    seedDay(harness, 'hydration', DATE, [{ status: 'pending' }, { status: 'pending' }]);

    const entry = forHabit(await calendar(harness, `?from=${DATE}&to=${DATE}`), 'hydration');
    expect(dayOf(entry, DATE).status).toBe('partial');
  });
});

describe('completion rate and streaks', () => {
  it('leaves days the habit never applied to out of the rate', async () => {
    const harness = calendarHarness();
    seedDay(harness, 'hydration', '2026-07-20', [{ status: 'satisfied' }]);

    const entry = forHabit(await calendar(harness, '?from=2026-07-01&to=2026-07-20'), 'hydration');

    expect(entry.days.filter((day) => day.status === 'none')).toHaveLength(19);
    // One applicable day, complete. The nineteen empty ones neither help nor hurt.
    expect(entry.completion_rate).toBe(1);
  });

  it('excludes a weekday the habit does not run on', async () => {
    const harness = calendarHarness();
    harness.db
      .update(habits)
      .set({ daysOfWeek: [1, 2, 3, 4, 5] })
      .where(eq(habits.key, 'hydration'))
      .run();

    // 2026-07-25 is a Saturday. Its window survives an earlier schedule; the
    // habit no longer runs then, so it is neither a success nor a failure.
    seedDay(harness, 'hydration', '2026-07-24', [{ status: 'satisfied' }]);
    seedDay(harness, 'hydration', '2026-07-25', [{ status: 'missed' }]);

    const entry = forHabit(await calendar(harness, '?from=2026-07-24&to=2026-07-25'), 'hydration');

    expect(dayOf(entry, '2026-07-25').status).toBe('none');
    expect(entry.completion_rate).toBe(1);
  });

  it('reports the running streak and the best one before it', async () => {
    const harness = calendarHarness();
    for (const date of ['2026-07-20', '2026-07-21']) {
      seedDay(harness, 'hydration', date, [{ status: 'satisfied' }]);
    }
    seedDay(harness, 'hydration', '2026-07-22', [{ status: 'missed' }]);
    for (const date of ['2026-07-26', '2026-07-27', DATE]) {
      seedDay(harness, 'hydration', date, [{ status: 'satisfied' }]);
    }

    const entry = forHabit(await calendar(harness), 'hydration');

    expect(entry.current_streak).toBe(3);
    expect(entry.best_streak).toBe(2);
  });
});

describe('habit filter', () => {
  it('returns only the habit asked for', async () => {
    const harness = calendarHarness();
    seedDay(harness, 'wind-down', '2026-07-26', [{ status: 'satisfied' }]);

    const payload = await calendar(harness, '?habit=wind-down&from=2026-07-26&to=2026-07-26');

    expect(payload.habits).toHaveLength(1);
    expect(dayOf(forHabit(payload, 'wind-down'), '2026-07-26').status).toBe('complete');
  });

  it('reports an unknown habit as not found', async () => {
    const harness = calendarHarness();
    const response = await harness.request('/v1/calendar?habit=not-a-habit');
    expect(response.status).toBe(404);
  });
});

describe('range validation', () => {
  it('rejects a range that runs backwards', async () => {
    const harness = calendarHarness();
    const response = await harness.request('/v1/calendar?from=2026-07-28&to=2026-07-01');
    expect(response.status).toBe(400);
  });

  it('accepts a full year but not more', async () => {
    const harness = calendarHarness();

    const year = await harness.request(`/v1/calendar?from=2025-07-28&to=${DATE}`);
    expect(year.status).toBe(200);

    const tooLong = await harness.request(`/v1/calendar?from=2025-07-27&to=${DATE}`);
    expect(tooLong.status).toBe(400);
  });

  it('rejects a date that is not YYYY-MM-DD', async () => {
    const harness = calendarHarness();
    const response = await harness.request('/v1/calendar?from=28-07-2026');
    expect(response.status).toBe(400);
  });
});
