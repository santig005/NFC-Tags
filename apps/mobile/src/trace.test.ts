import { describe, expect, it, beforeEach } from 'vitest';
import { clearSpans, mark, recentSpans, slowestByTotal, traced } from './trace';

describe('traced', () => {
  beforeEach(() => clearSpans());

  it('returns what the call returns, unchanged', async () => {
    expect(await traced('x', async () => 42)).toBe(42);
  });

  it('records a call that failed, then rethrows', async () => {
    // The most interesting row on the screen is a call that took four seconds
    // and *then* failed, and a naive wrapper loses exactly that one.
    await expect(
      traced('boom', async () => {
        throw new Error('offline');
      }),
    ).rejects.toThrow('offline');

    const [span] = recentSpans();
    expect(span?.name).toBe('boom');
    expect(span?.failed).toBe('offline');
  });

  it('records depth, so one slow call reads apart from forty nested ones', async () => {
    await traced('outer', async () => {
      await traced('inner', async () => undefined);
    });

    const byName = new Map(recentSpans().map((span) => [span.name, span.depth]));
    expect(byName.get('outer')).toBe(0);
    expect(byName.get('inner')).toBe(1);
  });

  it('unwinds depth even when a call throws', async () => {
    await expect(
      traced('failing', async () => {
        throw new Error('nope');
      }),
    ).rejects.toThrow();

    await traced('after', async () => undefined);
    expect(recentSpans().find((span) => span.name === 'after')?.depth).toBe(0);
  });

  it('lists most recent first', async () => {
    await traced('first', async () => undefined);
    await traced('second', async () => undefined);

    expect(recentSpans().map((span) => span.name)).toEqual(['second', 'first']);
  });

  it('gives siblings launched via Promise.all the same depth', async () => {
    // This is the bug this file exists to fix: depth used to be put back when
    // a span *settled*, so under Promise.all — where several spans are open
    // at once and settle in whatever order their work finishes — the shared
    // counter got read by whichever span happened to settle first, and
    // depths came out essentially random. Settling out of start order is the
    // point of this test: 'slow' finishes last despite starting first.
    const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    await Promise.all([
      traced('slow', async () => {
        await delay(20);
      }),
      traced('fast', async () => {
        await delay(0);
      }),
    ]);

    const byName = new Map(recentSpans().map((span) => [span.name, span.depth]));
    expect(byName.get('slow')).toBe(0);
    expect(byName.get('fast')).toBe(0);
  });

  it('gives a span nested in the synchronous prefix of a parent depth parent+1', async () => {
    // "Synchronous prefix" meaning: the nested traced() call happens before
    // the parent's run() has hit its own first await. This is the ordinary
    // shape of nested tracing (traced('outer', async () => { await
    // traced('inner', ...) })) and is covered above too, but this test names
    // the property directly rather than as a side effect of depth-in-general.
    await traced('outer', async () => {
      await traced('inner', async () => undefined);
    });

    const byName = new Map(recentSpans().map((span) => [span.name, span.depth]));
    expect(byName.get('outer')).toBe(0);
    expect(byName.get('inner')).toBe(1);
  });

  it('returns depth to 0 after everything settles', async () => {
    await Promise.all([
      traced('outer-a', async () => {
        await traced('inner-a', async () => undefined);
      }),
      traced('outer-b', async () => {
        await traced('inner-b', async () => undefined);
      }),
    ]);

    // Depth is internal bookkeeping with no getter, so the way to observe
    // that it settled back to 0 is that the next span, run after everything
    // above has finished, is recorded as top-level.
    await traced('after-all', async () => undefined);
    expect(recentSpans().find((span) => span.name === 'after-all')?.depth).toBe(0);
  });

  it('unwinds depth synchronously even when a call throws, so a sibling built alongside it is unaffected', async () => {
    // The existing "unwinds depth even when a call throws" test above covers
    // depth returning to 0 for a later, sequential call. This covers the new
    // part: restoration happens synchronously around run(), not in a finally
    // around the settle. Built together via Promise.all — same as the
    // sibling-depth test above — so 'sibling' is constructed in the same
    // synchronous prefix as 'throws', and must not see any depth left over
    // from 'throws' failing.
    const [throwsResult, siblingResult] = await Promise.allSettled([
      traced('throws', async () => {
        throw new Error('nope');
      }),
      traced('sibling', async () => undefined),
    ]);

    expect(throwsResult.status).toBe('rejected');
    expect(siblingResult.status).toBe('fulfilled');

    const byName = new Map(recentSpans().map((span) => [span.name, span.depth]));
    expect(byName.get('throws')).toBe(0);
    expect(byName.get('sibling')).toBe(0);

    await traced('after', async () => undefined);
    expect(recentSpans().find((span) => span.name === 'after')?.depth).toBe(0);
  });
});

describe('slowestByTotal', () => {
  beforeEach(() => clearSpans());

  it('ranks by total time, not by the worst single call', async () => {
    // Forty requests of 150 ms and one of six seconds are the same six seconds
    // and want opposite fixes. Only the count tells them apart.
    for (let i = 0; i < 4; i += 1) mark('many small', 150);
    mark('one big', 500);

    const [top, second] = slowestByTotal();
    expect(top?.name).toBe('many small');
    expect(top?.count).toBe(4);
    expect(top?.total).toBe(600);
    expect(second?.name).toBe('one big');
    expect(second?.worst).toBe(500);
  });
});
