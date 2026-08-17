/**
 * The envelope's journey through the queue.
 *
 * The queue is the only thing standing between "a person asserted this on
 * Tuesday" and the request that eventually says so, and the gap between the two
 * can be days. Everything here is about surviving that gap: the envelope is
 * stored with the entry, it reaches the wire on the first attempt and on the
 * twelfth, and nothing the queue does on its own can invent one.
 *
 * `reverse` is here too, because it is the other half of the same feature — an
 * addition to a past day needs the envelope, a removal needs a delivery path,
 * and both were missing for the same reason (docs/editing-a-past-day.md §1, §3).
 */

import { describe, expect, it } from 'vitest';
import { FakeServer } from './__fixtures__/server.js';
import { ApiClient } from './api.js';
import { EventQueue } from './queue.js';
import { InMemoryQueueStorage, voidEntryId } from './storage.js';

const CORRECTION = { for_date: '2026-07-28', entered_at: '2026-08-04T10:12:33.000Z' };

function harness(options: { offline?: boolean } = {}) {
  const server = new FakeServer({ offline: options.offline ?? false });
  const storage = new InMemoryQueueStorage();

  let clock = 1_800_000_000_000;
  let counter = 0;

  const queue = new EventQueue({
    api: new ApiClient({ baseUrl: 'https://example.test/', token: 't', fetch: server.fetch }),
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
  };
}

/** The body of the last request that carried one, as the server saw it. */
function lastLogged(server: FakeServer): Record<string, unknown> | undefined {
  const request = [...server.requests].reverse().find((entry) => entry.path === '/v1/events');
  return request?.body as Record<string, unknown> | undefined;
}

describe('a correction on the wire', () => {
  it('reaches the server on the entry that carries it', async () => {
    const h = harness();

    await h.queue.tap({
      habit_key: 'hydration',
      value: 250,
      source: 'manual',
      occurred_at: Date.UTC(2026, 6, 28, 19, 0, 0),
      correction: CORRECTION,
    });

    expect(lastLogged(h.server)?.['correction']).toEqual(CORRECTION);
  });

  it('is absent from an ordinary tap', async () => {
    // The property the whole design rests on: no automatic path emits one, so
    // the field is not merely false or empty on a tap — it is not there.
    const h = harness();
    await h.queue.tap({ tag_id: 'k3n9fj2mq7x1' });

    expect(lastLogged(h.server)).not.toHaveProperty('correction');
  });

  it('survives the drain that finally delivers it', async () => {
    // The case that decides whether this is stored or rebuilt at send time: a
    // correction made with no connectivity has no first attempt that lands, so
    // if the envelope only existed on the way out of `tap` it would never be
    // sent at all.
    const h = harness({ offline: true });

    const result = await h.queue.tap({
      habit_key: 'hydration',
      value: 250,
      source: 'manual',
      occurred_at: Date.UTC(2026, 6, 28, 19, 0, 0),
      correction: CORRECTION,
    });
    expect(result.status).toBe('queued');

    h.server.offline = false;
    h.advance(3 * 24 * 60 * 60 * 1000);
    const drained = await h.queue.drain();

    expect(drained.sent).toBe(1);
    const batch = h.server.requests.find((entry) => entry.path === '/v1/events/batch');
    const events = (batch?.body as { events: Record<string, unknown>[] }).events;
    expect(events[0]?.['correction']).toEqual(CORRECTION);
    // And the timestamp is still the day being corrected, not the day it drained.
    expect(events[0]?.['occurred_at']).toBe('2026-07-28T19:00:00.000Z');
  });

  it('is kept on the stored entry, not just on the request', async () => {
    const h = harness({ offline: true });
    const result = await h.queue.tap({
      habit_key: 'hydration',
      source: 'manual',
      correction: CORRECTION,
    });

    const stored = await h.storage.find(result.client_event_id);
    expect(stored?.correction).toEqual(CORRECTION);
  });
});

describe('reversing an entry the queue never held', () => {
  it('queues the reversal instead of needing connectivity', async () => {
    // The day older than the prune horizon: the entry is on the server and gone
    // from here, which used to mean the undo required a reachable laptop.
    const h = harness();
    const tap = await h.queue.tap({ tag_id: 'k3n9fj2mq7x1' });
    await h.storage.update(tap.client_event_id, { status: 'sent' });
    h.advance(30 * 24 * 60 * 60 * 1000);
    await h.queue.prune(7 * 24 * 60 * 60 * 1000);
    expect(await h.storage.find(tap.client_event_id)).toBeUndefined();

    h.server.offline = true;
    const result = await h.queue.reverse(tap.client_event_id);
    expect(result.status).toBe('queued');
    expect(h.server.standingCount).toBe(1);

    h.server.offline = false;
    h.advance(60_000);
    const drained = await h.queue.drain();

    expect(drained.sent).toBe(1);
    expect(h.server.standingCount).toBe(0);
  });

  it('sends it straight away when the server is reachable', async () => {
    const h = harness();
    const tap = await h.queue.tap({ tag_id: 'k3n9fj2mq7x1' });
    await h.storage.update(tap.client_event_id, { status: 'sent' });
    await h.queue.prune(0);

    const result = await h.queue.reverse(tap.client_event_id);

    expect(result.status).toBe('undone');
    expect(h.server.voided).toEqual([tap.client_event_id]);
  });

  it('collapses a double press into one reversal', async () => {
    const h = harness({ offline: true });

    await h.queue.reverse('gone-from-here');
    await h.queue.reverse('gone-from-here');

    const entries = await h.storage.all();
    expect(entries.filter((entry) => entry.kind === 'void')).toHaveLength(1);
  });

  it('does not restart the backoff on a second press', async () => {
    // The id is derived from the target, so the second `append` is a no-op — and
    // the failure has to be recorded against what is already stored rather than
    // against a fresh entry, or pressing undo repeatedly would keep the delay at
    // its first value forever.
    const h = harness({ offline: true });

    await h.queue.reverse('gone-from-here');
    const first = await h.storage.find(voidEntryId('gone-from-here'));
    await h.queue.reverse('gone-from-here');
    const second = await h.storage.find(voidEntryId('gone-from-here'));

    expect(first?.attempts).toBe(1);
    expect(second?.attempts).toBe(2);
  });

  it('stops on a reversal the server permanently refuses', async () => {
    // 404: nothing there to reverse, and the same request cannot start
    // succeeding later. Marked rather than retried until the battery dies.
    const h = harness();

    const result = await h.queue.reverse('never-existed-anywhere');

    expect(result.status).toBe('rejected');
    expect(await h.queue.pendingCount()).toBe(0);
  });
});

describe('undo still prefers what it knows', () => {
  it('cancels an entry that never left the device rather than reversing it', async () => {
    // `reverse` is unconditional by design, so `undo` has to keep looking first:
    // sending a tap and then reversing it would record something that did not
    // happen, over a connection that may not exist for either half.
    const h = harness({ offline: true });
    const tap = await h.queue.tap({ tag_id: 'k3n9fj2mq7x1' });

    const result = await h.queue.undo(tap.client_event_id);

    expect(result.status).toBe('cancelled');
    expect((await h.storage.all()).filter((entry) => entry.kind === 'void')).toHaveLength(0);
  });
});

describe('holding entries behind a habit the server does not know', () => {
  it('leaves them queued rather than letting the server refuse them', async () => {
    // The failure this prevents: a habit created offline, entries logged against
    // it, and the drain running first. The server answers 422 for an unknown
    // habit, this queue treats a 422 as permanent, and the entries are gone for
    // good — silently, since nothing surfaces a rejected row.
    // Logged with no connectivity, so it is still waiting when the drain runs —
    // which is the only state a hold can act on.
    const h = harness({ offline: true });
    await h.queue.tap({ habit_key: 'stretch', source: 'manual', value: 1 });

    h.server.offline = false;
    h.advance(60_000);
    const drained = await h.queue.drain({ hold: new Set(['stretch']) });

    expect(drained.sent).toBe(0);
    expect(h.server.appliedCount).toBe(0);
    // Still pending, not rejected. It goes out on the sync after the habit does.
    expect(await h.queue.pendingCount()).toBe(1);
  });

  it('sends everything else in the same drain', async () => {
    // Holding is per habit, not a stop button: one habit waiting must not delay
    // every other tap on the phone.
    const h = harness({ offline: true });
    await h.queue.tap({ habit_key: 'stretch', source: 'manual', value: 1 });
    await h.queue.tap({ habit_key: 'hydration', source: 'manual', value: 500 });

    h.server.offline = false;
    h.advance(60_000);
    const drained = await h.queue.drain({ hold: new Set(['stretch']) });

    expect(drained.sent).toBe(1);
    expect(await h.queue.pendingCount()).toBe(1);
  });

  it('does not hold a tap addressed by sticker behind a habit key', async () => {
    // A tap by tag carries no habit key, so this set cannot speak about it. What
    // holds a sticker back is `holdTags`, below.
    const h = harness({ offline: true });
    await h.queue.tap({ tag_id: 'k3n9fj2mq7x1' });

    h.server.offline = false;
    h.advance(60_000);
    const drained = await h.queue.drain({ hold: new Set(['stretch']) });

    expect(drained.sent).toBe(1);
  });

  it('sends them once the habit has landed', async () => {
    const h = harness({ offline: true });
    await h.queue.tap({ habit_key: 'stretch', source: 'manual', value: 1 });

    h.server.offline = false;
    h.advance(60_000);
    await h.queue.drain({ hold: new Set(['stretch']) });
    const after = await h.queue.drain();

    expect(after.sent).toBe(1);
    expect(await h.queue.pendingCount()).toBe(0);
  });
});

describe('holding taps behind a sticker the server does not know', () => {
  it('leaves the first tap on a brand new sticker queued rather than refused', async () => {
    // The failure this prevents, and it only became possible when ids started
    // being minted on the phone: a sticker written from the app, stuck to a
    // bottle and tapped before the laptop next woke. The server answers
    // `unbound` for a tag it has never been told about, this queue treats
    // `unbound` as permanent, and the tap is gone — while counting perfectly
    // well on the phone, so nothing on any screen disagrees.
    const h = harness({ offline: true });
    await h.queue.tap({ tag_id: 'k3n9fj2mq7x1' });

    h.server.offline = false;
    h.advance(60_000);
    const drained = await h.queue.drain({ holdTags: new Set(['k3n9fj2mq7x1']) });

    expect(drained.sent).toBe(0);
    expect(drained.rejected).toBe(0);
    expect(await h.queue.pendingCount()).toBe(1);
  });

  it('sends it on the drain after the binding has landed', async () => {
    const h = harness({ offline: true });
    await h.queue.tap({ tag_id: 'k3n9fj2mq7x1' });

    h.server.offline = false;
    h.advance(60_000);
    await h.queue.drain({ holdTags: new Set(['k3n9fj2mq7x1']) });
    const after = await h.queue.drain();

    expect(after.sent).toBe(1);
    expect(await h.queue.pendingCount()).toBe(0);
  });

  it('holds only the sticker named, not the drain', async () => {
    const h = harness({ offline: true });
    await h.queue.tap({ tag_id: 'k3n9fj2mq7x1' });
    await h.queue.tap({ habit_key: 'hydration', source: 'manual', value: 500 });

    h.server.offline = false;
    h.advance(60_000);
    const drained = await h.queue.drain({ holdTags: new Set(['k3n9fj2mq7x1']) });

    expect(drained.sent).toBe(1);
    expect(await h.queue.pendingCount()).toBe(1);
  });
});
