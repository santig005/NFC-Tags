/**
 * Where the time goes.
 *
 * The Stickers screen takes about six seconds to load and nobody can say why.
 * The candidates are not close together — a slow request, a slow engine pass, a
 * database open, or several of them in series — and each has a different fix.
 * Guessing between them is how you end up optimising the one that was already
 * fast.
 *
 * So: named spans, recorded as they happen, kept in memory and shown on the
 * Diagnostics screen next to the tap stopwatch. Deliberately not a logging
 * framework.
 *
 *  - **In memory only.** A release build strips `console.*`, so logcat is not an
 *    option, and writing to disk would put I/O inside the thing being measured.
 *  - **A ring buffer.** Bounded, so leaving it on forever costs a fixed amount of
 *    memory rather than a growing one.
 *  - **Always on.** An instrument you have to switch on is one that is off when
 *    the problem happens. The cost is a `Date.now()` per span.
 *
 * Nested spans are recorded flat, with a depth, which is enough to read "the six
 * seconds were one request" apart from "the six seconds were forty requests".
 */

export interface Span {
  name: string;
  /** Milliseconds from start to settle, including a rejection. */
  ms: number;
  /** When it started, so a sequence can be read in order. */
  at: number;
  /** How many spans were already open when this one started. */
  depth: number;
  /** Set when the traced call threw. The failure is part of the timing. */
  failed?: string;
}

const CAPACITY = 200;

const spans: Span[] = [];

/**
 * How many spans are open, in the synchronous sense — see `traced` below.
 * Not a true call-stack depth: React Native has no `AsyncLocalStorage` /
 * `async_hooks`, so there is no ambient context to carry a real parent across
 * an `await`. This is the best a single shared counter can do.
 */
let current = 0;

/**
 * Times an async call and records it.
 *
 * Returns whatever the call returns and rethrows whatever it throws — an
 * instrument that changes behaviour is worse than no instrument, because it
 * makes every measurement suspect.
 *
 * Depth is bracketed around the *synchronous* part of calling `run` only:
 * `current` is bumped, `run` is invoked, and `current` is put back in a
 * `finally` that fires as soon as that call returns — which, for an async
 * function, is at its first `await` (or immediately, if it never awaits).
 * The timings still cover the full call, settle included; only the depth
 * bookkeeping is scoped this narrowly.
 *
 * That narrow scope is the fix for the bug this used to have: depth was
 * previously put back when the span *settled*, in a `finally` around the
 * whole `await`. Under `Promise.all`, several spans are open at once and
 * settle in whatever order their work finishes, so the shared counter got
 * read by whichever span happened to settle first — depths came out
 * essentially random. Siblings built with `Promise.all` are constructed one
 * after another, *synchronously*, before any of them can settle, so
 * restoring `current` synchronously means every sibling reads the same
 * parent, and a call nested in another span's synchronous prefix (the usual
 * case: `traced('outer', async () => { await traced('inner', ...) })`)
 * still reads the correct parent+1.
 *
 * What this does NOT fix: a `traced()` call made *after* an `await` inside
 * another traced call's `run` has no way back to that call's depth — by the
 * time it runs, `current` has already been restored to whatever the
 * surrounding code left it at, which may have nothing to do with it. That
 * call just reads whatever `current` is at that moment. Fixing that needs an
 * ambient async context, which doesn't exist here. The timings are unaffected
 * either way; only the nesting shown in the trace can be misleading in that
 * one case, same as before, just for a narrower reason.
 */
export async function traced<T>(name: string, run: () => Promise<T>): Promise<T> {
  const at = Date.now();
  const parent = current;
  current = parent + 1;

  try {
    let running: Promise<T>;
    try {
      running = run();
    } finally {
      current = parent;
    }

    const result = await running;
    record({ name, ms: Date.now() - at, at, depth: parent });
    return result;
  } catch (cause) {
    // Recorded before rethrowing: a call that took four seconds and then failed
    // is the most interesting row on the screen, and the one a naive wrapper
    // loses.
    record({
      name,
      ms: Date.now() - at,
      at,
      depth: parent,
      failed: cause instanceof Error ? cause.message : String(cause),
    });
    throw cause;
  }
}

/**
 * Something that went wrong without anything throwing.
 *
 * For a path that is deliberately allowed to fail — a mirror, a best-effort
 * refresh — where swallowing the error is right and losing it is not. It lands
 * in Diagnostics beside the timings, in the colour a failure gets, which is the
 * one place somebody goes when a number on a screen disagrees with reality.
 */
export function note(name: string, detail: string): void {
  record({ name, ms: 0, at: Date.now(), depth: 0, failed: detail });
}

/** For work that is not a single call — a screen's whole render pass. */
export function mark(name: string, ms: number): void {
  record({ name, ms, at: Date.now() - ms, depth: 0 });
}

/** Most recent first, which is the order anyone reading this wants. */
export function recentSpans(): Span[] {
  return [...spans].reverse();
}

/**
 * The slowest name, with how often it ran.
 *
 * A total rather than a maximum: forty requests of 150 ms and one of six
 * seconds are the same six seconds and want opposite fixes, and only the count
 * tells them apart.
 */
export function slowestByTotal(): { name: string; total: number; count: number; worst: number }[] {
  const byName = new Map<string, { total: number; count: number; worst: number }>();

  for (const span of spans) {
    const entry = byName.get(span.name) ?? { total: 0, count: 0, worst: 0 };
    entry.total += span.ms;
    entry.count += 1;
    entry.worst = Math.max(entry.worst, span.ms);
    byName.set(span.name, entry);
  }

  return [...byName.entries()]
    .map(([name, entry]) => ({ name, ...entry }))
    .sort((a, b) => b.total - a.total);
}

export function clearSpans(): void {
  spans.length = 0;
  current = 0;
}

function record(span: Span): void {
  spans.push(span);
  if (spans.length > CAPACITY) spans.shift();
}
