/**
 * The narrowest slice of a SQL database this app needs.
 *
 * `expo-sqlite` only exists on a device, and the queue's SQL is exactly the kind
 * of code that is wrong in ways types cannot see — a missing index, a predicate
 * that sorts on the wrong column, an upsert that resets an attempt count. So the
 * statements are written against this port instead, and the tests run them
 * against a real SQLite in Node. Same SQL, same assertions, no device.
 *
 * The shape deliberately mirrors `expo-sqlite`'s async API so the adapter around
 * it is a rename and nothing more.
 */

export type SqlValue = string | number | null;

export interface SqlDatabase {
  /** Multiple statements, no parameters. Schema work. */
  execute(sql: string): Promise<void>;
  run(sql: string, params?: SqlValue[]): Promise<void>;
  all<T>(sql: string, params?: SqlValue[]): Promise<T[]>;
}

/** What `expo-sqlite`'s `SQLiteDatabase` gives us, named structurally. */
export interface ExpoSqliteLike {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, params: SqlValue[]): Promise<unknown>;
  getAllAsync<T>(sql: string, params: SqlValue[]): Promise<T[]>;
}

export function fromExpoSqlite(database: ExpoSqliteLike): SqlDatabase {
  return {
    execute: (sql) => database.execAsync(sql),
    run: async (sql, params = []) => {
      await database.runAsync(sql, params);
    },
    all: (sql, params = []) => database.getAllAsync(sql, params),
  };
}
