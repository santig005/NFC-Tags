/**
 * When to try a failed send again.
 *
 * Exponential with a ceiling, and deterministic unless a jitter source is
 * supplied. Determinism matters here for the same reason the engine takes `now`
 * as a parameter: a retry policy that cannot be asserted on is a retry policy
 * nobody knows the behaviour of.
 *
 * The ceiling is what keeps a phone that has been in a tunnel for six hours
 * from waking up every second, while still syncing promptly once it surfaces.
 */

export interface BackoffOptions {
  /** Delay after the first failure. Defaults to 5s. */
  baseMs?: number;
  /** Longest a retry will ever be deferred. Defaults to 30 minutes. */
  ceilingMs?: number;
  /**
   * Fraction of the delay to spread randomly, 0..1. Defaults to 0 — the caller
   * supplies randomness explicitly, so tests stay deterministic.
   */
  jitter?: number;
  random?: () => number;
}

const DEFAULT_BASE_MS = 5_000;
const DEFAULT_CEILING_MS = 30 * 60 * 1000;

/**
 * Delay before attempt number `attempts` (1 = the first failure has happened).
 * Never negative, never past the ceiling.
 */
export function backoffDelay(attempts: number, options: BackoffOptions = {}): number {
  const base = options.baseMs ?? DEFAULT_BASE_MS;
  const ceiling = options.ceilingMs ?? DEFAULT_CEILING_MS;
  const jitter = options.jitter ?? 0;
  const random = options.random ?? Math.random;

  if (attempts <= 0) return 0;

  // Capped before the multiply so a long-offline queue cannot overflow into
  // Infinity and produce a NaN deadline.
  const exponent = Math.min(attempts - 1, 20);
  const delay = Math.min(base * 2 ** exponent, ceiling);

  if (jitter <= 0) return delay;

  // Spread downwards only: jitter must never push a retry past the ceiling.
  const spread = delay * Math.min(jitter, 1);
  return Math.max(0, Math.round(delay - spread * random()));
}
