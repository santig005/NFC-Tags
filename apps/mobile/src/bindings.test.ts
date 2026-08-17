import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { resolveBinding } from './bindings';
import { migrate } from './migrations';
import type { SqlDatabase, SqlValue } from './sql';
import type { ServerTagRow } from './tags';
import { bindTag, mergeServerTags } from './tags';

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

const tag = (over: Partial<ServerTagRow> = {}): ServerTagRow => ({
  tag_id: 'kitchen',
  habit_key: 'hydration',
  value_override: null,
  active: true,
  ...over,
});

const NOW = Date.UTC(2026, 7, 17, 9, 0, 0);

describe('mergeServerTags', () => {
  let db: SqlDatabase;

  beforeEach(async () => {
    db = inMemory();
    await migrate(db);
  });

  it('resolves a sticker to its habit', async () => {
    await mergeServerTags(db, [tag()], NOW);

    expect(await resolveBinding(db, 'kitchen')).toEqual({
      tagId: 'kitchen',
      habitKey: 'hydration',
      valueOverride: null,
    });
  });

  it('keeps the amount a particular sticker is worth', async () => {
    await mergeServerTags(db, [tag({ tag_id: 'desk', value_override: 250 })], NOW);

    expect((await resolveBinding(db, 'desk'))?.valueOverride).toBe(250);
  });

  it('forgets a sticker the server has unbound', async () => {
    await mergeServerTags(db, [tag()], NOW);
    // A sticker the server no longer lists has to stop resolving here, or it
    // goes on logging water from a chip somebody deliberately retired.
    await mergeServerTags(db, [], NOW);

    expect(await resolveBinding(db, 'kitchen')).toBeNull();
  });

  it('follows a sticker that was reassigned to another habit', async () => {
    await mergeServerTags(db, [tag()], NOW);
    await mergeServerTags(db, [tag({ habit_key: 'gym' })], NOW);

    expect((await resolveBinding(db, 'kitchen'))?.habitKey).toBe('gym');
  });

  it('skips a sticker bound to nothing, and retires one the server retired', async () => {
    const merged = await mergeServerTags(
      db,
      [
        tag({ tag_id: 'retired', active: false }),
        tag({ tag_id: 'unbound', habit_key: null }),
        tag({ tag_id: 'good' }),
      ],
      NOW,
    );

    expect(merged).toBe(2);
    expect(await resolveBinding(db, 'retired')).toBeNull();
    expect(await resolveBinding(db, 'unbound')).toBeNull();
    expect(await resolveBinding(db, 'good')).not.toBeNull();
  });

  it('returns null for a sticker this phone has never been told about', async () => {
    // Not an error. The tap is queued and the server will attribute it; it just
    // cannot move a number on screen yet.
    expect(await resolveBinding(db, 'never-seen')).toBeNull();
  });

  /**
   * The three that make this a merge rather than a replace. Each one is a
   * sticker written from this app being silently deleted under the old shape —
   * hours after the chip went onto a bottle, on the first sync that succeeded.
   */
  it('keeps a locally minted sticker the server has never heard of', async () => {
    await bindTag(db, 'minted-here', { habitKey: 'hydration' }, NOW);
    await mergeServerTags(db, [], NOW);

    expect((await resolveBinding(db, 'minted-here'))?.habitKey).toBe('hydration');
  });

  it('does not let the server overwrite a rebinding this phone has not pushed', async () => {
    await mergeServerTags(db, [tag()], NOW);
    await bindTag(db, 'kitchen', { habitKey: 'gym' }, NOW);
    // The server's answer predates the local write by definition, so it cannot
    // be the newer fact even though it names the same tag.
    await mergeServerTags(db, [tag({ habit_key: 'hydration' })], NOW);

    expect((await resolveBinding(db, 'kitchen'))?.habitKey).toBe('gym');
  });

  it('does not resurrect a sticker retired here and not yet pushed', async () => {
    await mergeServerTags(db, [tag()], NOW);
    await bindTag(db, 'kitchen', { habitKey: 'hydration' }, NOW);
    await db.run('UPDATE tag_bindings SET active = 0 WHERE tag_id = ?', ['kitchen']);

    await mergeServerTags(db, [tag()], NOW);

    expect(await resolveBinding(db, 'kitchen')).toBeNull();
  });
});

describe('bindTag', () => {
  let db: SqlDatabase;

  beforeEach(async () => {
    db = inMemory();
    await migrate(db);
  });

  it('reassigns an existing sticker rather than failing', async () => {
    await bindTag(db, 'kitchen', { habitKey: 'hydration', valueOverride: 500 }, NOW);
    await bindTag(db, 'kitchen', { habitKey: 'gym' }, NOW);

    expect(await resolveBinding(db, 'kitchen')).toEqual({
      tagId: 'kitchen',
      habitKey: 'gym',
      // The old sticker's amount must not survive its rebinding: 500 ml of gym
      // is the kind of number that reads as a bug in the engine.
      valueOverride: null,
    });
  });
});
