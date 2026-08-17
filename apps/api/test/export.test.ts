import type { ExportResponse } from '@nfc-tags/schemas';
import { exportResponseSchema } from '@nfc-tags/schemas';
import { describe, expect, it } from 'vitest';
import { at, baseProfile, createHarness, nextClientEventId } from './helpers.js';

type Harness = ReturnType<typeof createHarness>;

const harness = (now = at('12:00')): Harness => createHarness({ now });

async function snapshotOf(h: Harness): Promise<ExportResponse> {
  const response = await h.request('/v1/export');
  expect(response.status).toBe(200);
  // Parsed rather than cast: this payload is the input another engine will run
  // on, so "it has the right shape" is the assertion that matters most.
  return exportResponseSchema.parse(await response.json());
}

describe('GET /v1/export', () => {
  it('hands over the profile a day is resolved against', async () => {
    const snapshot = await snapshotOf(harness());

    expect(snapshot.profile).toMatchObject({
      timezone: baseProfile.timezone,
      day_start: '04:00',
    });
  });

  it('exports definitions rather than views, so windows can be generated from them', async () => {
    const snapshot = await snapshotOf(harness());
    const hydration = snapshot.habits.find((habit) => habit.definition.key === 'hydration');

    // The distinction that makes this endpoint necessary: `GET /v1/habits`
    // returns today's progress and carries none of this.
    expect(hydration?.definition.schedule).toEqual({
      kind: 'distributed',
      start: '07:00',
      end: '20:00',
      carry_over: true,
    });
    expect(hydration?.definition.dedupe_seconds).toBe(90);
    expect(hydration?.definition.target_value).toBe(2500);
  });

  it('carries the log, oldest first', async () => {
    const h = harness();
    await h.post('/v1/events', {
      client_event_id: nextClientEventId(),
      habit_key: 'hydration',
      occurred_at: new Date(at('09:00')).toISOString(),
    });
    await h.post('/v1/events', {
      client_event_id: nextClientEventId(),
      habit_key: 'hydration',
      occurred_at: new Date(at('11:00')).toISOString(),
    });

    const snapshot = await snapshotOf(h);
    const times = snapshot.events.map((event) => Date.parse(event.occurred_at));

    expect(times).toEqual([at('09:00'), at('11:00')]);
    expect(snapshot.events.every((event) => event.habit_key === 'hydration')).toBe(true);
  });

  it('keeps an undone entry and marks it, rather than dropping it', async () => {
    const h = harness();
    const clientEventId = nextClientEventId();
    await h.post('/v1/events', {
      client_event_id: clientEventId,
      habit_key: 'hydration',
      occurred_at: new Date(at('09:00')).toISOString(),
    });
    await h.post(`/v1/events/${clientEventId}/void`, {});

    const snapshot = await snapshotOf(h);
    const entry = snapshot.events.find((event) => event.client_event_id === clientEventId);

    // An importer has to be able to tell "never happened" from "undone": the
    // second is a fact about the day and the first is an absence.
    expect(entry).toBeDefined();
    expect(entry?.voided_at).not.toBeNull();
  });

  it('leaves duplicates out, because replaying one would decide nothing', async () => {
    const h = harness();
    const clientEventId = nextClientEventId();
    const body = {
      client_event_id: clientEventId,
      habit_key: 'hydration',
      occurred_at: new Date(at('09:00')).toISOString(),
    };

    await h.post('/v1/events', body);
    const second = await h.post('/v1/events', body);
    expect(((await second.json()) as { status: string }).status).toBe('duplicate');

    const snapshot = await snapshotOf(h);
    expect(snapshot.events.filter((event) => event.client_event_id === clientEventId)).toHaveLength(
      1,
    );
  });

  it('needs a token like everything else under /v1', async () => {
    // Straight at the app: the harness's own `request` always attaches the
    // token, so asking it for an unauthenticated call would prove nothing.
    const response = await harness().app.request('/v1/export');
    expect(response.status).toBe(401);
  });
});
