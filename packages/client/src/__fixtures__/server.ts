/**
 * A fake server, faithful to the contract that matters.
 *
 * It reproduces the two behaviours the queue actually depends on: the status
 * classes `apps/api` chose so a client can decide retry policy from the class
 * alone, and idempotency by `client_event_id`. Everything else is scenery.
 */

import type { FetchLike } from '../api.js';

export interface RecordedRequest {
  method: string;
  path: string;
  body: unknown;
}

export interface FakeServerOptions {
  /** Requests fail as if there were no network until this is set false. */
  offline?: boolean;
}

export class FakeServer {
  offline: boolean;
  /** Set to make every request return this status instead of succeeding. */
  failWith: number | null = null;
  /** Tag ids that resolve to no habit, answering `unbound`. */
  readonly unboundTags = new Set<string>();
  readonly requests: RecordedRequest[] = [];
  /** Every `client_event_id` the server has accepted, in order. */
  readonly applied: string[] = [];
  /** Every one it has since been told to reverse. */
  readonly voided: string[] = [];

  constructor(options: FakeServerOptions = {}) {
    this.offline = options.offline ?? false;
  }

  get fetch(): FetchLike {
    return async (input, init) => {
      const path = input.replace(/^https?:\/\/[^/]+/, '');
      const method = init?.method ?? 'GET';
      const body: unknown = init?.body === undefined ? undefined : JSON.parse(init.body);

      if (this.offline) throw new TypeError('fetch failed');

      this.requests.push({ method, path, body });

      if (this.failWith !== null) {
        return reply(this.failWith, { error: 'forced' });
      }

      if (path === '/v1/events') {
        const result = this.log(body as Record<string, unknown>);
        // Mirrors `statusFor` in the real route. Getting this wrong would make
        // every retry-policy test agree with a server that does not exist.
        return reply(statusFor(String(result['status'])), result);
      }
      if (path === '/v1/events/batch') {
        // The batch always answers 200; per-entry outcomes are in the body, so
        // one rejection cannot discard the rest of a day's taps.
        const entries = (body as { events: Record<string, unknown>[] }).events;
        return reply(200, { results: entries.map((entry) => this.log(entry)) });
      }

      const undo = /^\/v1\/events\/(.+)\/void$/.exec(path);
      if (undo) return this.void(decodeURIComponent(undo[1] ?? ''));

      return reply(200, {});
    };
  }

  /** How many distinct taps the server believes happened. */
  get appliedCount(): number {
    return this.applied.length;
  }

  /** Taps the server still counts: applied, minus reversed. */
  get standingCount(): number {
    return this.applied.filter((id) => !this.voided.includes(id)).length;
  }

  private void(target: string) {
    // Nothing to reverse is a 404, and permanently so: the same request cannot
    // start succeeding later, which is what makes it safe to stop retrying.
    if (!this.applied.includes(target)) {
      return reply(404, { error: 'not_found' });
    }

    // Reversing twice is success, not an error — the state is already the one the
    // caller asked for. The client counts it exactly like `duplicate` on a tap.
    const already = this.voided.includes(target);
    if (!already) this.voided.push(target);

    return reply(200, {
      status: already ? 'already_voided' : 'voided',
      habit: { key: 'hydration', name: 'Hydration' },
      progress: {
        done: 0,
        target: 2500,
        unit: 'ml',
        behind_by: 0,
        remaining: 2500,
        next_due_at: null,
        windows_satisfied: 0,
        windows_total: 5,
      },
      message: 'reversed',
      streak_days: 0,
    });
  }

  private log(entry: Record<string, unknown>): Record<string, unknown> {
    const id = String(entry['client_event_id']);
    const tagId = entry['tag_id'];

    if (typeof tagId === 'string' && this.unboundTags.has(tagId)) {
      return { status: 'unbound', message: 'This tag is not linked to a habit yet.', unlocked: [] };
    }

    // Idempotency: the same key never counts twice, however many times it
    // arrives. This is the property the whole retry story rests on.
    if (this.applied.includes(id)) {
      return { status: 'duplicate', message: 'already recorded', unlocked: [] };
    }

    this.applied.push(id);
    return {
      status: 'applied',
      message: 'recorded',
      unlocked: [],
      habit: { key: 'hydration', name: 'Hydration' },
    };
  }
}

/** The same mapping `apps/api/src/routes/events.ts` applies. */
function statusFor(outcome: string): number {
  switch (outcome) {
    case 'applied':
      return 201;
    case 'duplicate':
      return 200;
    case 'unbound':
      return 404;
    default:
      return 422;
  }
}

function reply(status: number, body: unknown) {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  };
}
