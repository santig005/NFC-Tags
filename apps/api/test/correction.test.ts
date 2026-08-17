/**
 * Editing a day the server would otherwise refuse.
 *
 * Two separate changes meet here, and keeping them apart is the point of the
 * file. The **envelope** is a person saying "I mean this day", and it waives the
 * backfill horizon in exchange for three limits that still hold. The **source
 * waiver** is the server no longer vetoing a tap a device's own engine already
 * counted — no envelope, no marks, nothing recorded about it.
 *
 * `events.test.ts` is the other half of the proof: it passes unchanged, which is
 * what says the ordinary path was not touched.
 */

import type { EventListResponse, ExportResponse, LogEventResponse } from '@nfc-tags/schemas';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { events, habits, users, windows } from '../src/db/schema.js';
import { closeExpiredWindows } from '../src/services/scheduler.js';
import { ensureWindows } from '../src/services/windows.js';
import { at, createHarness, nextClientEventId } from './helpers.js';

type Harness = ReturnType<typeof createHarness>;

const HOUR = 60 * 60 * 1000;
const NOW = at('08:00');

/** Forty hours back: past the 36-hour horizon, and on its own local date. */
const LATE = NOW - 40 * HOUR;
const LATE_DATE = '2026-07-26';
const TODAY = '2026-07-28';

/** Habits that existed a week before the day being corrected. */
const harness = (): Harness => createHarness({ now: NOW, seededAt: NOW - 7 * 24 * HOUR });

function envelope(overrides: { for_date?: string; entered_at?: string } = {}) {
  return {
    for_date: LATE_DATE,
    entered_at: new Date(NOW).toISOString(),
    ...overrides,
  };
}

function correction(overrides: Record<string, unknown> = {}) {
  return {
    client_event_id: nextClientEventId(),
    habit_key: 'hydration',
    source: 'manual',
    occurred_at: new Date(LATE).toISOString(),
    correction: envelope(),
    ...overrides,
  };
}

async function payload(response: Response): Promise<LogEventResponse> {
  return (await response.json()) as LogEventResponse;
}

/**
 * The day as it was actually lived: windows materialised while it was running,
 * and closed unfilled once it ended. Nothing else can produce a `missed` row for
 * a past date, and a correction that lands on a freshly generated `pending` day
 * would prove nothing about reviving one.
 */
function livedAndMissed(h: Harness, localDate: string): void {
  const user = h.db.select().from(users).all()[0];
  const habit = h.db.select().from(habits).where(eq(habits.key, 'hydration')).get();
  if (!user || !habit) throw new Error('harness seeded nothing');

  ensureWindows(h.db, user, habit, localDate);
  closeExpiredWindows(h.db, NOW);
}

function windowsOn(h: Harness, localDate: string) {
  return h.db
    .select()
    .from(windows)
    .where(eq(windows.localDate, localDate))
    .orderBy(windows.idx)
    .all();
}

describe('the backfill horizon, without an envelope', () => {
  it('still refuses a stale entry from a source with no engine behind it', async () => {
    // `api` is what a browser, a curl or a replayed request reaches. There the
    // horizon is doing the job it was written for, so it stays.
    const response = await harness().post('/v1/events', {
      client_event_id: nextClientEventId(),
      habit_key: 'hydration',
      source: 'api',
      occurred_at: new Date(LATE).toISOString(),
    });

    expect(response.status).toBe(422);
    expect((await payload(response)).reason).toBe('backfill_too_old');
  });

  it('keeps it for a shortcut too, which is the other thing a replay can be', async () => {
    const response = await harness().post('/v1/events', {
      client_event_id: nextClientEventId(),
      habit_key: 'hydration',
      source: 'shortcut',
      occurred_at: new Date(LATE).toISOString(),
    });

    expect(response.status).toBe(422);
  });

  it('accepts one that drained late from a device spool', async () => {
    // The laptop asleep over a weekend. The phone's engine counted this tap when
    // it happened; refusing it here would leave the two permanently apart, with
    // the queue entry marked `rejected` and nothing on screen saying so.
    for (const source of ['nfc', 'widget', 'notification', 'manual'] as const) {
      const response = await harness().post('/v1/events', {
        client_event_id: nextClientEventId(),
        habit_key: 'hydration',
        source,
        occurred_at: new Date(LATE).toISOString(),
      });

      expect(response.status).toBe(201);
    }
  });

  it('records nothing about it: a stale tap is not a correction', async () => {
    const h = harness();
    const clientEventId = nextClientEventId();
    await h.post('/v1/events', {
      client_event_id: clientEventId,
      habit_key: 'hydration',
      source: 'nfc',
      occurred_at: new Date(LATE).toISOString(),
    });

    const row = h.db.select().from(events).where(eq(events.clientEventId, clientEventId)).get();
    expect(row?.correctedFor).toBeNull();
    expect(row?.enteredAt).toBeNull();
  });
});

describe('a deliberate edit', () => {
  it('revives a window that was missed on the day', async () => {
    const h = harness();
    livedAndMissed(h, LATE_DATE);
    expect(windowsOn(h, LATE_DATE).every((window) => window.status === 'missed')).toBe(true);

    const response = await h.post('/v1/events', correction());
    expect(response.status).toBe(201);
    expect((await payload(response)).status).toBe('applied');

    const after = windowsOn(h, LATE_DATE);
    expect(after[0]?.status).toBe('satisfied');
    // Dated to the day it belongs to, not to the moment the edit was made.
    expect(after[0]?.satisfiedAt).toBe(LATE);
    expect(after.slice(1).every((window) => window.status === 'missed')).toBe(true);
  });

  it('leaves both marks on the row, permanently', async () => {
    const h = harness();
    const clientEventId = nextClientEventId();
    await h.post('/v1/events', correction({ client_event_id: clientEventId }));

    const row = h.db.select().from(events).where(eq(events.clientEventId, clientEventId)).get();
    expect(row?.correctedFor).toBe(LATE_DATE);
    expect(row?.enteredAt).toBe(NOW);
    // `received_at` is the drain time and would have been the wrong answer for
    // an edit made offline. `entered_at` is when the assertion was made.
    expect(row?.receivedAt).toBe(NOW);
  });

  it('refuses a for_date the server does not agree with', async () => {
    // One day off is the shape a timezone disagreement takes. Loud, not silent:
    // without this the edit lands on a day nobody asked to change.
    const h = harness();
    const response = await h.post(
      '/v1/events',
      correction({ correction: envelope({ for_date: '2026-07-25' }) }),
    );

    expect(response.status).toBe(422);
    expect((await payload(response)).reason).toBe('correction_date_mismatch');
  });

  it('refuses a day before the habit existed', async () => {
    // The phone already refuses this. Without the same rule here, the day would
    // count on the server and not on the phone, and nothing would ever heal it.
    const h = harness();
    const before = NOW - 30 * 24 * HOUR;
    const response = await h.post(
      '/v1/events',
      correction({
        occurred_at: new Date(before).toISOString(),
        correction: envelope({ for_date: '2026-06-28' }),
      }),
    );

    expect(response.status).toBe(422);
    expect((await payload(response)).reason).toBe('correction_before_habit');
  });

  it('refuses tomorrow', async () => {
    // The one limit that is not about trust: a window that has not opened cannot
    // have been filled, and a future entry would cancel reminders before the day
    // it belongs to has begun.
    const h = harness();
    const response = await h.post(
      '/v1/events',
      correction({
        occurred_at: new Date(NOW + 28 * HOUR).toISOString(),
        correction: envelope({ for_date: '2026-07-29' }),
      }),
    );

    expect(response.status).toBe(422);
    expect((await payload(response)).reason).toBe('correction_future_date');
  });

  it('accepts an edit to today, which is the ordinary case seen from here', async () => {
    const h = harness();
    const response = await h.post(
      '/v1/events',
      correction({
        occurred_at: new Date(NOW - HOUR).toISOString(),
        correction: envelope({ for_date: TODAY }),
      }),
    );

    expect(response.status).toBe(201);
  });

  it('carries the marks out through the export', async () => {
    const h = harness();
    const clientEventId = nextClientEventId();
    await h.post('/v1/events', correction({ client_event_id: clientEventId }));

    const snapshot = (await (await h.request('/v1/export')).json()) as ExportResponse;
    const entry = snapshot.events.find((event) => event.client_event_id === clientEventId);

    // A restore that dropped these would launder a reconstruction into an
    // observation, and the export is where nobody would notice.
    expect(entry?.corrected_for).toBe(LATE_DATE);
    expect(entry?.entered_at).toBe(new Date(NOW).toISOString());
  });

  it('carries them into the list a day is edited from', async () => {
    const h = harness();
    const clientEventId = nextClientEventId();
    await h.post('/v1/events', correction({ client_event_id: clientEventId }));

    const list = (await (
      await h.request(`/v1/events?date=${LATE_DATE}&habit=hydration`)
    ).json()) as EventListResponse;
    const entry = list.entries.find((candidate) => candidate.client_event_id === clientEventId);

    expect(entry?.corrected_for).toBe(LATE_DATE);
    expect(entry?.entered_at).toBe(new Date(NOW).toISOString());
  });

  it('leaves an ordinary tap unmarked in the same list', async () => {
    const h = harness();
    const clientEventId = nextClientEventId();
    await h.post('/v1/events', {
      client_event_id: clientEventId,
      habit_key: 'hydration',
      source: 'manual',
    });

    const list = (await (
      await h.request('/v1/events?habit=hydration')
    ).json()) as EventListResponse;
    const entry = list.entries.find((candidate) => candidate.client_event_id === clientEventId);

    expect(entry?.corrected_for).toBeNull();
    expect(entry?.entered_at).toBeNull();
  });
});
