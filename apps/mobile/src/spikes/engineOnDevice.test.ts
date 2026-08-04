import { describe, expect, it } from 'vitest';
import { runEngineSpike } from './engineOnDevice';

/**
 * This test does not test the engine — `packages/core` already has 186 of its
 * own. It tests the *spike*, and it exists for one reason: on the device the
 * only thing to look at is a screen saying "13 of 13". That is worth nothing
 * unless the 13 expectations are known to be right.
 *
 * Node has full ICU. Every check passing here means the pinned values are the
 * correct ones, so anything that fails on the phone is Hermes and not a typo.
 */
describe('the on-device engine spike', () => {
  const report = runEngineSpike();

  it('passes every check under Node, which is what makes the phone run meaningful', () => {
    const failures = report.checks.filter((check) => !check.passed);
    expect(
      failures.map((check) => `${check.name}: expected ${check.expected}, got ${check.actual}`),
    ).toEqual([]);
  });

  it('recognises that it is not running on Hermes', () => {
    expect(report.runtime).toBe('not Hermes (Node or JSC)');
  });

  it('reports a check for every assertion rather than silently skipping one', () => {
    expect(report.passed + report.failed).toBe(report.checks.length);
    expect(report.checks.length).toBeGreaterThanOrEqual(13);
  });

  it('gives each check a reason, so a red line on the phone explains itself', () => {
    for (const check of report.checks) {
      expect(check.why.length).toBeGreaterThan(0);
    }
  });
});
