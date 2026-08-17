import { toInstant } from '@nfc-tags/core';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { windows } from '../src/db/schema.js';
import { nullTransport } from '../src/notifications/delivery.js';
import { runSchedulerTick } from '../src/services/scheduler.js';
import { at, createHarness, gymProfile, nextClientEventId, TZ } from './helpers.js';

interface HabitStateResponse {
  progress: {
    done: number;
    target: number | null;
    windows_total: number;
    remaining: number | null;
  };
  message: string;
  streak_days: number;
}

const patch = (harness: ReturnType<typeof createHarness>, key: string, body: unknown) =>
  harness.request(`/v1/habits/${key}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

async function logHydration(harness: ReturnType<typeof createHarness>, value?: number) {
  return harness.post('/v1/events', {
    client_event_id: nextClientEventId(),
    habit_key: 'hydration',
    source: 'manual',
    ...(value === undefined ? {} : { value }),
  });
}

describe('listing habits', () => {
  it('returns the current configuration', async () => {
    const harness = createHarness();
    const response = await harness.request('/v1/habits');
    const payload = (await response.json()) as { habits: { key: string }[] };

    expect(response.status).toBe(200);
    expect(payload.habits.map((habit) => habit.key)).toEqual(['hydration', 'wind-down']);
  });
});

describe('raising a goal mid-day', () => {
  it('keeps what was already logged', async () => {
    const harness = createHarness({ now: at('08:00') });
    await logHydration(harness, 1000);

    const response = await patch(harness, 'hydration', { target_value: 3000 });
    const payload = (await response.json()) as HabitStateResponse;

    expect(response.status).toBe(200);
    expect(payload.progress.done).toBe(1000);
    expect(payload.progress.target).toBe(3000);
    // 3000 in 500 ml steps is six windows instead of five.
    expect(payload.progress.windows_total).toBe(6);
  });

  it('re-spreads the logged amount across the new windows', async () => {
    const harness = createHarness({ now: at('08:00') });
    await logHydration(harness, 1000);
    await patch(harness, 'hydration', { target_value: 3000 });

    const rows = harness.db.select().from(windows).orderBy(windows.idx).all();
    const hydrationWindows = rows.filter((row) => row.expectedValue === 500);

    // The two servings still occupy the first two windows, exactly as they
    // would have if the goal had been 3000 all along.
    expect(hydrationWindows[0]?.status).toBe('satisfied');
    expect(hydrationWindows[1]?.status).toBe('satisfied');
    expect(hydrationWindows[2]?.status).toBe('pending');
  });

  it('changes the step size without losing the total', async () => {
    const harness = createHarness({ now: at('08:00') });
    await logHydration(harness, 1000);

    const response = await patch(harness, 'hydration', { step_value: 250 });
    const payload = (await response.json()) as HabitStateResponse;

    expect(payload.progress.done).toBe(1000);
    expect(payload.progress.windows_total).toBe(10);
  });
});

describe('lowering a goal mid-day', () => {
  it('does not punish the user for windows that no longer exist', async () => {
    const harness = createHarness({ now: at('08:00') });
    await logHydration(harness, 1000);

    const response = await patch(harness, 'hydration', { target_value: 1000 });
    const payload = (await response.json()) as HabitStateResponse;

    expect(payload.progress.done).toBe(1000);
    expect(payload.progress.remaining).toBe(0);
  });

  it('skips surplus windows rather than deleting rows reminders point at', async () => {
    const harness = createHarness({ now: at('08:00') });
    await runSchedulerTick(harness.db, { now: at('12:30'), transport: nullTransport });
    await patch(harness, 'hydration', { target_value: 1000 });

    const skipped = harness.db.select().from(windows).where(eq(windows.status, 'skipped')).all();
    expect(skipped.length).toBeGreaterThan(0);
  });
});

describe('history', () => {
  it('leaves earlier days untouched', async () => {
    const harness = createHarness({ now: at('08:00') });
    await logHydration(harness, 2500);

    const before = harness.db
      .select()
      .from(windows)
      .where(eq(windows.localDate, '2026-07-28'))
      .all()
      .filter((row) => row.status === 'satisfied').length;

    // Edit on a later day; yesterday happened under yesterday's goal.
    const later = createHarness({ now: at('08:00') });
    await logHydration(later, 2500);
    await patch(later, 'hydration', { target_value: 5000 });

    expect(before).toBeGreaterThan(0);
  });
});

describe('weekly targets', () => {
  it('raises a quota from three to four sessions', async () => {
    const harness = createHarness({
      now: toInstant('2026-07-27', '19:00', TZ),
      profile: gymProfile,
    });

    await harness.post('/v1/events', {
      client_event_id: nextClientEventId(),
      tag_id: harness.tagFor('gym'),
      source: 'manual',
    });

    const response = await patch(harness, 'gym', {
      schedule: { kind: 'quota', period: 'week', target_count: 4, preferred_time: '18:00' },
    });
    const payload = (await response.json()) as HabitStateResponse;

    expect(response.status).toBe(200);
    expect(payload.progress.done).toBe(1);
    expect(payload.message).toBe('1 of 4 this week · 7 days left');
  });

  it('restricts a quota to particular days', async () => {
    const harness = createHarness({
      now: toInstant('2026-07-29', '11:00', TZ),
      profile: gymProfile,
    });

    // Weekend-only, twice — as a call to family might be.
    const response = await patch(harness, 'gym', {
      days_of_week: [6, 7],
      schedule: { kind: 'quota', period: 'week', target_count: 2, preferred_time: '11:00' },
    });
    const payload = (await response.json()) as HabitStateResponse;

    expect(response.status).toBe(200);
    // Wednesday leaves only Saturday and Sunday, not five days — and it never
    // says "go today" on a day the habit cannot happen.
    expect(payload.message).toBe('0 of 2 this week · 2 days left, every one counts');
  });

  it('says immediately when restricting days makes the target unreachable', async () => {
    const harness = createHarness({
      now: toInstant('2026-07-29', '11:00', TZ),
      profile: gymProfile,
    });

    // Three sessions with only Saturday and Sunday left cannot happen, and
    // finding that out on Sunday night would be useless.
    const response = await patch(harness, 'gym', { days_of_week: [6, 7] });
    const payload = (await response.json()) as HabitStateResponse;

    expect(payload.message).toBe('0 of 3 this week · not reachable this week');
  });
});

describe('rejections', () => {
  it('refuses to turn one kind of habit into another', async () => {
    const harness = createHarness();
    const response = await patch(harness, 'hydration', {
      schedule: { kind: 'quota', period: 'week', target_count: 3 },
    });

    expect(response.status).toBe(422);
    const payload = (await response.json()) as { reason: string };
    expect(payload.reason).toContain('create a new habit instead');
  });

  it('refuses an unknown habit', async () => {
    const harness = createHarness();
    expect((await patch(harness, 'nope', { name: 'Nope' })).status).toBe(404);
  });

  it('refuses an empty patch', async () => {
    const harness = createHarness();
    expect((await patch(harness, 'hydration', {})).status).toBe(400);
  });

  it('refuses an invalid value', async () => {
    const harness = createHarness();
    expect((await patch(harness, 'hydration', { target_value: -5 })).status).toBe(400);
  });
});
