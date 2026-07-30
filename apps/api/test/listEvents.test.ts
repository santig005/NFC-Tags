/**
 * Listing what was logged.
 *
 * `/v1/today` answers how the day is going, which is an aggregate — and there is
 * no individual tap inside an aggregate to take back. This is the shape a screen
 * needs in order to show the day's entries and remove one of them.
 */

import { describe, it, expect } from 'vitest';
import type { EventListResponse } from '@nfc-tags/schemas';
import { at, createHarness, nextClientEventId } from './helpers.js';

type Harness = ReturnType<typeof createHarness>;

async function entries(harness: Harness, query = ''): Promise<EventListResponse> {
  const response = await harness.request(`/v1/events${query}`);
  expect(response.status).toBe(200);
  return (await response.json()) as EventListResponse;
}

async function log(harness: Harness, body: Record<string, unknown>): Promise<string> {
  const clientEventId = nextClientEventId();
  await harness.post('/v1/events', { client_event_id: clientEventId, ...body });
  return clientEventId;
}

describe('GET /v1/events', () => {
  it('is empty before anything is logged', async () => {
    const harness = createHarness();
    const payload = await entries(harness);

    expect(payload.entries).toEqual([]);
    expect(payload.local_date).toBe('2026-07-28');
    expect(payload.timezone).toBe('America/Bogota');
  });

  it('carries what an undo needs to address the entry', async () => {
    const harness = createHarness();
    const id = await log(harness, { tag_id: harness.tagFor('hydration'), source: 'nfc' });

    const [entry] = (await entries(harness)).entries;

    expect(entry?.client_event_id).toBe(id);
    expect(entry?.habit_key).toBe('hydration');
    expect(entry?.habit_name).toBe('Hydration');
    expect(entry?.value).toBe(500);
    expect(entry?.unit).toBe('ml');
    expect(entry?.source).toBe('nfc');
    expect(entry?.voided).toBe(false);
    expect(entry?.tag_id).toBe(harness.tagFor('hydration'));
  });

  it('puts the most recent entry first, which is the one likely to be a mistake', async () => {
    const harness = createHarness({ now: at('15:00') });
    const early = await log(harness, {
      habit_key: 'hydration',
      source: 'manual',
      occurred_at: new Date(at('09:00')).toISOString(),
    });
    const late = await log(harness, {
      habit_key: 'hydration',
      source: 'manual',
      occurred_at: new Date(at('14:00')).toISOString(),
    });

    const payload = await entries(harness);

    expect(payload.entries.map((entry) => entry.client_event_id)).toEqual([late, early]);
  });

  it('flags an undone entry rather than hiding it', async () => {
    const harness = createHarness();
    const id = await log(harness, { habit_key: 'hydration', source: 'manual' });
    await harness.post(`/v1/events/${id}/void`, {});

    const payload = await entries(harness);

    // The server has no business deciding an undone entry is not worth seeing.
    expect(payload.entries).toHaveLength(1);
    expect(payload.entries[0]?.voided).toBe(true);
  });

  it('filters to one habit', async () => {
    const harness = createHarness({ now: at('20:30') });
    await log(harness, { habit_key: 'hydration', source: 'manual' });
    await log(harness, { habit_key: 'wind-down', source: 'manual' });

    const payload = await entries(harness, '?habit=wind-down');

    expect(payload.entries).toHaveLength(1);
    expect(payload.entries[0]?.habit_key).toBe('wind-down');
  });

  it('scopes to the requested local date', async () => {
    const harness = createHarness();
    await log(harness, { habit_key: 'hydration', source: 'manual' });

    const yesterday = await entries(harness, '?date=2026-07-27');

    expect(yesterday.local_date).toBe('2026-07-27');
    expect(yesterday.entries).toEqual([]);
  });

  it('honours the day boundary rather than midnight', async () => {
    // 02:00 with a 04:00 day start still belongs to the previous local date, so a
    // late-night tap must not vanish from the day it was part of.
    const harness = createHarness({ now: at('02:00') });
    const id = await log(harness, { habit_key: 'hydration', source: 'manual' });

    const payload = await entries(harness);

    expect(payload.local_date).toBe('2026-07-27');
    expect(payload.entries.map((entry) => entry.client_event_id)).toEqual([id]);
  });

  it('refuses a malformed date instead of guessing', async () => {
    const harness = createHarness();
    const response = await harness.request('/v1/events?date=last-tuesday');
    expect(response.status).toBe(400);
  });
});
