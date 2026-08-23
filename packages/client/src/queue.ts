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
import type {
  Correction,
  LogEventRequestInput,
  LogEventResponse,
  VoidEventResponse,
} from '@nfc-tags/schemas';
import type { ApiClient } from './api.js';
import type { BackoffOptions } from './backoff.js';
import { backoffDelay } from './backoff.js';
import { TransportError } from './outcome.js';
import type { QueuedEvent, QueueStorage } from './storage.js';
import { voidEntryId } from './storage.js';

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
  /**
   * The envelope that marks this as a deliberate edit to a past day.
   *
   * Never defaulted and never derived: the queue cannot tell a hand-made
   * correction from a tap that sat in it for two days, because the two have
   * identical timestamps. Only a caller that knows a person pressed something
   * may pass this, which is what keeps `docs/editing-a-past-day.md` §1's claim —
   * that no automatic path can emit one — true on this side of the boundary.
   */
  correction?: Correction | undefined;
}

/** What `store` stamped an entry with, so a local copy can match it exactly. */
export interface StoredEntry {
  client_event_id: string;
  occurred_at: number;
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

export type UndoResult =
  /** Reversed on the server. `response` carries the corrected progress. */
  | { status: 'undone'; client_event_id: string; response: VoidEventResponse }
  /**
   * Dropped before it was ever sent. Distinct from `undone` because nothing
   * reached the server and nothing needs to: there is no reversal to sync, and
   * telling the user something is pending would be a lie.
   */
  | { status: 'cancelled'; client_event_id: string }
  /** The reversal is stored and will be sent. The undo is not lost. */
  | { status: 'queued'; client_event_id: string; reason: string }
  /** The server refused the reversal, and will refuse it again. */
  | { status: 'rejected'; client_event_id: string; reason: string; http_status?: number }
  /** No such entry on this device — already pruned, or never here. */
  | { status: 'not_found'; client_event_id: string };

/**
 * What `reverse` can answer.
 *
 * `UndoResult` minus the two outcomes that only exist because `undo` looked the
 * entry up first: there is nothing local to cancel and nothing to fail to find.
 */
export type ReverseResult = Extract<UndoResult, { status: 'undone' | 'queued' | 'rejected' }>;

export interface DrainOptions {
  /**
   * Habit keys whose entries must not be sent yet.
   *
   * The ordering rule from goals-that-evolve decision 7. A habit written on the
   * device and not yet replicated means the server would answer 422 for any
   * event referring to it — and this queue treats a 422 as permanent. So the
   * caller sweeps habits first and names here the ones that did not land.
   *
   * Entries addressed by `tag_id` rather than `habit_key` are not held by this
   * set — they are held by `holdTags`, below.
   */
  hold?: ReadonlySet<string> | undefined;
  /**
   * Tag ids whose entries must not be sent yet.
   *
   * The same rule as `hold`, arrived at later and for the same reason. This used
   * to say that a tag needed no holding, because the server resolved every
   * sticker through a binding it had minted itself — so a tag it did not know
   * meant a sticker somebody had retired, and `unbound` was the right permanent
   * answer.
   *
   * That stopped being true when ids started being minted on the device. A
   * sticker the server has simply not been told about yet is indistinguishable,
   * from here, from one it has refused — and `unbound` is permanent, so the
   * first tap on a brand new sticker would be rejected for good rather than
   * retried after the binding lands.
   */
  holdTags?: ReadonlySet<string> | undefined;
}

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
   * Stores an entry durably and stops there.
   *
   * Split out of `tap` because a caller that owns its own copy of the log has no
   * reason to wait for a network it expects to be absent. `tap` awaits the send,
   * which with an unreachable server means up to the client's whole timeout —
   * and on this system an unreachable server is the normal state, so the primary
   * action on the primary screen sat spinning while the number it was about had
   * already been decided locally.
   *
   * What comes back is what the entry was stamped with, so the local row can
   * carry the same id and the same instant the server will eventually be told
   * about. Deriving either again would let the two disagree.
   */
  async store(input: TapInput): Promise<StoredEntry> {
    const at = this.now();
    const entry: QueuedEvent = {
      client_event_id: this.newId(),
      kind: 'log',
      tag_id: input.tag_id,
      habit_key: input.habit_key,
      value: input.value,
      source: input.source ?? 'nfc',
      occurred_at: input.occurred_at ?? at,
      ...(input.correction === undefined ? {} : { correction: input.correction }),
      status: 'pending',
      attempts: 0,
      next_attempt_at: at,
    };

    await this.storage.append(entry);
    return { client_event_id: entry.client_event_id, occurred_at: entry.occurred_at };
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
      kind: 'log',
      tag_id: input.tag_id,
      habit_key: input.habit_key,
      value: input.value,
      source: input.source ?? 'nfc',
      occurred_at: input.occurred_at ?? at,
      ...(input.correction === undefined ? {} : { correction: input.correction }),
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
   * Takes an entry back.
   *
   * Two genuinely different situations, and conflating them would break one of
   * them. An entry still waiting in the queue has never been seen by the server,
   * so the honest undo is to drop it: sending it and then reversing it would
   * record something that did not happen and then unrecord it, over a connection
   * that may not exist for either half. An entry already accepted needs a
   * reversal, and that reversal has to survive being offline exactly as the tap
   * did — so it is queued, not fired and forgotten.
   *
   * Because a reversal is only ever queued for an entry the server already has,
   * it can never overtake what it reverses.
   */
  async undo(clientEventId: string): Promise<UndoResult> {
    const entry = await this.storage.find(clientEventId);
    if (!entry) return { status: 'not_found', client_event_id: clientEventId };

    // Never reached the server — or was refused by it, which leaves nothing
    // applied to reverse. Either way this is a local matter.
    if (entry.status !== 'sent') {
      await this.storage.update(clientEventId, { status: 'cancelled' });
      return { status: 'cancelled', client_event_id: clientEventId };
    }

    return this.reverse(clientEventId, entry.source);
  }

  /**
   * Reverses an entry this device may know nothing about.
   *
   * `undo` can only act on what the queue still holds, and for any day older
   * than the prune horizon that is nothing — the entry was pruned, or arrived in
   * a snapshot and was never queued here at all. Those were falling through to a
   * direct call that needed connectivity, which meant the escape hatch closed
   * exactly on the days it exists for (docs/editing-a-past-day.md §3).
   *
   * So this appends the reversal unconditionally and lets the drain deliver it.
   * That is safe for the same reason a void needs no correction envelope: **there
   * is no automatic void.** Nothing emits one but a person pressing undo, so
   * there is no ambiguity for a check to resolve, and a reversal the server
   * cannot match is a 404 — permanent, marked, and never retried.
   *
   * `source` is the reversed entry's own when the caller knows it. Nothing sends
   * it; it is stored so the queue row says where the thing being taken back came
   * from, and `manual` is the truthful default because a person pressed a button.
   */
  async reverse(clientEventId: string, source: EventSource = 'manual'): Promise<ReverseResult> {
    const at = this.now();
    const undoId = voidEntryId(clientEventId);

    // The id is derived from the target, so a double-pressed undo button appends
    // once: `append` keeps the first write.
    await this.storage.append({
      client_event_id: undoId,
      kind: 'void',
      target_client_event_id: clientEventId,
      source,
      occurred_at: at,
      status: 'pending',
      attempts: 0,
      next_attempt_at: at,
    });

    try {
      const response = await this.api.voidEvent(clientEventId);
      await this.storage.update(undoId, { status: 'sent', attempts: 1 });
      return { status: 'undone', client_event_id: clientEventId, response };
    } catch (cause) {
      const error = asTransportError(cause);
      // Read back rather than assumed: an undo pressed twice finds the first
      // reversal's attempt count here, and resetting it would restart the
      // backoff on every press.
      const stored = (await this.storage.find(undoId)) ?? {
        client_event_id: undoId,
        kind: 'void' as const,
        target_client_event_id: clientEventId,
        source,
        occurred_at: at,
        status: 'pending' as const,
        attempts: 0,
        next_attempt_at: at,
      };
      await this.recordFailure(stored, error, at);

      if (error.disposition === 'rejected') {
        return {
          status: 'rejected',
          client_event_id: clientEventId,
          reason: error.message,
          ...(error.status === undefined ? {} : { http_status: error.status }),
        };
      }

      return { status: 'queued', client_event_id: clientEventId, reason: error.message };
    }
  }

  /**
   * Sends everything due. Safe to call on any signal — connectivity regained, a
   * `WorkManager` job, app foregrounded — because it is idempotent and
   * self-limiting.
   */
  async drain(options: DrainOptions = {}): Promise<DrainResult> {
    const held = options.hold ?? new Set<string>();
    const heldTags = options.holdTags ?? new Set<string>();

    // Two drains racing would send the same entries twice. Harmless thanks to
    // the idempotency key, but it wastes a radio wake-up, which on a phone is
    // the expensive part.
    if (this.draining) {
      return { sent: 0, rejected: 0, remaining: await this.storage.pendingCount(), responses: [] };
    }
    this.draining = true;

    try {
      const at = this.now();
      const queued = await this.storage.due(at, MAX_BATCH);
      if (queued.length === 0) {
        return {
          sent: 0,
          rejected: 0,
          remaining: await this.storage.pendingCount(),
          responses: [],
        };
      }

      // Reversals go one at a time: there is no batch endpoint for them, and
      // there does not need to be — undoing is rare by nature.
      const reversals = queued.filter((entry) => entry.kind === 'void');
      // Entries for a habit the server has not been told about yet stay put.
      //
      // Sending one produces a 422 for an unknown habit, which this queue marks
      // `rejected` and never retries — so a habit created offline would
      // permanently lose every entry logged against it before the habit itself
      // landed. Holding them back costs a drain; not holding them costs the
      // entries. See goals-that-evolve decision 7.
      const due = queued.filter(
        (entry) =>
          entry.kind !== 'void' &&
          !(entry.habit_key !== undefined && held.has(entry.habit_key)) &&
          !(entry.tag_id !== undefined && heldTags.has(entry.tag_id)),
      );
      const reversed = await this.drainReversals(reversals, at);

      if (due.length === 0) {
        return {
          sent: reversed.sent,
          rejected: reversed.rejected,
          remaining: await this.storage.pendingCount(),
          responses: [],
        };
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
          sent: reversed.sent,
          rejected: reversed.rejected + (error.disposition === 'rejected' ? due.length : 0),
          remaining: await this.storage.pendingCount(),
          responses: [],
        };
      }

      let sent = reversed.sent;
      let rejected = reversed.rejected;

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

  /**
   * Sends queued reversals.
   *
   * `already_voided` counts as success for the same reason `duplicate` does on a
   * tap: the server is in the state the caller wanted, which is all the queue was
   * ever trying to achieve.
   */
  private async drainReversals(
    reversals: QueuedEvent[],
    at: number,
  ): Promise<{ sent: number; rejected: number }> {
    let sent = 0;
    let rejected = 0;

    for (const entry of reversals) {
      const target = entry.target_client_event_id;

      // A reversal with nothing to reverse cannot become valid later.
      if (!target) {
        await this.storage.update(entry.client_event_id, {
          status: 'rejected',
          attempts: entry.attempts + 1,
          last_error: 'void entry has no target',
        });
        rejected += 1;
        continue;
      }

      try {
        await this.api.voidEvent(target);
        await this.storage.update(entry.client_event_id, {
          status: 'sent',
          attempts: entry.attempts + 1,
        });
        sent += 1;
      } catch (cause) {
        const error = asTransportError(cause);
        await this.recordFailure(entry, error, at);
        if (error.disposition === 'rejected') rejected += 1;
      }
    }

    return { sent, rejected };
  }

  pendingCount(): Promise<number> {
    return this.storage.pendingCount();
  }

  /**
   * Puts stalled entries back in the queue.
   *
   * The counterpart to giving up, and the reason giving up is now safe. Nothing
   * about a stalled entry is wrong — the server was simply never reachable long
   * enough to hear it — so the answer is to try again when there is reason to
   * think that changed: a sync the user asked for, a network that came back.
   *
   * Attempts reset, because the backoff they accumulated was measuring an
   * outage that is over.
   */
  async resume(): Promise<number> {
    const at = this.now();
    const stalled = (await this.storage.all()).filter((entry) => entry.status === 'stalled');

    for (const entry of stalled) {
      await this.storage.update(entry.client_event_id, {
        status: 'pending',
        attempts: 0,
        next_attempt_at: at,
      });
    }

    return stalled.length;
  }

  /**
   * Brings forward every retry a backoff is still holding.
   *
   * The counterpart to `resume` for entries that never gave up, and the same
   * argument: the ladder is a guess about a server that was not answering, and
   * somebody pressing a button is better information than the guess. Without
   * this, a queue that backed off to its half-hour ceiling ignores the button
   * entirely — the drain finds nothing due, sends nothing, and the screen shows
   * last week's error as though it had just happened.
   *
   * Only for a sync a person asked for. An automatic run must keep honouring
   * the ladder, or a phone whose server is off spends every foreground and every
   * background wake-up discovering that again.
   */
  async retryNow(): Promise<number> {
    const at = this.now();
    const held = (await this.storage.all()).filter(
      (entry) => entry.status === 'pending' && entry.next_attempt_at > at,
    );

    for (const entry of held) {
      await this.storage.update(entry.client_event_id, { attempts: 0, next_attempt_at: at });
    }

    return held.length;
  }

  /** Entries this device stopped retrying. Not refusals — see `resume`. */
  async stalledCount(): Promise<number> {
    return (await this.storage.all()).filter((entry) => entry.status === 'stalled').length;
  }

  /** Drops entries already safely sent. Rejected ones stay, for diagnosis. */
  prune(olderThanMs: number): Promise<number> {
    return this.storage.prune(this.now() - olderThanMs);
  }

  private async recordFailure(
    entry: QueuedEvent,
    error: TransportError,
    at: number,
  ): Promise<void> {
    const attempts = entry.attempts + 1;

    if (error.disposition === 'rejected') {
      await this.storage.update(entry.client_event_id, {
        status: 'rejected',
        attempts,
        last_error: error.message,
      });
      return;
    }

    // Giving up on *retrying* is not giving up on the tap, and this used to
    // write `rejected` for both — which is how five real taps were lost on the
    // device this was first measured on. They sat in the local log, counted on
    // screen, and were unreachable to every future drain, because `rejected`
    // means the server refused it and the drain rightly never looks at those
    // again. The transport failing is not a verdict on the entry.
    //
    // `stalled` is the same "stop burning battery" behaviour with the meaning
    // kept separate: not retried on its own, resumable on demand, and countable
    // so a screen can say so instead of the entry vanishing quietly.
    if (attempts >= this.maxAttempts) {
      await this.storage.update(entry.client_event_id, {
        status: 'stalled',
        attempts,
        last_error: `stopped retrying after ${attempts} attempts: ${error.message}`,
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
    // Read from the stored entry rather than rebuilt here, so a correction that
    // drains three days after it was made still carries the moment it was made
    // and the date the person meant — neither of which survives anywhere else.
    ...(entry.correction === undefined ? {} : { correction: entry.correction }),
  };
}

function asTransportError(cause: unknown): TransportError {
  if (cause instanceof TransportError) return cause;

  const message = cause instanceof Error ? cause.message : String(cause);
  return new TransportError('offline', message);
}
