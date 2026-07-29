import { describe, it, expect } from 'vitest';
import { backoffDelay } from './backoff.js';
import { TransportError, dispositionOfStatus } from './outcome.js';

describe('backoff', () => {
  it('doubles each time', () => {
    const delays = [1, 2, 3, 4].map((attempt) => backoffDelay(attempt, { baseMs: 1000 }));
    expect(delays).toEqual([1000, 2000, 4000, 8000]);
  });

  it('stops growing at the ceiling', () => {
    // A phone that has been in a tunnel for six hours must not wake up every
    // second when it surfaces, nor wait a week.
    const delay = backoffDelay(30, { baseMs: 1000, ceilingMs: 60_000 });
    expect(delay).toBe(60_000);
  });

  it('never overflows into something that is not a number', () => {
    const delay = backoffDelay(4000, { baseMs: 1000, ceilingMs: 60_000 });
    expect(Number.isFinite(delay)).toBe(true);
  });

  it('is deterministic unless randomness is asked for', () => {
    expect(backoffDelay(3, { baseMs: 1000 })).toBe(backoffDelay(3, { baseMs: 1000 }));
  });

  it('spreads downwards only, so jitter cannot push past the ceiling', () => {
    const delay = backoffDelay(10, {
      baseMs: 1000,
      ceilingMs: 10_000,
      jitter: 0.5,
      random: () => 1,
    });

    expect(delay).toBe(5000);
    expect(delay).toBeLessThanOrEqual(10_000);
  });

  it('has nothing to wait for before the first failure', () => {
    expect(backoffDelay(0)).toBe(0);
  });
});

describe('what is worth retrying', () => {
  it('treats success as settled', () => {
    expect(dispositionOfStatus(200)).toBe('settled');
    expect(dispositionOfStatus(201)).toBe('settled');
  });

  it('gives up on a request the server understood and refused', () => {
    // 422 and 404 will be exactly as wrong in an hour.
    expect(dispositionOfStatus(422)).toBe('rejected');
    expect(dispositionOfStatus(404)).toBe('rejected');
    expect(dispositionOfStatus(400)).toBe('rejected');
  });

  it('retries the two 4xx codes that are about now rather than the request', () => {
    expect(dispositionOfStatus(408)).toBe('retry');
    expect(dispositionOfStatus(429)).toBe('retry');
  });

  it('retries anything the server failed to answer properly', () => {
    expect(dispositionOfStatus(500)).toBe('retry');
    expect(dispositionOfStatus(503)).toBe('retry');
  });

  it('retries a request that never got a reply at all', () => {
    // No answer says nothing about the request, so the only safe reading is to
    // try again — which is exactly why every write carries an idempotency key.
    expect(new TransportError('offline', 'no network').disposition).toBe('retry');
    expect(new TransportError('timeout', 'took too long').disposition).toBe('retry');
  });

  it('gives up on a reply it cannot parse', () => {
    expect(new TransportError('malformed', 'not json', 200).disposition).toBe('rejected');
  });
});
