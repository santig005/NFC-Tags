import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { migrate } from './migrations';
import { normaliseBaseUrl, readSettings, writeSettings } from './settings';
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

describe('normaliseBaseUrl', () => {
  it.each([
    ['http://192.168.1.10:8787/', 'http://192.168.1.10:8787'],
    ['  http://192.168.1.10:8787  ', 'http://192.168.1.10:8787'],
    ['http://192.168.1.10:8787///', 'http://192.168.1.10:8787'],
    // Pasting the pairing link is the obvious mistake, and the origin is the
    // only part of it this app wants.
    ['http://192.168.1.10:8787/pair?token=abc', 'http://192.168.1.10:8787'],
  ])('reduces %s to its origin', (input, expected) => {
    expect(normaliseBaseUrl(input)).toBe(expected);
  });

  it('hands back unparseable input as typed, rather than silently rewriting it', () => {
    expect(normaliseBaseUrl('192.168.1.10:8787')).toBe('192.168.1.10:8787');
  });
});

describe('settings', () => {
  let db: SqlDatabase;

  beforeEach(async () => {
    db = inMemory();
    await migrate(db);
  });

  it('is null until both halves are there', async () => {
    expect(await readSettings(db)).toBeNull();
  });

  it('round-trips, normalising on the way in', async () => {
    await writeSettings(db, { baseUrl: 'http://10.0.0.2:8787/', token: '  secret  ' });

    expect(await readSettings(db)).toEqual({ baseUrl: 'http://10.0.0.2:8787', token: 'secret' });
  });

  it('overwrites rather than accumulating, so the IP can change', async () => {
    await writeSettings(db, { baseUrl: 'http://10.0.0.2:8787', token: 'a' });
    await writeSettings(db, { baseUrl: 'http://10.0.0.9:8787', token: 'b' });

    expect(await readSettings(db)).toEqual({ baseUrl: 'http://10.0.0.9:8787', token: 'b' });
  });
});
