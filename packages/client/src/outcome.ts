/**
 * What happened to a request, and whether trying again could change it.
 *
 * This is the single most important distinction in the client. An offline queue
 * that retries the wrong things forever will drain a battery and eventually
 * spam the server; one that retries too few loses taps, which is the failure
 * this whole package exists to prevent.
 *
 * The API was designed to make the call cheap: status codes are chosen so the
 * class alone decides. 2xx means recorded — a `duplicate` already is. 4xx means
 * the request itself is wrong and will be just as wrong in an hour. Everything
 * else — no network, DNS, a 500, a timeout — is the server or the path being
 * temporarily unavailable, and is worth another go.
 */

export type Disposition =
  /** Recorded. Nothing more to do. */
  | 'settled'
  /** Worth sending again later. */
  | 'retry'
  /** The request will never succeed. Stop, and keep it for diagnosis. */
  | 'rejected';

export type FailureKind = 'offline' | 'server' | 'timeout' | 'malformed';

export class TransportError extends Error {
  readonly kind: FailureKind;
  readonly status?: number | undefined;

  constructor(kind: FailureKind, message: string, status?: number) {
    super(message);
    this.name = 'TransportError';
    this.kind = kind;
    this.status = status;
  }

  /**
   * A server that failed to answer says nothing about the request, so the only
   * safe reading is "try again". A server that answered with a 4xx has read it
   * and objected, and repeating it verbatim is pointless.
   */
  get disposition(): Disposition {
    if (this.kind === 'malformed') return 'rejected';
    if (this.status !== undefined && this.status >= 400 && this.status < 500) {
      // 408 and 429 are the two 4xx codes that are explicitly about *now*
      // rather than about the request.
      return this.status === 408 || this.status === 429 ? 'retry' : 'rejected';
    }
    return 'retry';
  }
}

export function dispositionOfStatus(status: number): Disposition {
  if (status >= 200 && status < 300) return 'settled';
  if (status === 408 || status === 429) return 'retry';
  if (status >= 400 && status < 500) return 'rejected';
  return 'retry';
}
