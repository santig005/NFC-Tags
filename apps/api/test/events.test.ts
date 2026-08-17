import type { LogEventResponse, TodayWindow } from '@nfc-tags/schemas';
import { describe, expect, it } from 'vitest';
import { at, createHarness, nextClientEventId } from './helpers.js';

async function body(response: Response): Promise<LogEventResponse> {
  return (await response.json()) as LogEventResponse;
}

describe('authentication', () => {
  it('serves health without a token', async () => {
    const harness = createHarness();
    const response = await harness.app.request('/health');
    expect(response.status).toBe(200);
  });

  it('refuses an unauthenticated request', async () => {
    const harness = createHarness();
    const response = await harness.app.request('/v1/today');
    expect(response.status).toBe(401);
  });

  it('refuses an unknown token', async () => {
    const harness = createHarness();
    const response = await harness.app.request('/v1/today', {
      headers: { authorization: 'Bearer not-a-real-token' },
    });
    expect(response.status).toBe(401);
  });
});

describe('POST /v1/events', () => {
  it('records a tag tap and reports progress', async () => {
    const harness = createHarness();
    const response = await harness.post('/v1/events', {
      client_event_id: nextClientEventId(),
      tag_id: harness.tagFor('hydration'),
      source: 'nfc',
    });

    expect(response.status).toBe(201);
    const payload = await body(response);
    expect(payload.status).toBe('applied');
    expect(payload.habit?.key).toBe('hydration');
    expect(payload.progress?.done).toBe(500);
    expect(payload.progress?.behind_by).toBe(0);
    expect(payload.message).toBe('500 ml of 2.5 L · on track');
  });

  it('accepts a habit key instead of a tag', async () => {
    const harness = createHarness();
    const response = await harness.post('/v1/events', {
      client_event_id: nextClientEventId(),
      habit_key: 'hydration',
      source: 'shortcut',
    });

    expect(response.status).toBe(201);
    expect((await body(response)).progress?.done).toBe(500);
  });

  it('applies a per-tap value, cascading across windows', async () => {
    const harness = createHarness();
    const response = await harness.post('/v1/events', {
      client_event_id: nextClientEventId(),
      tag_id: harness.tagFor('hydration'),
      source: 'manual',
      value: 1000,
    });

    const payload = await body(response);
    expect(payload.progress?.done).toBe(1000);
    expect(payload.progress?.windows_satisfied).toBe(2);
  });

  it('leaves nothing owed after getting ahead', async () => {
    // Two servings at 08:00, then check in at 12:30. Windows 0 and 1 are past
    // due but satisfied, so nothing is behind and no reminder is warranted.
    const morning = createHarness({ now: at('08:00') });
    await morning.post('/v1/events', {
      client_event_id: nextClientEventId(),
      tag_id: morning.tagFor('hydration'),
      source: 'nfc',
      value: 1000,
    });

    const afternoon = await morning.request('/v1/today');
    const today = (await afternoon.json()) as { habits: { progress: { behind_by: number } }[] };
    expect(today.habits[0]?.progress.behind_by).toBe(0);
  });

  it('reports how far behind the user is', async () => {
    // 12:30 with nothing logged: windows 0 and 1 have both expired.
    const harness = createHarness({ now: at('12:30') });
    const response = await harness.request('/v1/today');
    const today = (await response.json()) as {
      habits: { habit: { key: string }; progress: { behind_by: number }; message: string }[];
    };

    const hydration = today.habits.find((entry) => entry.habit.key === 'hydration');
    expect(hydration?.progress.behind_by).toBe(1000);
    expect(hydration?.message).toContain('1 L behind');
  });
});

describe('duplicate protection', () => {
  it('treats a retried client_event_id as already recorded', async () => {
    const harness = createHarness();
    const payload = {
      client_event_id: nextClientEventId(),
      tag_id: harness.tagFor('hydration'),
      source: 'manual',
    };

    const first = await harness.post('/v1/events', payload);
    const second = await harness.post('/v1/events', payload);

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);

    const repeated = await body(second);
    expect(repeated.status).toBe('duplicate');
    // The retry must not have added a second serving.
    expect(repeated.progress?.done).toBe(500);
  });

  it('debounces a bounced NFC read', async () => {
    const harness = createHarness();
    const tagId = harness.tagFor('hydration');

    await harness.post('/v1/events', {
      client_event_id: nextClientEventId(),
      tag_id: tagId,
      source: 'nfc',
    });
    const bounced = await harness.post('/v1/events', {
      client_event_id: nextClientEventId(),
      tag_id: tagId,
      source: 'nfc',
    });

    const payload = await body(bounced);
    expect(payload.status).toBe('duplicate');
    expect(payload.reason).toBe('debounce');
    expect(payload.progress?.done).toBe(500);
  });

  it('never debounces a deliberate manual entry', async () => {
    // Logging two servings in a row on purpose must both count.
    const harness = createHarness();
    const tagId = harness.tagFor('hydration');

    await harness.post('/v1/events', {
      client_event_id: nextClientEventId(),
      tag_id: tagId,
      source: 'manual',
    });
    const second = await harness.post('/v1/events', {
      client_event_id: nextClientEventId(),
      tag_id: tagId,
      source: 'manual',
    });

    expect(second.status).toBe(201);
    expect((await body(second)).progress?.done).toBe(1000);
  });
});

describe('failure modes', () => {
  it('reports an unbound tag as not found', async () => {
    const harness = createHarness();
    const response = await harness.post('/v1/events', {
      client_event_id: nextClientEventId(),
      tag_id: 'unknownnnnn',
      source: 'nfc',
    });

    expect(response.status).toBe(404);
    expect((await body(response)).status).toBe('unbound');
  });

  it('rejects an unknown habit key', async () => {
    const harness = createHarness();
    const response = await harness.post('/v1/events', {
      client_event_id: nextClientEventId(),
      habit_key: 'not-a-habit',
      source: 'manual',
    });

    expect(response.status).toBe(422);
  });

  it('rejects a malformed body before touching the database', async () => {
    const harness = createHarness();
    const response = await harness.post('/v1/events', { source: 'nfc' });
    expect(response.status).toBe(400);
  });

  it('rejects providing both a tag and a habit key', async () => {
    const harness = createHarness();
    const response = await harness.post('/v1/events', {
      client_event_id: nextClientEventId(),
      tag_id: harness.tagFor('hydration'),
      habit_key: 'hydration',
      source: 'nfc',
    });
    expect(response.status).toBe(400);
  });

  it('rejects a timestamp from the future', async () => {
    const harness = createHarness({ now: at('08:00') });
    const response = await harness.post('/v1/events', {
      client_event_id: nextClientEventId(),
      tag_id: harness.tagFor('hydration'),
      source: 'manual',
      occurred_at: new Date(at('10:00')).toISOString(),
    });

    expect(response.status).toBe(422);
    expect((await body(response)).reason).toBe('future_timestamp');
  });
});

describe('backfill', () => {
  it('places a past entry in the window that contains it', async () => {
    const harness = createHarness({ now: at('18:00') });
    const response = await harness.post('/v1/events', {
      client_event_id: nextClientEventId(),
      habit_key: 'hydration',
      source: 'manual',
      occurred_at: new Date(at('08:00')).toISOString(),
    });

    expect(response.status).toBe(201);
    const payload = await body(response);
    expect(payload.progress?.done).toBe(500);
    // Four windows have expired by 18:00; one is now filled.
    expect(payload.progress?.behind_by).toBe(1500);
  });
});

describe('POST /v1/events/batch', () => {
  it('drains an offline queue, keeping each entry independent', async () => {
    const harness = createHarness();
    const tagId = harness.tagFor('hydration');

    const response = await harness.post('/v1/events/batch', {
      events: [
        { client_event_id: nextClientEventId(), tag_id: tagId, source: 'manual' },
        { client_event_id: nextClientEventId(), tag_id: 'unknownnnnn', source: 'manual' },
        { client_event_id: nextClientEventId(), tag_id: tagId, source: 'manual' },
      ],
    });

    expect(response.status).toBe(200);
    const payload = (await response.json()) as { results: LogEventResponse[] };
    expect(payload.results.map((result) => result.status)).toEqual([
      'applied',
      'unbound',
      'applied',
    ]);
    // The unbound entry in the middle did not discard the taps around it.
    expect(payload.results[2]?.progress?.done).toBe(1000);
  });
});

describe('going past the target', () => {
  /** Six servings against a five-serving goal, one at a time, as a day happens. */
  async function drinkSix(harness: ReturnType<typeof createHarness>): Promise<LogEventResponse> {
    let last: Response | undefined;
    for (let serving = 0; serving < 6; serving += 1) {
      last = await harness.post('/v1/events', {
        client_event_id: nextClientEventId(),
        habit_key: 'hydration',
        source: 'manual',
      });
    }
    return body(last!);
  }

  it('counts a serving that has no window left to live in', async () => {
    const harness = createHarness({ now: at('19:00') });
    const payload = await drinkSix(harness);

    // The failure this replaces: the entry was stored, `done` stayed at 2500,
    // and nothing on screen could show the difference.
    expect(payload.status).toBe('applied');
    expect(payload.progress?.done).toBe(3000);
    expect(payload.message).toBe('3 L of 2.5 L · done for today');
  });

  it('leaves the plan alone — five windows, five satisfied, nothing owed', async () => {
    const harness = createHarness({ now: at('19:00') });
    const payload = await drinkSix(harness);

    expect(payload.progress?.windows_total).toBe(5);
    expect(payload.progress?.windows_satisfied).toBe(5);
    expect(payload.progress?.behind_by).toBe(0);
    expect(payload.progress?.remaining).toBe(0);
  });

  it('reports the same total on the dashboard as in the reply', async () => {
    const harness = createHarness({ now: at('19:00') });
    await drinkSix(harness);

    const today = (await (await harness.request('/v1/today')).json()) as {
      habits: { habit: { key: string }; progress: { done: number } }[];
    };
    expect(today.habits[0]?.progress.done).toBe(3000);

    const calendar = (await (await harness.request('/v1/calendar?habit=hydration')).json()) as {
      habits: { days: { local_date: string; done: number }[] }[];
    };
    const today_ = calendar.habits[0]?.days.find((day) => day.local_date === '2026-07-28');
    expect(today_?.done).toBe(3000);
  });

  it('takes the surplus back when the extra serving is undone', async () => {
    const harness = createHarness({ now: at('19:00') });
    const sixth = nextClientEventId();

    for (let serving = 0; serving < 5; serving += 1) {
      await harness.post('/v1/events', {
        client_event_id: nextClientEventId(),
        habit_key: 'hydration',
        source: 'manual',
      });
    }
    await harness.post('/v1/events', {
      client_event_id: sixth,
      habit_key: 'hydration',
      source: 'manual',
    });

    const undone = (await (
      await harness.post(`/v1/events/${sixth}/void`, {})
    ).json()) as LogEventResponse;

    expect(undone.progress?.done).toBe(2500);
    expect(undone.progress?.windows_satisfied).toBe(5);
  });
});

describe('GET /v1/today', () => {
  it('lists every active habit with its progress', async () => {
    const harness = createHarness();
    const response = await harness.request('/v1/today');

    expect(response.status).toBe(200);
    const today = (await response.json()) as {
      local_date: string;
      timezone: string;
      habits: { habit: { key: string }; current_window_id: string | null }[];
    };

    expect(today.local_date).toBe('2026-07-28');
    expect(today.timezone).toBe('America/Bogota');
    expect(today.habits.map((entry) => entry.habit.key)).toEqual(['hydration', 'wind-down']);
    expect(today.habits[0]?.current_window_id).not.toBeNull();
  });

  it('carries the shape of the day, not only its totals', async () => {
    const harness = createHarness({ now: at('13:00') });
    await harness.post('/v1/events', {
      client_event_id: nextClientEventId(),
      habit_key: 'hydration',
      source: 'manual',
    });

    const today = (await (await harness.request('/v1/today')).json()) as {
      habits: { habit: { key: string }; windows: TodayWindow[] }[];
    };
    const hydration = today.habits.find((entry) => entry.habit.key === 'hydration');

    expect(hydration?.windows).toHaveLength(5);
    expect(hydration?.windows.map((window) => window.index)).toEqual([0, 1, 2, 3, 4]);

    // One serving at 13:00 satisfies the first window, and the client can see
    // which one — "1 of 5" alone cannot say the shortfall is behind you.
    expect(hydration?.windows[0]).toMatchObject({ status: 'satisfied', filled_value: 500 });
    expect(hydration?.windows[1]).toMatchObject({ status: 'pending', filled_value: 0 });
    expect(hydration?.windows[0]?.due_at).toBe(new Date(at('09:36')).toISOString());
  });
});
