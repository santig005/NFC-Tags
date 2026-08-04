/**
 * The handover from Kotlin to JS.
 *
 * The ordering is the only thing here that can lose a tap, so it is tested by
 * making the storage fail mid-run and asserting the file is still on disk.
 */

import { describe, expect, it } from 'vitest';
import { InMemoryQueueStorage } from '@nfc-tags/client';
import type { QueuedEvent } from '@nfc-tags/client';
import { ingestSpool, parseSpoolEntry, toQueuedEvent } from './ingest';
import type { SpoolSource } from './ingest';

function spool(files: Record<string, string>): SpoolSource & { files: Record<string, string> } {
  const state = { ...files };
  return {
    files: state,
    async list() {
      return Object.keys(state);
    },
    async read(name) {
      const contents = state[name];
      if (contents === undefined) throw new Error(`no such file: ${name}`);
      return contents;
    },
    async remove(name) {
      delete state[name];
    },
  };
}

const written = (entry: Record<string, unknown>) => JSON.stringify(entry);

const validEntry = {
  client_event_id: 'abc-123',
  tag_id: 'water',
  source: 'nfc',
  occurred_at: 1_700_000_000_000,
};

describe('parseSpoolEntry', () => {
  it('reads what TapSpool.write produces', () => {
    expect(parseSpoolEntry(written(validEntry))).toEqual({
      client_event_id: 'abc-123',
      tag_id: 'water',
      occurred_at: 1_700_000_000_000,
    });
  });

  it.each([
    ['not json at all', '{oops'],
    ['an empty file', ''],
    ['a json array', '[]'],
    ['a missing id', written({ ...validEntry, client_event_id: undefined })],
    ['an empty id', written({ ...validEntry, client_event_id: '' })],
    ['a missing tag', written({ ...validEntry, tag_id: undefined })],
    ['a missing timestamp', written({ ...validEntry, occurred_at: undefined })],
    ['a timestamp that is a string', written({ ...validEntry, occurred_at: '1700000000000' })],
  ])('refuses %s', (_label, contents) => {
    expect(parseSpoolEntry(contents)).toBeNull();
  });
});

describe('toQueuedEvent', () => {
  it('always claims the nfc source, because the debounce depends on it', () => {
    const event = toQueuedEvent({
      client_event_id: 'abc',
      tag_id: 'water',
      occurred_at: 42,
    });

    expect(event).toMatchObject({
      client_event_id: 'abc',
      kind: 'log',
      source: 'nfc',
      status: 'pending',
      attempts: 0,
    });
    // Due when it happened, not when it was ingested: a tap that waited an hour
    // for the app to open should not then wait out a backoff it never earned.
    expect(event.next_attempt_at).toBe(42);
  });
});

describe('ingestSpool', () => {
  it('queues each tap and removes its file', async () => {
    const source = spool({
      'a.json': written({ ...validEntry, client_event_id: 'a' }),
      'b.json': written({ ...validEntry, client_event_id: 'b' }),
    });
    const storage = new InMemoryQueueStorage();

    const result = await ingestSpool(source, storage);

    expect(result.ingested).toBe(2);
    expect(result.unreadable).toEqual([]);
    expect(Object.keys(source.files)).toEqual([]);
    expect((await storage.all()).map((entry) => entry.client_event_id).sort()).toEqual(['a', 'b']);
  });

  it('leaves an unreadable file alone instead of deleting the evidence', async () => {
    const source = spool({ 'good.json': written(validEntry), 'bad.json': '{oops' });
    const storage = new InMemoryQueueStorage();

    const result = await ingestSpool(source, storage);

    expect(result.ingested).toBe(1);
    expect(result.unreadable).toEqual(['bad.json']);
    expect(Object.keys(source.files)).toEqual(['bad.json']);
  });

  it('keeps the file when the append fails, so the tap survives the crash', async () => {
    const source = spool({ 'a.json': written(validEntry) });
    const storage = new InMemoryQueueStorage();
    storage.append = async () => {
      throw new Error('disk full');
    };

    await expect(ingestSpool(source, storage)).rejects.toThrow('disk full');
    // The whole safety argument in one assertion: append first, delete second.
    expect(Object.keys(source.files)).toEqual(['a.json']);
  });

  it('is safe to run twice over the same tap', async () => {
    const storage = new InMemoryQueueStorage();
    await ingestSpool(spool({ 'a.json': written(validEntry) }), storage);
    await storage.update('abc-123', { status: 'sent', attempts: 1 });

    // A crash between the append and the delete leaves the file behind.
    await ingestSpool(spool({ 'a.json': written(validEntry) }), storage);

    const all: QueuedEvent[] = await storage.all();
    expect(all).toHaveLength(1);
    expect(all[0]?.status).toBe('sent');
  });

  it('records a tap locally so it counts before it is delivered', async () => {
    const recorded: string[] = [];
    const result = await ingestSpool(
      spool({ 'a.json': written(validEntry) }),
      new InMemoryQueueStorage(),
      {
        async record(entry) {
          recorded.push(entry.tag_id);
          return true;
        },
      },
    );

    expect(recorded).toEqual([validEntry.tag_id]);
    expect(result.unattributed).toBe(0);
  });

  it('counts a tap whose sticker this phone does not know, without losing it', async () => {
    const storage = new InMemoryQueueStorage();
    const result = await ingestSpool(spool({ 'a.json': written(validEntry) }), storage, {
      async record() {
        return false;
      },
    });

    // Queued regardless: the server can attribute what this phone cannot, and a
    // tap is never lost for want of a name.
    expect(result.ingested).toBe(1);
    expect(result.unattributed).toBe(1);
    expect(await storage.all()).toHaveLength(1);
  });

  it('still queues and deletes when recording locally throws', async () => {
    const source = spool({ 'a.json': written(validEntry) });
    const storage = new InMemoryQueueStorage();
    const result = await ingestSpool(source, storage, {
      async record() {
        throw new Error('database gone');
      },
    });

    // Losing visibility is survivable; losing the tap is not. The queue holds it
    // and the file is gone, exactly as when no recorder is passed at all.
    expect(result.ingested).toBe(1);
    expect(result.unattributed).toBe(1);
    expect(Object.keys(source.files)).toEqual([]);
    expect(await storage.all()).toHaveLength(1);
  });
});
