/**
 * Where a queued tap lives until it is safely on the server.
 *
 * Declared as a port because the answer differs per platform — Room on
 * Android, SQLite or AsyncStorage elsewhere — while the rules about *when* to
 * send do not. Keeping those rules on this side of the boundary is what makes
 * them testable without a device.
 *
 * The one demand on an implementation: `append` must be durable before it
 * resolves. Everything else in this package assumes that a tap which returned
 * has survived the app being killed, because on Android an invisible activity
 * finishing immediately is precisely the case being designed for.
 */

import type { EventSource } from '@nfc-tags/core';
import type { Correction } from '@nfc-tags/schemas';

/**
 * `cancelled` is a tap taken back before it ever left the device. It is not a
 * failure and never becomes one: nothing is sent, so the server never learns
 * about an entry that the user decided did not happen.
 *
 * `stalled` and `rejected` are both "not being retried", and conflating them
 * lost real taps. `rejected` is the server having refused it — sending it again
 * unchanged cannot produce a different answer. `stalled` is *this device*
 * having stopped trying after enough failures that kept the battery awake for
 * nothing. The second is a transport verdict, not a verdict on the entry: the
 * tap is still true, the server has simply never been reachable long enough to
 * hear it, and it must be resumable rather than buried.
 */
export type QueuedStatus = 'pending' | 'sent' | 'rejected' | 'cancelled' | 'stalled';

/**
 * What a queue entry asks the server to do.
 *
 * A `void` is queued rather than sent directly for the same reason a tap is: an
 * undo issued with no connectivity has to survive until there is some. It is only
 * ever queued for an entry already accepted by the server, which is what removes
 * the ordering hazard — a reversal can never overtake the thing it reverses.
 */
export type QueuedKind = 'log' | 'void';

export interface QueuedEvent {
  /**
   * The idempotency key, generated when the tap happened and never regenerated.
   * This is what makes a retry safe after a reply was lost on the way back.
   *
   * For a `void` this is derived from its target, so undoing twice collapses to
   * one entry instead of sending the same reversal again.
   */
  client_event_id: string;
  /** Absent means `log`, so entries written before voids existed still read. */
  kind?: QueuedKind | undefined;
  /** Which entry a `void` reverses. */
  target_client_event_id?: string | undefined;
  tag_id?: string | undefined;
  habit_key?: string | undefined;
  value?: number | undefined;
  source: EventSource;
  /** When the tap happened, not when it was sent. */
  occurred_at: number;
  /**
   * The envelope that makes an old-dated entry a deliberate edit.
   *
   * Stored rather than reconstructed at send time, because the drain can be days
   * after the assertion and there is nothing left by then to reconstruct it
   * from: `entered_at` is unrecoverable, and `for_date` would have to be
   * re-derived from a profile that may since have changed. It is also what keeps
   * the horizon waived on the retry, not just on the first attempt.
   */
  correction?: Correction | undefined;
  status: QueuedStatus;
  attempts: number;
  /** Earliest instant a retry should be attempted. */
  next_attempt_at: number;
  /** Why it was rejected, kept for diagnosis rather than thrown away. */
  last_error?: string | undefined;
}

/** The id a queued reversal of `clientEventId` is filed under. */
export function voidEntryId(clientEventId: string): string {
  return `void:${clientEventId}`;
}

export interface QueueStorage {
  /** Must be durable before it resolves. */
  append(event: QueuedEvent): Promise<void>;
  /** Pending entries due at or before `now`, oldest tap first. */
  due(now: number, limit: number): Promise<QueuedEvent[]>;
  /** One entry by its key, so an undo can find what it is undoing. */
  find(clientEventId: string): Promise<QueuedEvent | undefined>;
  update(clientEventId: string, patch: Partial<QueuedEvent>): Promise<void>;
  /** Everything still waiting, for a "3 taps not yet synced" indicator. */
  pendingCount(): Promise<number>;
  /** Drops settled entries older than `before`. Rejected ones are kept. */
  prune(before: number): Promise<number>;
  all(): Promise<QueuedEvent[]>;
}

/** Reference implementation, and what the tests run against. */
export class InMemoryQueueStorage implements QueueStorage {
  private readonly entries = new Map<string, QueuedEvent>();

  async append(event: QueuedEvent): Promise<void> {
    // First write wins: a double-tap that produced the same key is the same
    // tap, and overwriting would reset its attempt count.
    if (!this.entries.has(event.client_event_id)) {
      this.entries.set(event.client_event_id, { ...event });
    }
  }

  async due(now: number, limit: number): Promise<QueuedEvent[]> {
    return [...this.entries.values()]
      .filter((entry) => entry.status === 'pending' && entry.next_attempt_at <= now)
      .sort((a, b) => a.occurred_at - b.occurred_at)
      .slice(0, limit)
      .map((entry) => ({ ...entry }));
  }

  async find(clientEventId: string): Promise<QueuedEvent | undefined> {
    const entry = this.entries.get(clientEventId);
    return entry ? { ...entry } : undefined;
  }

  async update(clientEventId: string, patch: Partial<QueuedEvent>): Promise<void> {
    const existing = this.entries.get(clientEventId);
    if (existing) this.entries.set(clientEventId, { ...existing, ...patch });
  }

  async pendingCount(): Promise<number> {
    return [...this.entries.values()].filter((entry) => entry.status === 'pending').length;
  }

  async prune(before: number): Promise<number> {
    let removed = 0;
    for (const [key, entry] of this.entries) {
      // `cancelled` is settled the same way `sent` is — the user took it back and
      // nothing was ever sent, so there is nothing to diagnose later.
      const settled = entry.status === 'sent' || entry.status === 'cancelled';
      if (settled && entry.occurred_at < before) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  async all(): Promise<QueuedEvent[]> {
    return [...this.entries.values()].map((entry) => ({ ...entry }));
  }
}
