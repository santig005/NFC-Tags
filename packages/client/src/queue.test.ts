import { describe, expect, it } from 'vitest';
import { FakeServer } from './__fixtures__/server.js';
import { ApiClient } from './api.js';
import { EventQueue } from './queue.js';
import { InMemoryQueueStorage } from './storage.js';

/** Frozen, and advanced explicitly — the same discipline the engine follows. */
function harness(options: { offline?: boolean } = {}) {
  const server = new FakeServer({ offline: options.offline ?? false });
  const storage = new InMemoryQueueStorage();

  let clock = 1_800_000_000_000;
  let counter = 0;

  const queue = new EventQueue({
    api: new ApiClient({
      baseUrl: 'https://example.test/',
      token: 'test-token',
      fetch: server.fetch,
    }),
    storage,
    now: () => clock,
    newId: () => `evt-${String((counter += 1)).padStart(4, '0')}`,
    backoff: { baseMs: 1000, ceilingMs: 60_000 },
  });

  return {
    server,
    storage,
    queue,
    advance: (ms: number) => {
      clock += ms;
    },
    at: () => clock,
  };
}

describe('a tap with connectivity', () => {
  it('reaches the server and comes back displayable', async () => {
    const h = harness();
    const result = await h.queue.tap({ tag_id: 'k3n9fj2mq7x1' });

    expect(result.status).toBe('synced');
    if (result.status !== 'synced') throw new Error('unreachable');
    expect(result.response.message).toBe('recorded');
    expect(await h.queue.pendingCount()).toBe(0);
  });

  it('is stored before it is sent', async () => {
    // The Android case: an invisible activity may be killed microseconds after
    // finish(), so anything that existed only in memory dies with it.
    const h = harness();
    await h.queue.tap({ tag_id: 'k3n9fj2mq7x1' });

    const stored = await h.storage.all();
    expect(stored).toHaveLength(1);
    expect(stored[0]?.status).toBe('sent');
  });
});

describe('a tap with no connectivity', () => {
  it('is kept rather than lost, and does not throw', async () => {
    // The failure mode a Shortcuts automation has and this does not: the
    // request fails and the entry is gone forever.
    const h = harness({ offline: true });
    const result = await h.queue.tap({ tag_id: 'k3n9fj2mq7x1' });

    expect(result.status).toBe('queued');
    expect(await h.queue.pendingCount()).toBe(1);
    expect(h.server.appliedCount).toBe(0);
  });

  it('arrives once the network comes back', async () => {
    const h = harness({ offline: true });
    await h.queue.tap({ tag_id: 'tag-a' });
    await h.queue.tap({ tag_id: 'tag-b' });

    h.server.offline = false;
    h.advance(60_000);
    const drained = await h.queue.drain();

    expect(drained.sent).toBe(2);
    expect(h.server.appliedCount).toBe(2);
    expect(await h.queue.pendingCount()).toBe(0);
  });

  it('keeps the time of the tap, not the time it was sent', async () => {
    // Otherwise a day of offline taps would all land at the moment the phone
    // reconnected, and every window would be wrong.
    const h = harness({ offline: true });
    const tappedAt = h.at();
    await h.queue.tap({ tag_id: 'tag-a' });

    h.server.offline = false;
    h.advance(6 * 60 * 60 * 1000);
    await h.queue.drain();

    const sent = h.server.requests.at(-1)?.body as { events: { occurred_at: string }[] };
    expect(Date.parse(sent.events[0]!.occurred_at)).toBe(tappedAt);
  });

  it('sends oldest first', async () => {
    const h = harness({ offline: true });
    await h.queue.tap({ tag_id: 'first' });
    h.advance(1000);
    await h.queue.tap({ tag_id: 'second' });

    h.server.offline = false;
    h.advance(60_000);
    await h.queue.drain();

    expect(h.server.applied).toEqual(['evt-0001', 'evt-0002']);
  });
});

describe('retrying', () => {
  it('backs off instead of hammering', async () => {
    const h = harness({ offline: true });
    await h.queue.tap({ tag_id: 'tag-a' });

    // Still deferred: the retry is not due yet.
    h.server.offline = false;
    expect((await h.queue.drain()).sent).toBe(0);

    h.advance(1000);
    expect((await h.queue.drain()).sent).toBe(1);
  });

  it('widens the gap as failures pile up', async () => {
    const h = harness({ offline: true });
    await h.queue.tap({ tag_id: 'tag-a' });

    const deadlines: number[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const entry = (await h.storage.all())[0];
      deadlines.push((entry?.next_attempt_at ?? 0) - h.at());
      h.advance(60_000);
      await h.queue.drain();
    }

    expect(deadlines).toEqual([1000, 2000, 4000]);
  });

  it('reuses the idempotency key, so a lost reply cannot double count', async () => {
    // The genuinely ambiguous case: the request arrived, the server recorded
    // it, and the reply was lost on the way back. Retrying is the only option,
    // and the key is what makes it safe.
    const h = harness();
    h.server.failWith = 503;
    await h.queue.tap({ tag_id: 'tag-a' });

    h.server.failWith = null;
    h.advance(60_000);
    await h.queue.drain();
    h.advance(60_000);
    await h.queue.drain();

    expect(h.server.appliedCount).toBe(1);
    const keys = h.server.requests
      .filter((request) => request.path === '/v1/events/batch')
      .flatMap((request) => (request.body as { events: { client_event_id: string }[] }).events)
      .map((event) => event.client_event_id);
    expect(new Set(keys).size).toBe(1);
  });

  it('stops retrying eventually rather than draining the battery', async () => {
    const h = harness({ offline: true });
    const queue = new EventQueue({
      api: new ApiClient({
        baseUrl: 'https://example.test',
        token: 't',
        fetch: h.server.fetch,
      }),
      storage: h.storage,
      now: h.at,
      newId: () => 'evt-fixed',
      backoff: { baseMs: 0 },
      maxAttempts: 3,
    });

    await queue.tap({ tag_id: 'tag-a' });
    await queue.drain();
    await queue.drain();

    // `stalled`, not `rejected`. The distinction is the whole point: the server
    // never refused this, it was never reachable — so the tap is still true and
    // has to stay resumable. Writing `rejected` here is what lost five real taps
    // on the first device this ran on: they counted locally, the drain never
    // looked at them again, and nothing said so.
    const entry = (await h.storage.all())[0];
    expect(entry?.status).toBe('stalled');
    // Kept on the device, marked, rather than silently dropped.
    expect(entry?.last_error).toContain('stopped retrying');
  });

  it('puts a stalled entry back when there is reason to think the outage ended', async () => {
    const h = harness({ offline: true });
    const queue = new EventQueue({
      api: new ApiClient({ baseUrl: 'https://example.test', token: 't', fetch: h.server.fetch }),
      storage: h.storage,
      now: h.at,
      newId: () => 'evt-fixed',
      backoff: { baseMs: 0 },
      maxAttempts: 3,
    });

    await queue.tap({ tag_id: 'tag-a' });
    await queue.drain();
    await queue.drain();
    expect(await queue.stalledCount()).toBe(1);

    // The laptop woke up.
    h.server.offline = false;
    expect(await queue.resume()).toBe(1);

    const drained = await queue.drain();
    expect(drained.sent).toBe(1);
    expect(await queue.stalledCount()).toBe(0);
  });

  it('does nothing on its own for an entry the ladder is still holding', async () => {
    const h = harness({ offline: true });
    await h.queue.tap({ tag_id: 'tag-a' });
    await h.queue.drain();

    // The server came back, and the queue has no way to know.
    h.server.offline = false;

    // This is the shape of the complaint: a drain finds nothing due, so it
    // sends nothing and reports nothing, and the entry is still there.
    expect((await h.queue.drain()).sent).toBe(0);
    expect(await h.queue.pendingCount()).toBe(1);
  });

  it('brings the retry forward when a person asks for one', async () => {
    const h = harness({ offline: true });
    await h.queue.tap({ tag_id: 'tag-a' });
    await h.queue.drain();

    h.server.offline = false;

    expect(await h.queue.retryNow()).toBe(1);
    expect((await h.queue.drain()).sent).toBe(1);
    expect(await h.queue.pendingCount()).toBe(0);
  });

  it('leaves alone an entry whose wait is already over', async () => {
    // The count is what a screen would report, so it has to mean "brought
    // forward" rather than "looked at".
    const h = harness({ offline: true });
    await h.queue.tap({ tag_id: 'tag-a' });
    h.advance(120_000);

    expect(await h.queue.retryNow()).toBe(0);
  });
});

describe('what must not be retried', () => {
  it('stops on a request the server will never accept', async () => {
    const h = harness();
    h.server.failWith = 422;

    // Reported as rejected rather than queued: telling the user it will sync
    // later would be a promise that never resolves.
    const result = await h.queue.tap({ tag_id: 'tag-a' });
    expect(result.status).toBe('rejected');

    // `rejected` here and nowhere else: the server answered, and answered no.
    // Sending it again unchanged cannot produce a different reply, which is what
    // separates this from an entry the server was simply never reachable for.
    const entry = (await h.storage.all())[0];
    expect(entry?.status).toBe('rejected');

    h.server.failWith = null;
    h.advance(60_000);
    expect((await h.queue.drain()).sent).toBe(0);
  });

  it('retries a rate limit, which is about now rather than the request', async () => {
    const h = harness();
    h.server.failWith = 429;
    await h.queue.tap({ tag_id: 'tag-a' });

    expect((await h.storage.all())[0]?.status).toBe('pending');

    h.server.failWith = null;
    h.advance(60_000);
    expect((await h.queue.drain()).sent).toBe(1);
  });

  it('says an unbound sticker needs assigning rather than promising to retry', async () => {
    // This is the onboarding path: the answer opens "assign this tag", so
    // reporting it as pending sync would strand the user waiting.
    const h = harness();
    h.server.unboundTags.add('orphan-tag');

    const result = await h.queue.tap({ tag_id: 'orphan-tag' });

    expect(result.status).toBe('rejected');
    if (result.status !== 'rejected') throw new Error('unreachable');
    expect(result.http_status).toBe(404);
    expect(await h.queue.pendingCount()).toBe(0);
  });

  it('counts a duplicate as success, because the server already has it', async () => {
    // The lost-reply case from the server's side: it recorded the tap, the
    // phone never heard back, and the retry must settle rather than pile up.
    const h = harness({ offline: true });
    await h.queue.tap({ tag_id: 'tag-a' });

    h.server.applied.push('evt-0001');
    h.server.offline = false;
    h.advance(60_000);

    expect((await h.queue.drain()).sent).toBe(1);
    expect(h.server.appliedCount).toBe(1);
    expect(await h.queue.pendingCount()).toBe(0);
  });
});

describe('draining', () => {
  it('does not run twice at once', async () => {
    const h = harness({ offline: true });
    await h.queue.tap({ tag_id: 'tag-a' });

    h.server.offline = false;
    h.advance(60_000);
    const [first, second] = await Promise.all([h.queue.drain(), h.queue.drain()]);

    expect(first.sent + second.sent).toBe(1);
    expect(h.server.appliedCount).toBe(1);
  });

  it('costs nothing when there is nothing to send', async () => {
    const h = harness();
    const drained = await h.queue.drain();

    expect(drained).toMatchObject({ sent: 0, rejected: 0, remaining: 0 });
    expect(h.server.requests).toHaveLength(0);
  });

  it('drops what is safely sent but keeps what failed', async () => {
    const h = harness();
    await h.queue.tap({ tag_id: 'tag-a' });

    h.server.failWith = 422;
    await h.queue.tap({ tag_id: 'tag-b' });

    h.advance(48 * 60 * 60 * 1000);
    await h.queue.prune(24 * 60 * 60 * 1000);

    const remaining = await h.storage.all();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.status).toBe('rejected');
  });
});
