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

export type QueuedStatus = 'pending' | 'sent' | 'rejected';

export interface QueuedEvent {
  /**
   * The idempotency key, generated when the tap happened and never regenerated.
   * This is what makes a retry safe after a reply was lost on the way back.
   */
  client_event_id: string;
  tag_id?: string | undefined;
  habit_key?: string | undefined;
  value?: number | undefined;
  source: EventSource;
  /** When the tap happened, not when it was sent. */
  occurred_at: number;
  status: QueuedStatus;
  attempts: number;
  /** Earliest instant a retry should be attempted. */
  next_attempt_at: number;
  /** Why it was rejected, kept for diagnosis rather than thrown away. */
  last_error?: string | undefined;
}

export interface QueueStorage {
  /** Must be durable before it resolves. */
  append(event: QueuedEvent): Promise<void>;
  /** Pending entries due at or before `now`, oldest tap first. */
  due(now: number, limit: number): Promise<QueuedEvent[]>;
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
      if (entry.status === 'sent' && entry.occurred_at < before) {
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
