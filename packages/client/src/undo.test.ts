/**
 * Taking a tap back from the device side.
 *
 * The distinction under test is the one that matters: an entry the server has
 * never seen must be *dropped*, not sent and then reversed. Doing it the other
 * way would record something that did not happen and then unrecord it, over a
 * connection that may not exist for either half — and would leave a phantom
 * serving on the server for as long as the second half stayed queued.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { ApiClient } from './api.js';
import { EventQueue } from './queue.js';
import { InMemoryQueueStorage, voidEntryId } from './storage.js';
import { FakeServer } from './__fixtures__/server.js';

const START = Date.UTC(2026, 6, 28, 12, 0, 0);

let server: FakeServer;
let storage: InMemoryQueueStorage;
let queue: EventQueue;
let now: number;
let ids: number;

beforeEach(() => {
  server = new FakeServer();
  storage = new InMemoryQueueStorage();
  now = START;
  ids = 0;

  queue = new EventQueue({
    api: new ApiClient({ baseUrl: 'https://example.test', token: 't', fetch: server.fetch }),
    storage,
    now: () => now,
    newId: () => `id-${String(++ids).padStart(4, '0')}`,
  });
});

describe('undoing an entry the server already has', () => {
  it('reverses it and reports the corrected state', async () => {
    const tap = await queue.tap({ tag_id: 'abc123' });
    expect(tap.status).toBe('synced');
    expect(server.standingCount).toBe(1);

    const result = await queue.undo(tap.client_event_id);

    expect(result.status).toBe('undone');
    expect(server.standingCount).toBe(0);
    if (result.status === 'undone') expect(result.response.status).toBe('voided');
  });

  it('collapses a double-pressed undo into one reversal', async () => {
    const tap = await queue.tap({ tag_id: 'abc123' });

    await queue.undo(tap.client_event_id);
    await queue.undo(tap.client_event_id);

    // Two calls, but the queue holds one reversal: its id is derived from the
    // target, so the second `append` is a no-op.
    const entries = await storage.all();
    expect(entries.filter((entry) => entry.kind === 'void')).toHaveLength(1);
    expect(server.voided).toEqual([tap.client_event_id]);
  });

  it('queues the reversal when there is no network, and sends it later', async () => {
    const tap = await queue.tap({ tag_id: 'abc123' });
    expect(server.standingCount).toBe(1);

    server.offline = true;
    const result = await queue.undo(tap.client_event_id);

    // The undo is not lost, and it is honest about not having landed yet.
    expect(result.status).toBe('queued');
    expect(server.standingCount).toBe(1);

    server.offline = false;
    now += 60_000;
    const drained = await queue.drain();

    expect(drained.sent).toBe(1);
    expect(server.standingCount).toBe(0);
    expect(await queue.pendingCount()).toBe(0);
  });

  it('treats a reversal the server has already applied as success', async () => {
    const tap = await queue.tap({ tag_id: 'abc123' });
    await queue.undo(tap.client_event_id);

    // Force the stored reversal back to pending, as if its reply had been lost on
    // the way back — the genuinely ambiguous case.
    await storage.update(voidEntryId(tap.client_event_id), {
      status: 'pending',
      next_attempt_at: now,
    });

    const drained = await queue.drain();

    expect(drained.sent).toBe(1);
    expect(drained.rejected).toBe(0);
    expect(server.standingCount).toBe(0);
  });
});

describe('undoing an entry that never left the device', () => {
  it('drops it instead of sending it', async () => {
    server.offline = true;
    const tap = await queue.tap({ tag_id: 'abc123' });
    expect(tap.status).toBe('queued');

    const result = await queue.undo(tap.client_event_id);
    expect(result.status).toBe('cancelled');

    // Nothing is queued any more, so when the network returns there is nothing
    // to send — the server never learns about a tap the user took back.
    expect(await queue.pendingCount()).toBe(0);

    server.offline = false;
    now += 60_000;
    const drained = await queue.drain();

    expect(drained.sent).toBe(0);
    expect(server.appliedCount).toBe(0);
  });

  it('does not queue a reversal for something the server never accepted', async () => {
    server.offline = true;
    const tap = await queue.tap({ tag_id: 'abc123' });
    await queue.undo(tap.client_event_id);

    const entries = await storage.all();
    expect(entries.filter((entry) => entry.kind === 'void')).toHaveLength(0);
  });

  it('cancels an entry the server refused, since nothing was applied', async () => {
    server.unboundTags.add('nobody-owns-this');
    const tap = await queue.tap({ tag_id: 'nobody-owns-this' });
    expect(tap.status).toBe('rejected');

    const result = await queue.undo(tap.client_event_id);

    expect(result.status).toBe('cancelled');
    expect(server.voided).toHaveLength(0);
  });
});

describe('edges', () => {
  it('reports an entry this device does not have', async () => {
    const result = await queue.undo('never-seen-here');
    expect(result.status).toBe('not_found');
  });

  it('stops retrying a reversal the server permanently refuses', async () => {
    const tap = await queue.tap({ tag_id: 'abc123' });

    // Pretend the queue believes the server has an entry it does not: a 404 on
    // the reversal is permanent, so it must not be retried forever.
    await storage.update(tap.client_event_id, { status: 'sent' });
    server.applied.length = 0;

    const result = await queue.undo(tap.client_event_id);

    expect(result.status).toBe('rejected');
    expect(await queue.pendingCount()).toBe(0);
  });

  it('prunes a cancelled entry, which is settled rather than failed', async () => {
    server.offline = true;
    const tap = await queue.tap({ tag_id: 'abc123' });
    await queue.undo(tap.client_event_id);

    now += 90 * 24 * 60 * 60 * 1000;
    const removed = await queue.prune(30 * 24 * 60 * 60 * 1000);

    expect(removed).toBe(1);
    expect(await storage.all()).toHaveLength(0);
  });

  it('still drains taps when a reversal is queued alongside them', async () => {
    const first = await queue.tap({ tag_id: 'abc123' });
    server.offline = true;
    await queue.undo(first.client_event_id);
    const second = await queue.tap({ habit_key: 'hydration', source: 'manual' });
    expect(second.status).toBe('queued');

    server.offline = false;
    now += 60_000;
    const drained = await queue.drain();

    // One reversal and one tap, both counted, neither blocking the other.
    expect(drained.sent).toBe(2);
    expect(server.standingCount).toBe(1);
    expect(await queue.pendingCount()).toBe(0);
  });
});
