import { describe, it, expect } from 'vitest';
import { desc, eq } from 'drizzle-orm';
import { toInstant } from '@nfc-tags/core';
import { reminders, windows } from '../src/db/schema.js';
import { runSchedulerTick, closeExpiredWindows } from '../src/services/scheduler.js';
import { nullTransport } from '../src/notifications/delivery.js';
import { buildReminderPayload } from '../src/notifications/payload.js';
import { habits } from '../src/db/schema.js';
import { TZ, at, createHarness, gymProfile, nextClientEventId } from './helpers.js';

const MONDAY = '2026-07-27';
const TUESDAY = '2026-07-28';
const FRIDAY = '2026-07-31';
const on = (date: string, time: string): number => toInstant(date, time, TZ);

function tick(harness: ReturnType<typeof createHarness>, now: number) {
  return runSchedulerTick(harness.db, { now, transport: nullTransport });
}

function sentReminders(harness: ReturnType<typeof createHarness>) {
  return harness.db.select().from(reminders).orderBy(desc(reminders.sentAt)).all();
}

describe('deadline reminders end to end', () => {
  // The base profile's wind-down routine is due at 21:30.
  const withNudges = () => {
    const harness = createHarness({ now: at('20:00') });
    harness.db
      .update(habits)
      .set({ reminders: { offsets_minutes: [-30, 15], max_per_window: 2, escalate: true } })
      .where(eq(habits.key, 'wind-down'))
      .run();
    return harness;
  };

  it('stays silent before the offset and fires once at it', async () => {
    const harness = withNudges();

    expect((await tick(harness, at('20:45'))).sent).toBe(0);
    expect((await tick(harness, at('21:00'))).sent).toBe(1);

    const [reminder] = sentReminders(harness);
    expect(reminder?.reason).toBe('due_soon');
    expect(reminder?.urgency).toBe('normal');
  });

  it('does not repeat the same nudge on the next tick', async () => {
    const harness = withNudges();

    await tick(harness, at('21:00'));
    expect((await tick(harness, at('21:05'))).sent).toBe(0);
    expect(sentReminders(harness)).toHaveLength(1);
  });

  it('escalates to the follow-up after the deadline', async () => {
    const harness = withNudges();

    await tick(harness, at('21:00'));
    expect((await tick(harness, at('21:45'))).sent).toBe(1);

    const [latest] = sentReminders(harness);
    expect(latest?.reason).toBe('overdue');
    expect(latest?.urgency).toBe('high');
  });

  it('goes quiet once the habit is logged', async () => {
    const harness = withNudges();
    await tick(harness, at('21:00'));

    await harness.post('/v1/events', {
      client_event_id: nextClientEventId(),
      habit_key: 'wind-down',
      source: 'manual',
    });

    expect((await tick(harness, at('21:45'))).sent).toBe(0);
  });

  it('marks the reminder acknowledged when the tap arrives', async () => {
    const harness = withNudges();
    await tick(harness, at('21:00'));
    expect(sentReminders(harness)[0]?.acknowledgedAt).toBeNull();

    await harness.post('/v1/events', {
      client_event_id: nextClientEventId(),
      habit_key: 'wind-down',
      source: 'manual',
    });

    // Without this every reminder would count as ignored and the habit would
    // eventually mute itself despite working perfectly.
    expect(sentReminders(harness)[0]?.acknowledgedAt).not.toBeNull();
  });
});

describe('closing windows', () => {
  it('leaves a just-expired window open so its own follow-up can still fire', async () => {
    const harness = createHarness({ now: at('08:00') });
    // Hydration's first window is due at 09:36.
    expect(closeExpiredWindows(harness.db, at('09:40'))).toBe(0);
  });

  it('closes a window once its moment has fully passed', async () => {
    const harness = createHarness({ now: at('08:00') });
    await harness.request('/v1/today');

    expect(closeExpiredWindows(harness.db, at('14:00'))).toBeGreaterThan(0);
    const closed = harness.db
      .select()
      .from(windows)
      .where(eq(windows.status, 'missed'))
      .all();
    expect(closed.length).toBeGreaterThan(0);
  });

  it('is idempotent', async () => {
    const harness = createHarness({ now: at('08:00') });
    await harness.request('/v1/today');

    closeExpiredWindows(harness.db, at('14:00'));
    expect(closeExpiredWindows(harness.db, at('14:00'))).toBe(0);
  });
});

describe('closing a habit with a ceiling', () => {
  const coffeeProfile = {
    timezone: TZ,
    day_start: '04:00',
    habits: [
      {
        key: 'late-coffee',
        name: 'No coffee after 16:00',
        type: 'limit' as const,
        unit: 'cups',
        step_value: 1,
        schedule: { kind: 'limit' as const, max_value: 0, window: 'day' as const },
      },
    ],
    tags: [],
  };

  it('treats staying under the ceiling as success, not as a miss', async () => {
    const harness = createHarness({ now: at('08:00'), profile: coffeeProfile });
    await harness.request('/v1/today');

    // Reaching the end of the day without exceeding the limit is the whole
    // point. Closing it as `missed` would destroy the streak of every habit
    // someone is trying to reduce.
    closeExpiredWindows(harness.db, on('2026-07-29', '12:00'));

    const closed = harness.db.select().from(windows).all();
    expect(closed[0]?.status).toBe('satisfied');
  });

  it('marks the day missed once the ceiling is exceeded', async () => {
    const harness = createHarness({ now: at('08:00'), profile: coffeeProfile });
    await harness.post('/v1/events', {
      client_event_id: nextClientEventId(),
      habit_key: 'late-coffee',
      source: 'manual',
    });

    closeExpiredWindows(harness.db, on('2026-07-29', '12:00'));

    const closed = harness.db.select().from(windows).all();
    expect(closed[0]?.status).toBe('missed');
  });
});

describe('weekly quota nudges', () => {
  const gymHarness = (now: number) => createHarness({ now, profile: gymProfile });

  it('nudges at the preferred time, not on every tick', async () => {
    const harness = gymHarness(on(MONDAY, '09:00'));

    expect((await tick(harness, on(MONDAY, '09:00'))).sent).toBe(0);
    expect((await tick(harness, on(MONDAY, '18:00'))).sent).toBe(1);

    const [reminder] = sentReminders(harness);
    expect(reminder?.reason).toBe('quota_pace');
  });

  it('spaces nudges out while the week still has room', async () => {
    const harness = gymHarness(on(MONDAY, '18:00'));
    await tick(harness, on(MONDAY, '18:00'));

    // Relaxed pace is every three days, so tomorrow is too soon.
    expect((await tick(harness, on(TUESDAY, '18:00'))).sent).toBe(0);
  });

  it('turns urgent when every remaining day is needed', async () => {
    const harness = gymHarness(on(FRIDAY, '18:00'));

    // Friday with nothing logged: three sessions owed, three days left.
    expect((await tick(harness, on(FRIDAY, '18:00'))).sent).toBe(1);
    expect(sentReminders(harness)[0]?.urgency).toBe('high');
  });

  it('accumulates sessions across the week and then goes quiet', async () => {
    const harness = gymHarness(on(MONDAY, '19:00'));

    for (let session = 0; session < 3; session += 1) {
      const response = await harness.post('/v1/events', {
        client_event_id: nextClientEventId(),
        tag_id: harness.tagFor('gym'),
        source: 'manual',
      });
      expect(response.status).toBe(201);
    }

    const today = (await (await harness.request('/v1/today')).json()) as {
      habits: { message: string; progress: { done: number } }[];
    };
    expect(today.habits[0]?.progress.done).toBe(3);
    expect(today.habits[0]?.message).toBe('3 of 3 this week · done 🎉');

    expect((await tick(harness, on(FRIDAY, '18:00'))).sent).toBe(0);
  });

  it('reports days left rather than a shortfall', async () => {
    const harness = gymHarness(on(FRIDAY, '12:00'));
    await harness.post('/v1/events', {
      client_event_id: nextClientEventId(),
      tag_id: harness.tagFor('gym'),
      source: 'manual',
    });

    const today = (await (await harness.request('/v1/today')).json()) as {
      habits: { message: string }[];
    };
    expect(today.habits[0]?.message).toBe('1 of 3 this week · 3 days left');
  });
});

describe('notification payload', () => {
  it('carries everything an action button needs to log without opening the app', () => {
    const payload = buildReminderPayload(
      {
        habit_key: 'hydration',
        window_id: 'window-1',
        reason: 'overdue',
        urgency: 'high',
        offset_minutes: 15,
        suggested_value: 500,
      },
      {
        id: 'habit-1',
        key: 'hydration',
        name: 'Hydration',
        icon: '💧',
        unit: 'ml',
      } as never,
      '500 ml of 2.5 L · 1 L behind',
    );

    expect(payload.title).toBe('💧 Hydration');
    expect(payload.body).toBe('500 ml of 2.5 L · 1 L behind');
    expect(payload.data.suggested_value).toBe(500);
    expect(payload.data.deep_link).toBe('nfctags://log?habit=hydration&window=window-1&value=500');
    expect(payload.collapse_key).toBe('window:window-1');
    expect(payload.priority).toBe('high');
  });
});
