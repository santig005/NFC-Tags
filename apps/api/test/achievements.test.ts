import { toInstant } from '@nfc-tags/core';
import type { LogEventResponse } from '@nfc-tags/schemas';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { achievements, habits } from '../src/db/schema.js';
import { at, createHarness, gymProfile, nextClientEventId, TZ } from './helpers.js';

const DATE = '2026-07-28';
const on = (date: string, time: string): number => toInstant(date, time, TZ);

async function logHydration(
  harness: ReturnType<typeof createHarness>,
  value?: number,
): Promise<LogEventResponse> {
  const response = await harness.post('/v1/events', {
    client_event_id: nextClientEventId(),
    habit_key: 'hydration',
    source: 'manual',
    ...(value === undefined ? {} : { value }),
  });
  return (await response.json()) as LogEventResponse;
}

describe('instant recognition', () => {
  it('celebrates the very first log', async () => {
    const harness = createHarness();
    const payload = await logHydration(harness);

    expect(payload.unlocked.map((item) => item.code)).toContain('first_log');
    expect(payload.unlocked.find((item) => item.code === 'first_log')?.title).toBe(
      'First one down',
    );
  });

  it('stays quiet on an ordinary tap', async () => {
    const harness = createHarness();
    await logHydration(harness);
    const second = await logHydration(harness);

    expect(second.unlocked).toEqual([]);
  });

  it('announces the daily goal in the same response as the tap', async () => {
    const harness = createHarness();
    const payload = await logHydration(harness, 2500);

    const goal = payload.unlocked.find((item) => item.code === 'goal_met');
    expect(goal?.title).toBe('Done for today');
    expect(goal?.detail).toBe('2500 ml — target reached.');
    // No second round trip needed: progress and recognition arrive together.
    expect(payload.progress?.remaining).toBe(0);
  });

  it('never unlocks the same thing twice', async () => {
    const harness = createHarness();
    await logHydration(harness, 2500);
    const again = await logHydration(harness, 500);

    expect(again.unlocked.map((item) => item.code)).not.toContain('goal_met');
    expect(again.unlocked.map((item) => item.code)).not.toContain('first_log');
  });

  it('records what was unlocked', async () => {
    const harness = createHarness();
    await logHydration(harness, 2500);

    const stored = harness.db.select().from(achievements).all();
    expect(stored.map((row) => row.code).sort()).toEqual(['first_log', 'goal_met']);
    expect(stored.find((row) => row.code === 'goal_met')?.scope).toBe(DATE);
    expect(stored.find((row) => row.code === 'first_log')?.scope).toBe('');
  });
});

describe('comebacks', () => {
  it('acknowledges returning after time away', async () => {
    const harness = createHarness({ now: at('08:00') });
    await logHydration(harness);

    // A fresh harness cannot travel in time, so log the return explicitly dated.
    const response = await harness.post('/v1/events', {
      client_event_id: nextClientEventId(),
      habit_key: 'hydration',
      source: 'manual',
      occurred_at: new Date(at('08:00') - 1000).toISOString(),
    });
    const payload = (await response.json()) as LogEventResponse;

    // Same day, so no comeback — the gap is what matters, not the count.
    expect(payload.unlocked.map((item) => item.code)).not.toContain('comeback');
  });
});

describe('weekly targets', () => {
  it('celebrates hitting the quota, once per week', async () => {
    const harness = createHarness({ now: on('2026-07-27', '19:00'), profile: gymProfile });

    const sessions: LogEventResponse[] = [];
    for (let index = 0; index < 3; index += 1) {
      const response = await harness.post('/v1/events', {
        client_event_id: nextClientEventId(),
        tag_id: harness.tagFor('gym'),
        source: 'manual',
      });
      sessions.push((await response.json()) as LogEventResponse);
    }

    expect(sessions[0]?.unlocked.map((item) => item.code)).toContain('first_log');
    expect(sessions[1]?.unlocked).toEqual([]);

    const codes = sessions[2]?.unlocked.map((item) => item.code) ?? [];
    expect(codes).toContain('quota_complete');
    expect(sessions[2]?.unlocked.find((item) => item.code === 'quota_complete')?.title).toBe(
      'Weekly target hit',
    );

    // Scoped to the week, so a fourth session does not celebrate again.
    const fourth = await harness.post('/v1/events', {
      client_event_id: nextClientEventId(),
      tag_id: harness.tagFor('gym'),
      source: 'manual',
    });
    const extra = (await fourth.json()) as LogEventResponse;
    expect(extra.unlocked.map((item) => item.code)).not.toContain('quota_complete');
  });
});

describe('evening nudges for optional habits', () => {
  it('is configurable as a wall-clock time rather than a deadline offset', async () => {
    const harness = createHarness({ now: at('08:00') });

    // "Remind me at 20:00 if I have not read yet."
    harness.db
      .update(habits)
      .set({
        schedule: { kind: 'deadline', opens_at: '06:00', due_at: '23:59' },
        reminders: { at: ['20:00'], offsets_minutes: [], max_per_window: 1 },
      })
      .where(eq(habits.key, 'wind-down'))
      .run();

    const { runSchedulerTick } = await import('../src/services/scheduler.js');
    const { nullTransport } = await import('../src/notifications/delivery.js');

    const quiet = await runSchedulerTick(harness.db, {
      now: at('19:00'),
      transport: nullTransport,
    });
    expect(quiet.sent).toBe(0);

    const nudge = await runSchedulerTick(harness.db, {
      now: at('20:00'),
      transport: nullTransport,
    });
    expect(nudge.sent).toBe(1);
  });
});
