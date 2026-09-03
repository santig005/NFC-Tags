/**
 * Creating, archiving and restoring a habit over the API.
 *
 * The reason this matters more than it looks: the profile seed always mints a new
 * user, so before these existed the only way to gain a habit was to reseed — and
 * reseeding a live account leaves every event already recorded behind under the
 * old id, unreachable. Goals are meant to grow, and the seed cannot grow them.
 */

import type { CreateHabitRequestInput, ExportResponse } from '@nfc-tags/schemas';
import { exportResponseSchema } from '@nfc-tags/schemas';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { events } from '../src/db/schema.js';
import { createHarness } from './helpers.js';

type Harness = ReturnType<typeof createHarness>;

function definition(overrides: Partial<CreateHabitRequestInput> = {}): CreateHabitRequestInput {
  return {
    key: 'water-plant',
    name: 'Water the plant',
    icon: '🪴',
    type: 'periodic',
    schedule: { kind: 'periodic', every_days: 7, preferred_time: '10:00' },
    ...overrides,
  } as CreateHabitRequestInput;
}

async function keysOf(harness: Harness): Promise<string[]> {
  const response = await harness.request('/v1/habits');
  const payload = (await response.json()) as { habits: { key: string }[] };
  return payload.habits.map((habit) => habit.key);
}

describe('POST /v1/habits', () => {
  it('adds a habit to an account that already exists', async () => {
    const harness = createHarness();
    expect(await keysOf(harness)).not.toContain('water-plant');

    const response = await harness.post('/v1/habits', definition());

    expect(response.status).toBe(201);
    const payload = (await response.json()) as { habit: { key: string }; message: string };
    expect(payload.habit.key).toBe('water-plant');
    // The state comes back with it, so a client never has to re-fetch to find out
    // what the new habit means today.
    expect(payload.message).toBeTypeOf('string');
    expect(await keysOf(harness)).toContain('water-plant');
  });

  it('makes the new habit immediately usable, windows and all', async () => {
    const harness = createHarness();
    await harness.post(
      '/v1/habits',
      definition({
        key: 'stretch',
        name: 'Stretch',
        type: 'deadline',
        schedule: { kind: 'deadline', opens_at: '09:00', due_at: '23:00' },
      }),
    );

    const response = await harness.post('/v1/events', {
      client_event_id: 'created-habit-event-1',
      habit_key: 'stretch',
      source: 'manual',
    });

    // Windows are materialised on first touch, so nothing had to be generated
    // when the habit was created.
    expect(response.status).toBe(201);
    expect(((await response.json()) as { status: string }).status).toBe('applied');
  });

  it('refuses a key that is already taken', async () => {
    const harness = createHarness();
    const response = await harness.post('/v1/habits', definition({ key: 'hydration' }));

    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: string }).error).toBe('key_taken');
  });

  it('refuses a definition whose type and schedule disagree', async () => {
    const harness = createHarness();
    const response = await harness.post('/v1/habits', {
      ...definition(),
      type: 'quota',
    });

    // Enforced by the same schema the profile seed uses, rather than twice.
    expect(response.status).toBe(400);
  });

  it('refuses a distributed goal with nothing to divide by', async () => {
    const harness = createHarness();
    const response = await harness.post('/v1/habits', {
      key: 'tea',
      name: 'Tea',
      type: 'count',
      target_value: 1000,
      schedule: { kind: 'distributed', start: '08:00', end: '20:00' },
    });

    expect(response.status).toBe(400);
  });
});

/**
 * `health_record` names where a habit's entries are mirrored beyond this
 * server — Health Connect today. It has to survive the exact round trip a
 * phone's sync depends on: pushed on create or edit, then read back by
 * `GET /v1/export`, which is what the next sync re-imports as the phone's own
 * definition. A server that accepts the field and quietly fails to store it
 * would report success while erasing the setting on the phone's own next sync
 * — which is what happened before this table had a column for it.
 */
describe('health_record', () => {
  it('comes back from GET /v1/export exactly as it was created', async () => {
    const harness = createHarness();
    const created = await harness.post(
      '/v1/habits',
      definition({ key: 'water-bottle', health_record: 'hydration' }),
    );
    expect(created.status).toBe(201);

    const response = await harness.request('/v1/export');
    const snapshot = exportResponseSchema.parse(await response.json()) as ExportResponse;
    const habit = snapshot.habits.find((entry) => entry.definition.key === 'water-bottle');

    expect(habit?.definition.health_record).toBe('hydration');
  });

  it('also comes back from GET /v1/habits', async () => {
    const harness = createHarness();
    const created = await harness.post(
      '/v1/habits',
      definition({ key: 'water-bottle', health_record: 'hydration' }),
    );
    expect(created.status).toBe(201);

    const response = await harness.request('/v1/habits');
    const payload = (await response.json()) as {
      habits: { key: string; health_record?: string }[];
    };
    const habit = payload.habits.find((entry) => entry.key === 'water-bottle');

    expect(habit?.health_record).toBe('hydration');
  });

  it('turns on over a PATCH, and survives an edit to an unrelated field', async () => {
    const harness = createHarness();

    await harness.request('/v1/habits/hydration', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ health_record: 'hydration' }),
    });

    // A later edit to a field this test does not touch must not carry the flag
    // away — the exact failure mode `updateHabit` copying fields one at a time
    // is meant to prevent.
    await harness.request('/v1/habits/hydration', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target_value: 2500 }),
    });

    const response = await harness.request('/v1/export');
    const snapshot = exportResponseSchema.parse(await response.json()) as ExportResponse;
    const habit = snapshot.habits.find((entry) => entry.definition.key === 'hydration');

    expect(habit?.definition.health_record).toBe('hydration');
    expect(habit?.definition.target_value).toBe(2500);
  });
});

describe('DELETE /v1/habits/:key', () => {
  it('archives instead of deleting, keeping what the habit recorded', async () => {
    const harness = createHarness();
    await harness.post('/v1/events', {
      client_event_id: 'archive-keeps-history-1',
      habit_key: 'hydration',
      source: 'manual',
    });

    const response = await harness.request('/v1/habits/hydration', { method: 'DELETE' });

    expect(response.status).toBe(200);
    expect(((await response.json()) as { status: string }).status).toBe('archived');
    // Gone from the account...
    expect(await keysOf(harness)).not.toContain('hydration');
    // ...but the event it recorded is still there, because that day happened.
    const kept = harness.db
      .select()
      .from(events)
      .where(eq(events.clientEventId, 'archive-keeps-history-1'))
      .get();
    expect(kept).toBeDefined();
  });

  it('is idempotent', async () => {
    const harness = createHarness();
    await harness.request('/v1/habits/hydration', { method: 'DELETE' });
    const second = await harness.request('/v1/habits/hydration', { method: 'DELETE' });

    expect(second.status).toBe(200);
    expect(((await second.json()) as { status: string }).status).toBe('archived');
  });

  it('stops the archived habit producing reminders or appearing in the day', async () => {
    const harness = createHarness();
    await harness.request('/v1/habits/hydration', { method: 'DELETE' });

    const today = await harness.request('/v1/today');
    const payload = (await today.json()) as { habits: { habit: { key: string } }[] };

    expect(payload.habits.map((entry) => entry.habit.key)).not.toContain('hydration');
  });

  it('reports an unknown habit as missing', async () => {
    const harness = createHarness();
    const response = await harness.request('/v1/habits/not-a-habit', { method: 'DELETE' });
    expect(response.status).toBe(404);
  });
});

describe('POST /v1/habits/:key/restore', () => {
  it('brings an archived habit back, so archiving is not a one-way door', async () => {
    const harness = createHarness();
    await harness.request('/v1/habits/hydration', { method: 'DELETE' });
    expect(await keysOf(harness)).not.toContain('hydration');

    const response = await harness.post('/v1/habits/hydration/restore', {});

    expect(response.status).toBe(200);
    expect(await keysOf(harness)).toContain('hydration');
  });

  it('is what makes refusing a taken archived key a reasonable answer', async () => {
    const harness = createHarness();
    await harness.request('/v1/habits/hydration', { method: 'DELETE' });

    // Recreating it would split one habit's history across two rows, so it is
    // refused — but the refusal points somewhere.
    const recreate = await harness.post('/v1/habits', definition({ key: 'hydration' }));
    expect(recreate.status).toBe(409);
    const payload = (await recreate.json()) as { reason: string };
    expect(payload.reason).toContain('archived');

    const restored = await harness.post('/v1/habits/hydration/restore', {});
    expect(restored.status).toBe(200);
  });
});
