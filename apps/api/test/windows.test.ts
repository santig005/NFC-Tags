import type { CalendarResponse } from '@nfc-tags/schemas';
import { profileSchema } from '@nfc-tags/schemas';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { windows } from '../src/db/schema.js';
import { seedProfile } from '../src/services/seedProfile.js';
import { at, baseProfile, createHarness, DATE, nextClientEventId } from './helpers.js';

type Harness = ReturnType<typeof createHarness>;

const harness = (now = at('08:00')): Harness => createHarness({ now });

/** Windows are materialised lazily, so something has to touch the day first. */
async function materialise(h: Harness): Promise<void> {
  expect((await h.request('/v1/today')).status).toBe(200);
}

function firstWindowId(h: Harness): string {
  const row = h.db.select().from(windows).orderBy(windows.dueAt).all()[0];
  if (!row) throw new Error('no windows materialised');
  return row.id;
}

describe('POST /v1/windows/:id/skip', () => {
  it('marks the window skipped and says where that leaves the day', async () => {
    const h = harness();
    await materialise(h);

    const response = await h.post(`/v1/windows/${firstWindowId(h)}/skip`, {});
    expect(response.status).toBe(200);

    const body = (await response.json()) as { status: string; habit: { key: string } };
    expect(body.status).toBe('skipped');
    expect(body.habit.key).toBe('hydration');

    const row = h.db
      .select()
      .from(windows)
      .where(eq(windows.id, firstWindowId(h)))
      .get();
    expect(row?.status).toBe('skipped');
  });

  it('does not break the streak, which is the whole point', async () => {
    const h = harness();
    await materialise(h);

    // Skip everything today: a day off must not read as a day failed.
    for (const row of h.db.select().from(windows).all()) {
      await h.post(`/v1/windows/${row.id}/skip`, {});
    }

    const calendar = (await (
      await h.request(`/v1/calendar?habit=hydration&from=${DATE}&to=${DATE}`)
    ).json()) as CalendarResponse;

    expect(calendar.habits[0]?.days[0]?.status).toBe('complete');
    expect(calendar.habits[0]?.current_streak).toBe(1);
  });

  it('refuses to skip something already done', async () => {
    // The client's state is stale. Saying so beats quietly erasing the work.
    const h = harness();
    await h.post('/v1/events', {
      client_event_id: nextClientEventId(),
      habit_key: 'hydration',
      source: 'manual',
    });

    const satisfied = h.db.select().from(windows).where(eq(windows.status, 'satisfied')).all()[0];
    expect(satisfied).toBeDefined();

    const response = await h.post(`/v1/windows/${satisfied?.id}/skip`, {});
    expect(response.status).toBe(422);
  });

  it('is idempotent, so a double press from a notification is harmless', async () => {
    const h = harness();
    await materialise(h);
    const id = firstWindowId(h);

    expect((await h.post(`/v1/windows/${id}/skip`, {})).status).toBe(200);
    expect((await h.post(`/v1/windows/${id}/skip`, {})).status).toBe(200);
  });

  it('reports a window that is not there', async () => {
    expect((await harness().post('/v1/windows/no-such-window/skip', {})).status).toBe(404);
  });

  it("refuses to skip somebody else's window", async () => {
    // A second account in the *same* database, which is the only arrangement
    // that actually exercises the user filter: a separate harness would be a
    // separate database, where the id would be missing regardless.
    const h = harness();
    await materialise(h);
    const id = firstWindowId(h);

    const intruder = seedProfile(h.db, profileSchema.parse(baseProfile), { now: at('08:00') });

    const response = await h.app.request(`/v1/windows/${id}/skip`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${intruder.deviceToken}`,
        'content-type': 'application/json',
      },
      body: '{}',
    });

    expect(response.status).toBe(404);
    // And the window is untouched.
    expect(h.db.select().from(windows).where(eq(windows.id, id)).get()?.status).toBe('pending');
  });
});
