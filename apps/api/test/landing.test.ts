import { describe, it, expect } from 'vitest';
import type { LogEventResponse } from '@nfc-tags/schemas';
import { events, windows } from '../src/db/schema.js';
import { SESSION_COOKIE } from '../src/session.js';
import { at, createHarness, nextClientEventId } from './helpers.js';

type Harness = ReturnType<typeof createHarness>;

/**
 * The landing authenticates by cookie, so these go through `app.request`
 * directly rather than the harness helper, which attaches a bearer token.
 */
function get(harness: Harness, path: string, cookie?: string): Promise<Response> {
  return Promise.resolve(
    harness.app.request(path, { headers: cookie ? { cookie } : {} }),
  );
}

function post(
  harness: Harness,
  path: string,
  body: unknown,
  init: { cookie?: string; origin?: string } = {},
): Promise<Response> {
  return Promise.resolve(
    harness.app.request(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(init.cookie ? { cookie: init.cookie } : {}),
        ...(init.origin ? { origin: init.origin } : {}),
      },
      body: JSON.stringify(body),
    }),
  );
}

/** Pairs a browser the way a person would: open the link once. */
async function pair(harness: Harness): Promise<string> {
  const response = await get(harness, `/pair?token=${harness.token}`);
  const header = response.headers.get('set-cookie');
  if (!header) throw new Error('pairing issued no cookie');
  return header.split(';')[0] ?? '';
}

describe('pairing', () => {
  it('exchanges a device token for a session cookie', async () => {
    const harness = createHarness({ now: at('08:00') });
    const response = await get(harness, `/pair?token=${harness.token}`);

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/pair/done');

    const cookie = response.headers.get('set-cookie') ?? '';
    expect(cookie).toContain(`${SESSION_COOKIE}=`);
    // HttpOnly keeps it away from any script; Lax is what lets it ride the
    // navigation from the tag without ever riding a cross-site POST.
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
  });

  it('refuses a token that belongs to no device', async () => {
    const harness = createHarness({ now: at('08:00') });
    const response = await get(harness, '/pair?token=not-a-real-token');

    expect(response.status).toBe(401);
    expect(response.headers.get('set-cookie')).toBeNull();
  });
});

describe('GET /t/:tag_id', () => {
  it('never logs anything', async () => {
    // The whole reason the page posts instead of the GET recording directly:
    // browsers prerender, chat apps scan links, and refresh re-issues a GET.
    const harness = createHarness({ now: at('08:00') });
    const cookie = await pair(harness);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const response = await get(harness, `/t/${harness.tagFor('hydration')}`, cookie);
      expect(response.status).toBe(200);
    }

    expect(harness.db.select().from(events).all()).toHaveLength(0);
    expect(harness.db.select().from(windows).all()).toHaveLength(0);
  });

  it('asks whose tag it is when the browser is not paired', async () => {
    const harness = createHarness({ now: at('08:00') });
    const response = await get(harness, `/t/${harness.tagFor('hydration')}`);

    expect(response.status).toBe(200);
    expect(await response.text()).toContain('Whose tag is this?');
  });

  it('serves a page that logs on load once paired', async () => {
    const harness = createHarness({ now: at('08:00') });
    const cookie = await pair(harness);

    const body = await (await get(harness, `/t/${harness.tagFor('hydration')}`, cookie)).text();

    expect(body).toContain('/log');
    // Self-contained: a page that needs a CDN to confirm a glass of water is a
    // page that fails on a bad connection at night.
    expect(body).not.toMatch(/<(script|link)[^>]+(src|href)=/);
  });

  it('reports a sticker that means nothing to this account', async () => {
    const harness = createHarness({ now: at('08:00') });
    const cookie = await pair(harness);

    const response = await get(harness, '/t/unboundtag99', cookie);

    expect(response.status).toBe(404);
    expect(await response.text()).toContain('Not assigned yet');
  });
});

describe('POST /t/:tag_id/log', () => {
  it('records the tap and answers with something displayable', async () => {
    const harness = createHarness({ now: at('08:00') });
    const cookie = await pair(harness);

    const response = await post(
      harness,
      `/t/${harness.tagFor('hydration')}/log`,
      { client_event_id: nextClientEventId() },
      { cookie },
    );

    expect(response.status).toBe(201);
    const body = (await response.json()) as LogEventResponse;
    expect(body.status).toBe('applied');
    expect(body.habit?.key).toBe('hydration');
    expect(body.progress?.done).toBe(500);
    expect(body.message).toBe('500 ml of 2.5 L · on track');

    expect(harness.db.select().from(events).all()).toHaveLength(1);
  });

  it('refuses to log without a session', async () => {
    const harness = createHarness({ now: at('08:00') });

    const response = await post(harness, `/t/${harness.tagFor('hydration')}/log`, {
      client_event_id: nextClientEventId(),
    });

    expect(response.status).toBe(401);
    expect(harness.db.select().from(events).all()).toHaveLength(0);
  });

  it('refuses a cross-origin post', async () => {
    const harness = createHarness({ now: at('08:00') });
    const cookie = await pair(harness);

    const response = await post(
      harness,
      `/t/${harness.tagFor('hydration')}/log`,
      { client_event_id: nextClientEventId() },
      { cookie, origin: 'https://somewhere-else.example' },
    );

    expect(response.status).toBe(403);
    expect(harness.db.select().from(events).all()).toHaveLength(0);
  });

  it('collapses a retry that reuses its key', async () => {
    const harness = createHarness({ now: at('08:00') });
    const cookie = await pair(harness);
    const key = nextClientEventId();
    const path = `/t/${harness.tagFor('hydration')}/log`;

    const first = await post(harness, path, { client_event_id: key }, { cookie });
    const second = await post(harness, path, { client_event_id: key }, { cookie });

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(((await second.json()) as LogEventResponse).status).toBe('duplicate');
    expect(harness.db.select().from(events).all()).toHaveLength(1);
  });

  it('collapses a refresh inside the habit dedupe window', async () => {
    // A new key each time, which is what a reloaded page produces. `source` is
    // `nfc`, so the engine treats it as a bounced read of the same tap.
    const harness = createHarness({ now: at('08:00') });
    const cookie = await pair(harness);
    const path = `/t/${harness.tagFor('hydration')}/log`;

    await post(harness, path, { client_event_id: nextClientEventId() }, { cookie });
    const again = await post(harness, path, { client_event_id: nextClientEventId() }, { cookie });

    expect(((await again.json()) as LogEventResponse).status).toBe('duplicate');
    expect(harness.db.select().from(events).all()).toHaveLength(1);
  });

  it('rejects a body with no idempotency key', async () => {
    const harness = createHarness({ now: at('08:00') });
    const cookie = await pair(harness);

    const response = await post(harness, `/t/${harness.tagFor('hydration')}/log`, {}, { cookie });
    expect(response.status).toBe(400);
  });

  it('reports an unbound tag rather than logging it somewhere', async () => {
    const harness = createHarness({ now: at('08:00') });
    const cookie = await pair(harness);

    const response = await post(
      harness,
      '/t/unboundtag99/log',
      { client_event_id: nextClientEventId() },
      { cookie },
    );

    expect(response.status).toBe(404);
    expect(((await response.json()) as LogEventResponse).status).toBe('unbound');
  });
});
