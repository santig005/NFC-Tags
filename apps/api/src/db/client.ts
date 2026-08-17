import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { backfillVersions } from '../services/habitVersions.js';
import * as schema from './schema.js';

export type Db = ReturnType<typeof createDb>;

const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../drizzle', import.meta.url));

export function createDb(url: string) {
  if (url !== ':memory:') {
    mkdirSync(dirname(url), { recursive: true });
  }

  const sqlite = new Database(url);
  // WAL keeps a reader from blocking the scheduler's writes. Foreign keys are
  // off by default in SQLite, which would let orphaned windows accumulate.
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');

  return drizzle(sqlite, { schema });
}

export function runMigrations(db: Db, now: number = Date.now()): void {
  migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });

  // A habit with no plan on record is a habit whose past cannot be drawn
  // honestly, so minting the first one is not a deploy step somebody has to
  // remember — it runs here, where the schema it depends on has just landed.
  //
  // Not inside the migration file: drizzle-kit regenerates those, so anything
  // hand-written in one is lost the next time the schema changes. This also
  // shares the runtime's own `toHabitPlan`, which is the single answer to what
  // is versioned; a copy of that answer frozen into SQL would go stale the first
  // time the versioned subset gained a field.
  backfillVersions(db, now);
}
