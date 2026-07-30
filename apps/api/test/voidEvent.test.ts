/**
 * Undoing a record.
 *
 * The case driving all of this is a phone brushing a sticker in a pocket. That
 * produces one legitimate event, so nothing in the dedupe path catches it, and
 * the damage is not only a wrong total: the cascade may have satisfied windows
 * with the phantom value and silenced the reminders that were the point. So the
 * tests check the reversal *and* that the day goes back to nagging.
 */

import { describe, it, expect } from 'vitest';
import { eq } from 'drizzle-orm';
import type { LogEventResponse, VoidEventResponse } from '@nfc-tags/schemas';
import { windows } from '../src/db/schema.js';
import { at, createHarness, gymProfile, nextClientEventId } from './helpers.js';

type Harness = ReturnType<typeof createHarness>;

async function log(
  harness: Harness,
  body: Record<string, unknown>,
): Promise<{ clientEventId: string; payload: LogEventResponse }> {
  const clientEventId = nextClientEventId();
  const response = await harness.post('/v1/events', {
    client_event_id: clientEventId,
    ...body,
  });
  return { clientEventId, payload: (await response.json()) as LogEventResponse };
}

async function undo(
  harness: Harness,
  clientEventId: string,
): Promise<{ status: number; payload: VoidEventResponse }> {
  const response = await harness.post(`/v1/events/${clientEventId}/void`, {});
  return { status: response.status, payload: (await response.json()) as VoidEventResponse };
}

describe('POST /v1/events/:client_event_id/void', () => {
  it('takes a tap back out of the day', async () => {
    const harness = createHarness();
    const { clientEventId, payload } = await log(harness, {
      tag_id: harness.tagFor('hydration'),
      source: 'nfc',
    });
    expect(payload.progress?.done).toBe(500);

    const { status, payload: voided } = await undo(harness, clientEventId);

    expect(status).toBe(200);
    expect(voided.status).toBe('voided');
    expect(voided.progress.done).toBe(0);
    expect(voided.habit.key).toBe('hydration');
  });

  it('leaves every other entry of the day standing', async () => {
    const harness = createHarness();
    const first = await log(harness, { habit_key: 'hydration', source: 'manual', value: 500 });
    const second = await log(harness, { habit_key: 'hydration', source: 'manual', value: 500 });
    expect(second.payload.progress?.done).toBe(1000);

    const { payload } = await undo(harness, first.clientEventId);

    expect(payload.progress.done).toBe(500);
  });

  it('reopens the windows a phantom value had satisfied, so the day nags again', async () => {
    // 13:00 is past the first two hydration windows (07:00–09:36, 09:36–12:12),
    // so 1000 ml satisfies both and reports nothing owed.
    const harness = createHarness({ now: at('13:00') });
    const { clientEventId, payload } = await log(harness, {
      habit_key: 'hydration',
      source: 'manual',
      value: 1000,
    });
    expect(payload.progress?.behind_by).toBe(0);

    const { payload: voided } = await undo(harness, clientEventId);

    expect(voided.progress.done).toBe(0);
    // The two overdue windows are owed again — which is the whole point of being
    // able to undo, rather than just correcting a number on a screen.
    expect(voided.progress.behind_by).toBe(1000);
    expect(voided.progress.windows_satisfied).toBe(0);
  });

  it('undoes only part of a cascade when later entries still need the room', async () => {
    const harness = createHarness();
    // 1500 fills windows 0, 1 and 2 through the cascade.
    const big = await log(harness, { habit_key: 'hydration', source: 'manual', value: 1500 });
    const small = await log(harness, { habit_key: 'hydration', source: 'manual', value: 500 });
    expect(small.payload.progress?.windows_satisfied).toBe(4);

    const { payload } = await undo(harness, big.clientEventId);

    // What is left is re-spread from the start, so the day reads as if only the
    // surviving 500 ml had ever been logged.
    expect(payload.progress.done).toBe(500);
    expect(payload.progress.windows_satisfied).toBe(1);
  });

  it('treats a second undo as success rather than an error', async () => {
    const harness = createHarness();
    const { clientEventId } = await log(harness, { habit_key: 'hydration', source: 'manual' });

    const first = await undo(harness, clientEventId);
    const second = await undo(harness, clientEventId);

    expect(first.payload.status).toBe('voided');
    expect(second.status).toBe(200);
    expect(second.payload.status).toBe('already_voided');
    // Idempotent in effect, not just in status: a retry must not subtract twice.
    expect(second.payload.progress.done).toBe(0);
  });

  it('does not resurrect a window the user deliberately skipped', async () => {
    const harness = createHarness();
    // Windows are materialised on first touch, so the day has to be read before
    // there is anything to skip.
    await harness.request('/v1/today');
    const before = harness.db.select().from(windows).orderBy(windows.idx).all();
    const skipped = before[4];
    expect(skipped).toBeDefined();
    await harness.post(`/v1/windows/${skipped?.id}/skip`, {});

    const { clientEventId } = await log(harness, { habit_key: 'hydration', source: 'manual' });
    const { payload } = await undo(harness, clientEventId);
    expect(payload.progress.done).toBe(0);

    const after = harness.db
      .select()
      .from(windows)
      .where(eq(windows.id, skipped?.id ?? ''))
      .get();
    expect(after?.status).toBe('skipped');
  });

  it('undoes a quota session, whose window is filed under the period', async () => {
    const harness = createHarness({ now: at('18:00'), profile: gymProfile });
    const { clientEventId, payload } = await log(harness, {
      tag_id: harness.tagFor('gym'),
      source: 'nfc',
    });
    expect(payload.progress?.done).toBe(1);

    const { payload: voided } = await undo(harness, clientEventId);

    expect(voided.status).toBe('voided');
    expect(voided.progress.done).toBe(0);
  });

  it('reports an unknown key as missing', async () => {
    const harness = createHarness();
    const response = await harness.post('/v1/events/never-recorded-this/void', {});
    expect(response.status).toBe(404);
  });
});
