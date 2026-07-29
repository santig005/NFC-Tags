/**
 * The offline queue: the promise that a tap is never lost.
 *
 * The order here is the whole design. A tap is written to durable storage
 * *before* any attempt to send it, and only then does sending begin. That
 * ordering is what makes the Android case safe: an invisible activity that
 * records a tap and calls `finish()` may be killed microseconds later, and
 * anything that existed only in memory dies with it.
 *
 * It is also the difference between this and a Shortcuts automation, which
 * fires an HTTP request with no connectivity and loses the entry silently
 * forever (research §6.2).
 *
 * The idempotency key is generated once, when the tap happens, and never
 * regenerated. That is what makes retrying safe in the genuinely ambiguous
 * case: the request arrived, the server recorded it, and the reply was lost on
 * the way back. Retrying with the same key gets `duplicate` instead of a second
 * glass of water.
 */

import type { EventSource } from '@nfc-tags/core';
import type { LogEventRequestInput, LogEventResponse } from '@nfc-tags/schemas';
import type { ApiClient } from './api.js';
import { TransportError, dispositionOfStatus } from './outcome.js';
import type { QueueStorage, QueuedEvent } from './storage.js';
import { backoffDelay } from './backoff.js';
import type { BackoffOptions } from './backoff.js';

/** The server's cap on one batch. */
const MAX_BATCH = 200;

export interface TapInput {
  /** Exactly one of these, matching the API contract. */
  tag_id?: string | undefined;
  habit_key?: string | undefined;
  value?: number | undefined;
  source?: EventSource | undefined;
  /** Defaults to `now`. Pass it for a backfilled entry. */
  occurred_at?: number | undefined;
}

export type TapResult =
  /** Reached the server. `response` is displayable as-is. */
  | { status: 'synced'; client_event_id: string; response: LogEventResponse }
  /** Safely stored, not yet sent. The tap is not lost. */
  | { status: 'queued'; client_event_id: string; reason: string }
  /**
   * The server refused it, and will refuse it again. Distinct from `queued`
   * because it needs the opposite reaction: an unbound sticker is the start of
   * the "assign this tag" flow, and telling the user it will sync later would
   * be a lie that never resolves.
   */
  | { status: 'rejected'; client_event_id: string; reason: string; http_status?: number };

export interface DrainResult {
  sent: number;
  rejected: number;
  /** Still waiting, whether deferred by backoff or simply not attempted. */
  remaining: number;
  responses: LogEventResponse[];
}

export interface EventQueueOptions {
  api: ApiClient;
  storage: QueueStorage;
  /** Injected, never read ambiently — the same rule the engine follows. */
  now: () => number;
  /** Idempotency keys. Injected so tests can make them predictable. */
  newId: () => string;
  backoff?: BackoffOptions;
  /** Attempts before an entry is given up on. Defaults to 12. */
  maxAttempts?: number;
}

const DEFAULT_MAX_ATTEMPTS = 12;

export class EventQueue {
  private readonly api: ApiClient;
  private readonly storage: QueueStorage;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly backoff: BackoffOptions;
  private readonly maxAttempts: number;
  private draining = false;

  constructor(options: EventQueueOptions) {
    this.api = options.api;
    this.storage = options.storage;
    this.now = options.now;
    this.newId = options.newId;
    this.backoff = options.backoff ?? {};
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  }

  /**
   * Records a tap. Stores first, then tries to send.
   *
   * Never throws for a network problem: being offline is an expected state, not
   * an error, and the caller's job is to show progress rather than to handle
   * connectivity.
   */
  async tap(input: TapInput): Promise<TapResult> {
    const at = this.now();
    const clientEventId = this.newId();

    const entry: QueuedEvent = {
      client_event_id: clientEventId,
      tag_id: input.tag_id,
      habit_key: input.habit_key,
      value: input.value,
      source: input.source ?? 'nfc',
      occurred_at: input.occurred_at ?? at,
      status: 'pending',
      attempts: 0,
      next_attempt_at: at,
    };

    await this.storage.append(entry);

    try {
      const response = await this.api.logEvent(toRequest(entry));
      await this.storage.update(clientEventId, { status: 'sent', attempts: 1 });
      return { status: 'synced', client_event_id: clientEventId, response };
    } catch (cause) {
      const error = asTransportError(cause);
      await this.recordFailure(entry, error, at);

      if (error.disposition === 'rejected') {
        return {
          status: 'rejected',
          client_event_id: clientEventId,
          reason: error.message,
          ...(error.status === undefined ? {} : { http_status: error.status }),
        };
      }

      return {
        status: 'queued',
        client_event_id: clientEventId,
        reason: error.message,
      };
    }
  }

  /**
   * Sends everything due. Safe to call on any signal — connectivity regained, a
   * `WorkManager` job, app foregrounded — because it is idempotent and
   * self-limiting.
   */
  async drain(): Promise<DrainResult> {
    // Two drains racing would send the same entries twice. Harmless thanks to
    // the idempotency key, but it wastes a radio wake-up, which on a phone is
    // the expensive part.
    if (this.draining) {
      return { sent: 0, rejected: 0, remaining: await this.storage.pendingCount(), responses: [] };
    }
    this.draining = true;

    try {
      const at = this.now();
      const due = await this.storage.due(at, MAX_BATCH);
      if (due.length === 0) {
        return { sent: 0, rejected: 0, remaining: await this.storage.pendingCount(), responses: [] };
      }

      let responses: LogEventResponse[];
      try {
        const batch = await this.api.logEventBatch(due.map(toRequest));
        responses = batch.results;
      } catch (cause) {
        // The batch never landed, so every entry in it keeps its place.
        const error = asTransportError(cause);
        for (const entry of due) await this.recordFailure(entry, error, at);

        return {
          sent: 0,
          rejected: error.disposition === 'rejected' ? due.length : 0,
          remaining: await this.storage.pendingCount(),
          responses: [],
        };
      }

      let sent = 0;
      let rejected = 0;

      for (const [index, entry] of due.entries()) {
        const response = responses[index];

        // A short reply means the server did not answer for this entry. Leave
        // it pending rather than guessing.
        if (!response) {
          await this.recordFailure(
            entry,
            new TransportError('server', 'no result returned for this entry'),
            at,
          );
          continue;
        }

        // `duplicate` is a success: it means the server already has it, which
        // is exactly what the queue was trying to achieve.
        if (response.status === 'applied' || response.status === 'duplicate') {
          await this.storage.update(entry.client_event_id, {
            status: 'sent',
            attempts: entry.attempts + 1,
          });
          sent += 1;
        } else {
          // `rejected` or `unbound`. Both are permanent for this payload:
          // sending it again unchanged cannot produce a different answer.
          await this.storage.update(entry.client_event_id, {
            status: 'rejected',
            attempts: entry.attempts + 1,
            last_error: response.reason ?? response.status,
          });
          rejected += 1;
        }
      }

      return { sent, rejected, remaining: await this.storage.pendingCount(), responses };
    } finally {
      this.draining = false;
    }
  }

  pendingCount(): Promise<number> {
    return this.storage.pendingCount();
  }

  /** Drops entries already safely sent. Rejected ones stay, for diagnosis. */
  prune(olderThanMs: number): Promise<number> {
    return this.storage.prune(this.now() - olderThanMs);
  }

  private async recordFailure(entry: QueuedEvent, error: TransportError, at: number): Promise<void> {
    const attempts = entry.attempts + 1;

    if (error.disposition === 'rejected') {
      await this.storage.update(entry.client_event_id, {
        status: 'rejected',
        attempts,
        last_error: error.message,
      });
      return;
    }

    // Giving up eventually is not the same as losing the tap: the entry stays
    // on the device, marked, rather than being retried until the battery dies.
    if (attempts >= this.maxAttempts) {
      await this.storage.update(entry.client_event_id, {
        status: 'rejected',
        attempts,
        last_error: `gave up after ${attempts} attempts: ${error.message}`,
      });
      return;
    }

    await this.storage.update(entry.client_event_id, {
      status: 'pending',
      attempts,
      next_attempt_at: at + backoffDelay(attempts, this.backoff),
      last_error: error.message,
    });
  }
}

function toRequest(entry: QueuedEvent): LogEventRequestInput {
  return {
    client_event_id: entry.client_event_id,
    ...(entry.tag_id === undefined ? {} : { tag_id: entry.tag_id }),
    ...(entry.habit_key === undefined ? {} : { habit_key: entry.habit_key }),
    ...(entry.value === undefined ? {} : { value: entry.value }),
    source: entry.source,
    // The server defaults this to receipt time, which would date every queued
    // tap to whenever the phone came back online.
    occurred_at: new Date(entry.occurred_at).toISOString(),
  };
}

function asTransportError(cause: unknown): TransportError {
  if (cause instanceof TransportError) return cause;

  const message = cause instanceof Error ? cause.message : String(cause);
  return new TransportError('offline', message);
}

export { dispositionOfStatus };
