import { describe, expect, it, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { migrate } from './migrations';
import { resolveBinding, saveBindings } from './bindings';
import type { BindingRow } from './bindings';
import type { SqlDatabase, SqlValue } from './sql';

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

const tag = (over: Partial<BindingRow> = {}): BindingRow => ({
  tag_id: 'kitchen',
  habit_key: 'hydration',
  value_override: null,
  active: true,
  ...over,
});

describe('saveBindings', () => {
  let db: SqlDatabase;

  beforeEach(async () => {
    db = inMemory();
    await migrate(db);
  });

  it('resolves a sticker to its habit', async () => {
    await saveBindings(db, [tag()]);

    expect(await resolveBinding(db, 'kitchen')).toEqual({
      tagId: 'kitchen',
      habitKey: 'hydration',
      valueOverride: null,
    });
  });

  it('keeps the amount a particular sticker is worth', async () => {
    await saveBindings(db, [tag({ tag_id: 'desk', value_override: 250 })]);

    expect((await resolveBinding(db, 'desk'))?.valueOverride).toBe(250);
  });

  it('forgets a sticker the server has unbound', async () => {
    await saveBindings(db, [tag()]);
    // The reason this replaces rather than upserts: an upsert would leave a
    // retired sticker resolving forever, and it would keep logging water.
    await saveBindings(db, []);

    expect(await resolveBinding(db, 'kitchen')).toBeNull();
  });

  it('follows a sticker that was reassigned to another habit', async () => {
    await saveBindings(db, [tag()]);
    await saveBindings(db, [tag({ habit_key: 'gym' })]);

    expect((await resolveBinding(db, 'kitchen'))?.habitKey).toBe('gym');
  });

  it('skips a retired sticker and one bound to nothing', async () => {
    const saved = await saveBindings(db, [
      tag({ tag_id: 'retired', active: false }),
      tag({ tag_id: 'unbound', habit_key: null }),
      tag({ tag_id: 'good' }),
    ]);

    expect(saved).toBe(1);
    expect(await resolveBinding(db, 'retired')).toBeNull();
    expect(await resolveBinding(db, 'unbound')).toBeNull();
    expect(await resolveBinding(db, 'good')).not.toBeNull();
  });

  it('returns null for a sticker this phone has never been told about', async () => {
    // Not an error. The tap is queued and the server will attribute it; it just
    // cannot move a number on screen yet.
    expect(await resolveBinding(db, 'never-seen')).toBeNull();
  });
});
