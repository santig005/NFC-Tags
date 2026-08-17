/**
 * Spike: can `packages/core` run on the phone?
 *
 * Two questions, and only the first is the one that was asked.
 *
 * 1. **Does Metro resolve it.** Until now the app imported `core` for types
 *    only, through `packages/client`, so the bundler never had to find it —
 *    `status.md` says as much. Every import below is a *value* import, so a
 *    bundle that builds is a bundle that resolved it.
 *
 * 2. **Does Hermes's `Intl` implement what the engine needs.** This is the one
 *    that can kill the idea, and no amount of bundling proves it. `core/time.ts`
 *    rests entirely on `Intl.DateTimeFormat` with an arbitrary `timeZone`,
 *    `hourCycle: 'h23'` and `formatToParts`. Node has full ICU; Hermes on
 *    Android delegates to the platform's, and the two are not the same build.
 *    A missing zone throws, and a `formatToParts` that omits a part throws by
 *    construction in `wallClockAt`.
 *
 * Every expectation here is pinned from the Node/ICU result and asserted in
 * `engineOnDevice.test.ts`. That is the whole point of the arrangement: the
 * test proves the *expectations* are right, so a failure on the device is
 * unambiguously Hermes rather than a typo in this file.
 */

import type { Habit, HabitWindow } from '@nfc-tags/core';
import {
  applyEvent,
  buildProgressMessage,
  computeProgress,
  generateWindows,
  localDateAt,
  resolveLocalDate,
  timeZoneOffset,
  toInstant,
  wallClockAt,
} from '@nfc-tags/core';

export interface Check {
  name: string;
  /** Why this one is here, in the vocabulary of the decision it informs. */
  why: string;
  expected: string;
  actual: string;
  passed: boolean;
}

export interface SpikeReport {
  checks: Check[];
  passed: number;
  failed: number;
  /** Wall-clock cost of one full engine pass, which is the budget question. */
  engineMs: number;
  /** What the runtime says about itself, so a failing report identifies itself. */
  runtime: string;
}

/** No DST, and the zone the stickers will actually be tapped in. */
const TZ = 'America/Bogota';
/** DST, and the case that decides whether the engine can ever leave that zone. */
const DST_TZ = 'Europe/Madrid';

/** 2026-08-02T15:30:00Z. Frozen, because a spike that drifts proves nothing. */
const INSTANT = 1785684600000;

const HYDRATION: Habit = {
  id: 'h1',
  key: 'hydration',
  type: 'count',
  unit: 'ml',
  target_value: 2500,
  step_value: 500,
  schedule: { kind: 'distributed', start: '07:00', end: '20:00', carry_over: true },
  dedupe_seconds: 90,
};

function check(name: string, why: string, expected: unknown, actual: () => unknown): Check {
  const expectedText = JSON.stringify(expected);
  let actualText: string;
  try {
    actualText = JSON.stringify(actual());
  } catch (error) {
    // A throw is the expected shape of failure here: `wallClockAt` throws when
    // Intl omits a part, and an unknown zone throws inside the constructor.
    actualText = `threw: ${error instanceof Error ? error.message : String(error)}`;
  }
  return {
    name,
    why,
    expected: expectedText,
    actual: actualText,
    passed: actualText === expectedText,
  };
}

export function runEngineSpike(): SpikeReport {
  const started = Date.now();
  const checks: Check[] = [];

  // ---- Intl: the foundation everything else stands on -----------------------

  checks.push(
    check(
      'Intl has a zone database',
      'A Hermes build without the tz data throws here, and nothing downstream can work.',
      { year: 2026, month: 8, day: 2, hour: 10, minute: 30, second: 0 },
      () => wallClockAt(INSTANT, TZ),
    ),
  );

  checks.push(
    check(
      'formatToParts returns every part',
      'wallClockAt throws on a missing part rather than guessing. This is that assertion.',
      { year: 2026, month: 8, day: 2, hour: 17, minute: 30, second: 0 },
      () => wallClockAt(INSTANT, DST_TZ),
    ),
  );

  checks.push(
    check(
      'hourCycle h23 gives hour 0 at midnight',
      'time.ts chose h23 because some ICU builds report hour 24. If Hermes ignores it, every day boundary is off by a day.',
      0,
      () => wallClockAt(toInstant('2026-08-02', '00:00', TZ), TZ).hour,
    ),
  );

  checks.push(
    check(
      'offset is correct for a fixed zone',
      'The single primitive the whole file reduces to.',
      -18000000,
      () => timeZoneOffset(INSTANT, TZ),
    ),
  );

  checks.push(
    check(
      'offset follows DST across the year',
      'Madrid is +2 in August and +1 in January. A build with stale tz data returns the same number twice.',
      [7200000, 3600000],
      () => [
        timeZoneOffset(INSTANT, DST_TZ),
        timeZoneOffset(Date.UTC(2026, 0, 15, 12, 0, 0), DST_TZ),
      ],
    ),
  );

  checks.push(
    check(
      'localDateAt agrees with the zone',
      '15:30Z is still the 2nd in Bogota. Getting this wrong files a tap under the wrong day.',
      '2026-08-02',
      () => localDateAt(INSTANT, TZ),
    ),
  );

  checks.push(
    check(
      'resolveLocalDate honours a 04:00 day start',
      'Staying up past midnight must not break yesterday. Pure arithmetic on top of Intl, so it fails only if Intl does.',
      '2026-08-01',
      () => resolveLocalDate(toInstant('2026-08-02', '01:30', TZ), TZ, '04:00'),
    ),
  );

  // ---- The engine proper ----------------------------------------------------

  const plans = generateWindows({ habit: HYDRATION, localDate: '2026-08-02', timezone: TZ });

  checks.push(
    check(
      'generateWindows produces the day',
      '2500 ml in 500 ml steps between 07:00 and 20:00 is five windows, and their instants come from Intl.',
      [5, 1785672000000, 1785718800000],
      () => [plans.length, plans[0]?.opens_at, plans[plans.length - 1]?.due_at],
    ),
  );

  const windows: HabitWindow[] = plans.map((plan, index) => ({
    ...plan,
    id: `w${index}`,
    habit_id: 'h1',
    filled_value: 0,
    status: 'pending',
  }));

  const now = toInstant('2026-08-02', '12:00', TZ);
  const first = applyEvent({
    habit: HYDRATION,
    windows,
    event: { client_event_id: 'e1', source: 'nfc', occurred_at: now },
    now,
  });

  checks.push(
    check(
      'applyEvent fills the first window',
      'The cascade is the single most important rule in the engine (status.md decision 4).',
      { status: 'applied', allocations: [{ window_index: 0, value: 500, satisfied: true }] },
      () => ({
        status: first.status,
        allocations: first.status === 'applied' ? first.allocations : null,
      }),
    ),
  );

  const secondAt = now + 120000;
  const second =
    first.status === 'applied'
      ? applyEvent({
          habit: HYDRATION,
          windows: first.windows,
          event: { client_event_id: 'e2', source: 'nfc', occurred_at: secondAt },
          now: secondAt,
        })
      : first;

  checks.push(
    check(
      'a second tap cascades to the next window',
      'Getting ahead must never read as falling behind.',
      { status: 'applied', allocations: [{ window_index: 1, value: 500, satisfied: true }] },
      () => ({
        status: second.status,
        allocations: second.status === 'applied' ? second.allocations : null,
      }),
    ),
  );

  checks.push(
    check(
      'idempotency holds on device',
      'The key generated at the tap is what makes the spool handoff replay-safe. It has to mean the same thing here.',
      { status: 'duplicate', reason: 'idempotent' },
      () => {
        const result = applyEvent({
          habit: HYDRATION,
          windows: second.status === 'applied' ? second.windows : windows,
          event: { client_event_id: 'e2', source: 'nfc', occurred_at: secondAt + 10000 },
          now: secondAt + 10000,
          recentEvents: [{ client_event_id: 'e2', source: 'nfc', occurred_at: secondAt }],
        });
        return {
          status: result.status,
          reason: result.status === 'duplicate' ? result.reason : null,
        };
      },
    ),
  );

  const progress = computeProgress({
    habit: HYDRATION,
    windows: second.status === 'applied' ? second.windows : windows,
    now: secondAt,
    loggedTotal: 1000,
  });

  checks.push(
    check(
      'computeProgress agrees with the server',
      'behind_by from the windows, done from what was logged (decision 13).',
      { done: 1000, target: 2500, behind_by: 0, remaining: 1500, windows_satisfied: 2 },
      () => ({
        done: progress.done,
        target: progress.target,
        behind_by: progress.behind_by,
        remaining: progress.remaining,
        windows_satisfied: progress.windows_satisfied,
      }),
    ),
  );

  checks.push(
    check(
      'the sentence is byte-identical to the server’s',
      'This is the whole test. Every client displays it verbatim, so if the phone can produce it the server is not needed to say it.',
      '1 L of 2.5 L · on track',
      () => buildProgressMessage({ progress }),
    ),
  );

  const engineMs = Date.now() - started;

  return {
    checks,
    passed: checks.filter((entry) => entry.passed).length,
    failed: checks.filter((entry) => !entry.passed).length,
    engineMs,
    runtime: describeRuntime(),
  };
}

/**
 * Prints the verdict where `adb logcat` can read it.
 *
 * A screen is the wrong instrument for this one: reaching Diagnostics means
 * three taps, and the thing being measured is whether a cold app can do the
 * arithmetic at all.
 */
export function logEngineSpike(): void {
  const report = runEngineSpike();
  const verdict = report.failed === 0 ? 'PASS' : 'FAIL';

  console.log(
    `[engine-spike] ${verdict} ${report.passed}/${report.checks.length} · ` +
      `${report.runtime} · ${report.engineMs}ms`,
  );

  for (const check of report.checks) {
    if (check.passed) continue;
    console.log(
      `[engine-spike] ✗ ${check.name} · expected ${check.expected} · got ${check.actual}`,
    );
  }
}

function describeRuntime(): string {
  const hermes = (
    globalThis as { HermesInternal?: { getRuntimeProperties?: () => Record<string, string> } }
  ).HermesInternal;
  if (!hermes) return 'not Hermes (Node or JSC)';
  const properties = hermes.getRuntimeProperties?.() ?? {};
  const version = properties['OSS Release Version'] ?? 'unknown';
  // Hermes can be built without Intl at all, in which case the engine is a
  // non-starter and the report should say so rather than showing 13 failures.
  const intl = typeof Intl?.DateTimeFormat === 'function' ? 'Intl present' : 'NO Intl';
  return `Hermes ${version} · ${intl}`;
}
