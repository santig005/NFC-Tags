/**
 * `QueueStorage` on SQLite — the durable half of the promise that a tap is
 * never lost.
 *
 * The rules about *when* to send live in `packages/client` and are already
 * tested there. This file owes that package exactly one thing: that `append` has
 * survived the process dying by the time it resolves. Everything else here is in
 * service of that, or of reading the same rows back unchanged.
 *
 * Two details are contractual rather than incidental:
 *
 * - **First write wins.** A tap that produced the same key twice is one tap, and
 *   overwriting would reset its attempt count and un-send a sent entry.
 *   `INSERT OR IGNORE` is doing real work here, not being defensive.
 * - **`undefined`, not `null`, on the way out.** `QueuedEvent` declares its
 *   optional fields as `| undefined`, and SQLite has only `NULL`. Handing back
 *   `null` would typecheck and then serialise `tag_id: null` into a request the
 *   server rejects.
 */

import type { QueueStorage, QueuedEvent, QueuedStatus } from '@nfc-tags/client';
import type { SqlDatabase, SqlValue } from './sql';

import { QUEUE_TABLE as TABLE } from './migrations';

interface Row {
  client_event_id: string;
  kind: string | null;
  target_client_event_id: string | null;
  tag_id: string | null;
  habit_key: string | null;
  value: number | null;
  source: string;
  occurred_at: number;
  correction: string | null;
  status: string;
  attempts: number;
  next_attempt_at: number;
  last_error: string | null;
}

/** SQLite's `NULL` is the absence of a value; `QueuedEvent` spells that `undefined`. */
function optional<T>(value: T | null): T | undefined {
  return value === null ? undefined : value;
}

/**
 * The stored envelope, or nothing.
 *
 * Unparseable is treated as absent rather than thrown. A row this app cannot
 * read is one it wrote in some earlier shape, and losing the mark on one entry
 * is a smaller failure than a drain that cannot start — which would strand every
 * tap behind it, including the ones with nothing wrong.
 */
function parseCorrection(value: string | null): QueuedEvent['correction'] {
  if (value === null) return undefined;
  try {
    return JSON.parse(value) as QueuedEvent['correction'];
  } catch {
    return undefined;
  }
}

function serialiseCorrection(value: QueuedEvent['correction']): SqlValue {
  return value === undefined ? null : JSON.stringify(value);
}

function toEvent(row: Row): QueuedEvent {
  return {
    client_event_id: row.client_event_id,
    kind: optional(row.kind) as QueuedEvent['kind'],
    target_client_event_id: optional(row.target_client_event_id),
    tag_id: optional(row.tag_id),
    habit_key: optional(row.habit_key),
    value: optional(row.value),
    // Taken from `QueuedEvent` rather than imported from the engine: this app
    // never needs `@nfc-tags/core` for anything else, and a dependency declared
    // for one type is a dependency to keep in step forever.
    source: row.source as QueuedEvent['source'],
    occurred_at: row.occurred_at,
    correction: parseCorrection(row.correction),
    status: row.status as QueuedStatus,
    attempts: row.attempts,
    next_attempt_at: row.next_attempt_at,
    last_error: optional(row.last_error),
  };
}

function nullable(value: string | number | undefined): SqlValue {
  return value === undefined ? null : value;
}

/** The columns `update` is allowed to touch, and how each one binds. */
const PATCHABLE = [
  'kind',
  'target_client_event_id',
  'tag_id',
  'habit_key',
  'value',
  'source',
  'occurred_at',
  'correction',
  'status',
  'attempts',
  'next_attempt_at',
  'last_error',
] as const;

export class SqliteQueueStorage implements QueueStorage {
  constructor(private readonly db: SqlDatabase) {}

  async append(event: QueuedEvent): Promise<void> {
    // `OR IGNORE` is the first-write-wins rule. See the note at the top.
    await this.db.run(
      `INSERT OR IGNORE INTO ${TABLE} (
         client_event_id, kind, target_client_event_id, tag_id, habit_key, value,
         source, occurred_at, correction, status, attempts, next_attempt_at, last_error
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        event.client_event_id,
        nullable(event.kind),
        nullable(event.target_client_event_id),
        nullable(event.tag_id),
        nullable(event.habit_key),
        nullable(event.value),
        event.source,
        event.occurred_at,
        serialiseCorrection(event.correction),
        event.status,
        event.attempts,
        event.next_attempt_at,
        nullable(event.last_error),
      ],
    );
  }

  async due(now: number, limit: number): Promise<QueuedEvent[]> {
    const rows = await this.db.all<Row>(
      `SELECT * FROM ${TABLE}
        WHERE status = 'pending' AND next_attempt_at <= ?
        ORDER BY occurred_at ASC
        LIMIT ?`,
      [now, limit],
    );
    return rows.map(toEvent);
  }

  async find(clientEventId: string): Promise<QueuedEvent | undefined> {
    const rows = await this.db.all<Row>(`SELECT * FROM ${TABLE} WHERE client_event_id = ?`, [
      clientEventId,
    ]);
    const row = rows[0];
    return row ? toEvent(row) : undefined;
  }

  async update(clientEventId: string, patch: Partial<QueuedEvent>): Promise<void> {
    const assignments: string[] = [];
    const params: SqlValue[] = [];

    for (const column of PATCHABLE) {
      if (!(column in patch)) continue;
      assignments.push(`${column} = ?`);
      // The one column that is not a scalar. Kept on the allowlist rather than
      // quietly omitted, so the list stays the complete answer to "what can be
      // patched" instead of a set of columns with an unwritten exception.
      params.push(
        column === 'correction'
          ? serialiseCorrection(patch.correction)
          : nullable(patch[column] as string | number | undefined),
      );
    }

    // An empty patch is a caller's no-op, not a reason to emit `SET` with nothing
    // after it — which is a syntax error rather than a silent one.
    if (assignments.length === 0) return;

    params.push(clientEventId);
    await this.db.run(
      `UPDATE ${TABLE} SET ${assignments.join(', ')} WHERE client_event_id = ?`,
      params,
    );
  }

  async pendingCount(): Promise<number> {
    const rows = await this.db.all<{ count: number }>(
      `SELECT COUNT(*) AS count FROM ${TABLE} WHERE status = 'pending'`,
    );
    return rows[0]?.count ?? 0;
  }

  /**
   * Drops settled entries. `rejected` ones stay: they are the only record of why
   * something never arrived, and they are rare by definition.
   */
  async prune(before: number): Promise<number> {
    const where = `status IN ('sent', 'cancelled') AND occurred_at < ?`;

    // Counted before deleting because the port has no `changes()`. Both
    // statements run on one connection with no concurrent writer — the drain
    // holds its own lock — so the count cannot go stale between them.
    const rows = await this.db.all<{ count: number }>(
      `SELECT COUNT(*) AS count FROM ${TABLE} WHERE ${where}`,
      [before],
    );
    const removable = rows[0]?.count ?? 0;
    if (removable > 0) await this.db.run(`DELETE FROM ${TABLE} WHERE ${where}`, [before]);

    return removable;
  }

  async all(): Promise<QueuedEvent[]> {
    const rows = await this.db.all<Row>(`SELECT * FROM ${TABLE} ORDER BY occurred_at ASC`);
    return rows.map(toEvent);
  }
}
