/**
 * The sticker store, and the sweep that gets it to the server.
 *
 * `bindings.test.ts` covers the merge, which is where the danger is. This covers
 * the other half: which rows the sweep picks up, and that a retirement
 * replicates as well as a binding — the case that would otherwise leave the
 * server resolving a sticker this phone had stopped honouring.
 */

import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { migrate } from './migrations';
import { recordLocalEvent } from './snapshot';
import type { SqlDatabase, SqlValue } from './sql';
import {
  bindTag,
  clearPendingPush,
  listTags,
  mergeServerTags,
  mintTagId,
  pendingTags,
  readTag,
  unbindTag,
} from './tags';

function inMemory(): SqlDatabase {
  const db = new Database(':memory:');
  return {
    async execute(sql: string) {
      db.exec(sql);
    },
    async run(sql: string, params: SqlValue[] = []) {
      db.prepare(sql).run(...params);
    },
    async all<T>(sql: string, params: SqlValue[] = []) {
      return db.prepare(sql).all(...params) as T[];
    },
  };
}

const NOW = Date.UTC(2026, 7, 17, 9, 0, 0);

describe('mintTagId', () => {
  it('produces a URL-safe id of the length the server mints', () => {
    expect(mintTagId()).toMatch(/^[a-z2-9]{12}$/);
  });

  it('leaves out the characters people mistype reading one aloud', () => {
    // The id ends up printed on a sticker and read out. `l`, `o`, `0` and `1`
    // are the four that cost somebody a phone call.
    let seen = '';
    for (let round = 0; round < 200; round += 1) seen += mintTagId();
    expect(seen).not.toMatch(/[lo01]/);
  });

  it('does not repeat itself across a drawer full of stickers', () => {
    const ids = new Set(Array.from({ length: 500 }, () => mintTagId()));
    expect(ids.size).toBe(500);
  });
});

describe('a sticker written on the device', () => {
  let db: SqlDatabase;

  beforeEach(async () => {
    db = inMemory();
    await migrate(db);
  });

  it('is flagged for the server the moment it is bound', async () => {
    await bindTag(db, 'k3n9fj2mq7x1', { habitKey: 'hydration' }, NOW);

    expect((await pendingTags(db)).map((tag) => tag.tagId)).toEqual(['k3n9fj2mq7x1']);
  });

  it('stops being pending once the sweep has delivered it', async () => {
    await bindTag(db, 'k3n9fj2mq7x1', { habitKey: 'hydration' }, NOW);
    await clearPendingPush(db, 'k3n9fj2mq7x1');

    expect(await pendingTags(db)).toEqual([]);
    expect((await readTag(db, 'k3n9fj2mq7x1'))?.pendingPush).toBe(false);
  });

  it('replicates its retirement too, not only its binding', async () => {
    // Otherwise the server goes on resolving a sticker this phone has stopped
    // honouring, and a tap on a chip in a drawer keeps logging water.
    await mergeServerTags(
      db,
      [{ tag_id: 'kitchen', habit_key: 'hydration', value_override: null, active: true }],
      NOW,
    );
    await unbindTag(db, 'kitchen');

    const pending = await pendingTags(db);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.active).toBe(false);
  });
});

describe('whether a sticker has ever worked', () => {
  let db: SqlDatabase;

  beforeEach(async () => {
    db = inMemory();
    await migrate(db);
    await bindTag(db, 'k3n9fj2mq7x1', { habitKey: 'hydration' }, NOW);
  });

  it('is "never" until a tap from that chip is in the log', async () => {
    expect((await listTags(db))[0]?.lastEventAt).toBeNull();
  });

  it('comes from the local log rather than from the server', async () => {
    // The whole verification story rests on this being answerable with the
    // laptop asleep: writing a sticker and tapping it once is the check, and a
    // check that needs a round trip is a check nobody performs.
    await recordLocalEvent(db, {
      clientEventId: 'evt-1',
      habitKey: 'hydration',
      source: 'nfc',
      occurredAt: NOW,
      value: 500,
      tagId: 'k3n9fj2mq7x1',
    });

    expect((await listTags(db))[0]?.lastEventAt).toBe(NOW);
  });

  it('does not credit a chip for an entry logged by hand', async () => {
    await recordLocalEvent(db, {
      clientEventId: 'evt-2',
      habitKey: 'hydration',
      source: 'manual',
      occurredAt: NOW,
      value: 500,
    });

    expect((await listTags(db))[0]?.lastEventAt).toBeNull();
  });
});
