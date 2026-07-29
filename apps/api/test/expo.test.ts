import { describe, it, expect } from 'vitest';
import { eq } from 'drizzle-orm';
import { devices } from '../src/db/schema.js';
import { createExpoTransport } from '../src/notifications/expo.js';
import { buildReminderPayload } from '../src/notifications/payload.js';
import { habits } from '../src/db/schema.js';
import { at, createHarness } from './helpers.js';

type Harness = ReturnType<typeof createHarness>;

interface SentRequest {
  url: string;
  headers: Record<string, string>;
  messages: Record<string, unknown>[];
}

/** Stands in for Expo, recording what it was asked to send. */
function fakeExpo(reply: unknown, status = 200) {
  const sent: SentRequest[] = [];

  const fetch = (async (url: string, init: RequestInit) => {
    sent.push({
      url: String(url),
      headers: (init.headers ?? {}) as Record<string, string>,
      messages: JSON.parse(String(init.body)) as Record<string, unknown>[],
    });

    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(reply),
    };
  }) as unknown as typeof globalThis.fetch;

  return { fetch, sent };
}

function payloadFor(harness: Harness) {
  const habit = harness.db.select().from(habits).where(eq(habits.key, 'hydration')).get();
  if (!habit) throw new Error('no habit');

  return buildReminderPayload(
    {
      habit_key: 'hydration',
      window_id: 'window-1',
      suggested_value: 500,
      reason: 'behind',
      urgency: 'high',
    } as never,
    habit,
    '500 ml of 2.5 L · one serving behind',
  );
}

function deviceRows(harness: Harness) {
  return harness.db.select().from(devices).all();
}

/** Gives the seeded device a push token, the way `PATCH /v1/devices/me` does. */
function withPushToken(harness: Harness, token: string) {
  harness.db.update(devices).set({ pushToken: token }).run();
  return deviceRows(harness);
}

describe('sending', () => {
  it('posts a message shaped the way Expo documents', async () => {
    const harness = createHarness({ now: at('08:00') });
    const expo = fakeExpo({ data: [{ status: 'ok', id: 'ticket-1' }] });
    const transport = createExpoTransport({ db: harness.db, fetch: expo.fetch });

    const result = await transport.send(payloadFor(harness), withPushToken(harness, 'ExponentPushToken[abc]'));

    expect(result.delivered).toBe(true);
    expect(expo.sent[0]?.url).toBe('https://exp.host/--/api/v2/push/send');

    const message = expo.sent[0]?.messages[0];
    expect(message).toMatchObject({
      to: 'ExponentPushToken[abc]',
      priority: 'high',
      // Expo's spelling of the collapse key: a second push for the same window
      // replaces the first rather than stacking beside it.
      collapseId: 'window:window-1',
      categoryId: 'HABIT_REMINDER',
      channelId: 'habit-reminders',
    });
    expect(message?.['data']).toMatchObject({ habit_key: 'hydration', window_id: 'window-1' });
  });

  it('gives a reminder a shelf life', async () => {
    // A hydration nudge surfacing three hours late is noise, and noise is what
    // gets this class of app uninstalled.
    const harness = createHarness({ now: at('08:00') });
    const expo = fakeExpo({ data: [{ status: 'ok', id: 't' }] });
    const transport = createExpoTransport({ db: harness.db, fetch: expo.fetch, ttlSeconds: 900 });

    await transport.send(payloadFor(harness), withPushToken(harness, 'ExponentPushToken[abc]'));

    expect(expo.sent[0]?.messages[0]?.['ttl']).toBe(900);
  });

  it('sends the access token only when there is one', async () => {
    const harness = createHarness({ now: at('08:00') });
    const withoutToken = fakeExpo({ data: [{ status: 'ok', id: 't' }] });
    const devicesWithPush = withPushToken(harness, 'ExponentPushToken[abc]');

    await createExpoTransport({ db: harness.db, fetch: withoutToken.fetch }).send(
      payloadFor(harness),
      devicesWithPush,
    );
    expect(withoutToken.sent[0]?.headers['authorization']).toBeUndefined();

    const withToken = fakeExpo({ data: [{ status: 'ok', id: 't' }] });
    await createExpoTransport({
      db: harness.db,
      fetch: withToken.fetch,
      accessToken: 'secret-token',
    }).send(payloadFor(harness), devicesWithPush);
    expect(withToken.sent[0]?.headers['authorization']).toBe('Bearer secret-token');
  });

  it('does not call Expo when nothing can receive a push', async () => {
    const harness = createHarness({ now: at('08:00') });
    const expo = fakeExpo({ data: [] });
    const transport = createExpoTransport({ db: harness.db, fetch: expo.fetch });

    const result = await transport.send(payloadFor(harness), deviceRows(harness));

    expect(result).toMatchObject({ delivered: false, detail: 'no push tokens registered' });
    expect(expo.sent).toHaveLength(0);
  });

  it('splits a batch larger than Expo accepts', async () => {
    const harness = createHarness({ now: at('08:00') });
    const expo = fakeExpo({ data: Array.from({ length: 100 }, () => ({ status: 'ok', id: 't' })) });
    const transport = createExpoTransport({ db: harness.db, fetch: expo.fetch });

    const many = Array.from({ length: 150 }, (_, index) => ({
      ...deviceRows(harness)[0]!,
      id: `device-${index}`,
      pushToken: `ExponentPushToken[${index}]`,
    }));

    await transport.send(payloadFor(harness), many);

    expect(expo.sent).toHaveLength(2);
    expect(expo.sent[0]?.messages).toHaveLength(100);
    expect(expo.sent[1]?.messages).toHaveLength(50);
  });
});

describe('when a device stops being reachable', () => {
  it('clears the dead token instead of pushing to it forever', async () => {
    // Left alone, the row keeps being pushed to, and every reminder reports
    // itself delivered while nobody receives anything.
    const harness = createHarness({ now: at('08:00') });
    const expo = fakeExpo({
      data: [
        {
          status: 'error',
          message: 'device not registered',
          details: { error: 'DeviceNotRegistered' },
        },
      ],
    });
    const transport = createExpoTransport({ db: harness.db, fetch: expo.fetch });

    const result = await transport.send(
      payloadFor(harness),
      withPushToken(harness, 'ExponentPushToken[gone]'),
    );

    expect(result.delivered).toBe(false);
    expect(deviceRows(harness)[0]?.pushToken).toBeNull();
  });

  it('keeps the token for an error that is not about the device', async () => {
    // A rate limit is about now, not about this phone.
    const harness = createHarness({ now: at('08:00') });
    const expo = fakeExpo({
      data: [{ status: 'error', message: 'too fast', details: { error: 'MessageRateExceeded' } }],
    });
    const transport = createExpoTransport({ db: harness.db, fetch: expo.fetch });

    await transport.send(payloadFor(harness), withPushToken(harness, 'ExponentPushToken[ok]'));

    expect(deviceRows(harness)[0]?.pushToken).toBe('ExponentPushToken[ok]');
  });
});

describe('when Expo itself misbehaves', () => {
  it('reports a failure rather than throwing into the scheduler', async () => {
    // A tick that throws would abandon every habit after this one.
    const harness = createHarness({ now: at('08:00') });
    const expo = fakeExpo({ error: 'upstream' }, 503);
    const transport = createExpoTransport({ db: harness.db, fetch: expo.fetch });

    const result = await transport.send(
      payloadFor(harness),
      withPushToken(harness, 'ExponentPushToken[abc]'),
    );

    expect(result.delivered).toBe(false);
    expect(result.detail).toContain('503');
  });

  it('survives a request that never completes', async () => {
    const harness = createHarness({ now: at('08:00') });
    const failing = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof globalThis.fetch;

    const result = await createExpoTransport({ db: harness.db, fetch: failing }).send(
      payloadFor(harness),
      withPushToken(harness, 'ExponentPushToken[abc]'),
    );

    expect(result.delivered).toBe(false);
  });

  it('reports a request-level rejection', async () => {
    const harness = createHarness({ now: at('08:00') });
    const expo = fakeExpo({ errors: [{ message: 'PUSH_TOO_MANY_NOTIFICATIONS' }] });

    const result = await createExpoTransport({ db: harness.db, fetch: expo.fetch }).send(
      payloadFor(harness),
      withPushToken(harness, 'ExponentPushToken[abc]'),
    );

    expect(result.delivered).toBe(false);
    expect(result.detail).toContain('PUSH_TOO_MANY_NOTIFICATIONS');
  });
});
