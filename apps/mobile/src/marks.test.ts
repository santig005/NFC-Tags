import { describe, expect, it } from 'vitest';
import type { MarkSet, MetricRecord } from './marks';
import { byMostRecent, medianOf, summarise, UNSET } from './marks';

/**
 * All instants are fixed. Nothing here reads a clock, which is the same rule the
 * engine follows: a measurement harness whose tests depend on the time they run
 * at cannot be trusted about time.
 */
const coldMarks: MarkSet = {
  process_start: 1_000,
  attach_base_context: 1_040,
  application_on_create_entry: 1_070,
  application_on_create_exit: 1_190,
  tap_activity_on_create: 1_220,
  tap_id_generated: 1_226,
  spool_written: 1_234,
  toast_requested: 1_236,
  finish_called: 1_237,
};

function record(marks: Partial<MarkSet> = {}, over: Partial<MetricRecord> = {}): MetricRecord {
  return {
    schema: 1,
    recorded_at: 1_700_000_000_000,
    client_event_id: 'evt-1',
    tag_id: 'k3n9fj2mq7x1',
    process_name: 'dev.nfctags.mobile',
    isolated_process: false,
    debuggable: false,
    device: 'Test Device',
    android_sdk: 36,
    failure: null,
    marks: { ...coldMarks, ...marks },
    ...over,
  };
}

describe('summarise', () => {
  it('reads a cold run as cold and reports the whole chain', () => {
    const summary = summarise(record());

    expect(summary.cold).toBe(true);
    expect(summary.processAgeAtTapMs).toBe(220);
    expect(summary.applicationOnCreateMs).toBe(120);
    // Process start through to the toast being asked for.
    expect(summary.coldAppWorkMs).toBe(236);
    expect(summary.tapWorkMs).toBe(16);
  });

  it('breaks the cold chain into stages that name who is responsible', () => {
    const labelled = summarise(record()).intervals.map((interval) => [interval.label, interval.ms]);

    expect(labelled).toEqual([
      ['process start → attachBaseContext', 40],
      ['attachBaseContext → onCreate', 30],
      ['Application.onCreate', 120],
      ['onCreate → activity start', 30],
      ['activity start → id', 6],
      ['id → spool written', 8],
      ['spool → toast requested', 2],
      ['toast → finish()', 1],
    ]);
  });

  it('treats a long-lived process as warm', () => {
    const warm = summarise(
      record({
        tap_activity_on_create: 900_000,
        tap_id_generated: 900_004,
        spool_written: 900_010,
        toast_requested: 900_011,
        finish_called: 900_012,
      }),
    );

    expect(warm.cold).toBe(false);
    expect(warm.processAgeAtTapMs).toBe(899_000);
  });

  it('refuses to report cold app work for a warm run', () => {
    // The application marks belong to a launch that happened long before this
    // tap, so a total anchored on the process start would be minutes of nothing.
    const warm = summarise(record({ tap_activity_on_create: 900_000, toast_requested: 900_011 }));

    expect(warm.coldAppWorkMs).toBeNull();
    expect(warm.tapWorkMs).toBe(11);
    expect(warm.intervals.map((interval) => interval.label)).toEqual([
      'activity start → id',
      'id → spool written',
      'spool → toast requested',
      'toast → finish()',
    ]);
  });

  it('reports a stage that was never reached as unknown rather than as zero', () => {
    // A failed spool write leaves the mark unset; calling that 0 ms would read as
    // an impossibly fast success.
    const failed = summarise(record({ spool_written: UNSET }));
    const byLabel = new Map(failed.intervals.map((interval) => [interval.label, interval.ms]));

    expect(byLabel.get('id → spool written')).toBeNull();
    expect(byLabel.get('spool → toast requested')).toBeNull();
    expect(failed.coldAppWorkMs).toBe(236);
  });

  it('reports missing application marks as unknown, which is how a broken manifest shows up', () => {
    const orphaned = summarise(
      record({
        attach_base_context: UNSET,
        application_on_create_entry: UNSET,
        application_on_create_exit: UNSET,
      }),
    );

    expect(orphaned.applicationOnCreateMs).toBeNull();
    expect(orphaned.cold).toBe(true);
    expect(orphaned.coldAppWorkMs).toBe(236);
  });
});

describe('byMostRecent', () => {
  it('puts the last tap first', () => {
    const ordered = byMostRecent([
      record({}, { client_event_id: 'a', recorded_at: 10 }),
      record({}, { client_event_id: 'c', recorded_at: 30 }),
      record({}, { client_event_id: 'b', recorded_at: 20 }),
    ]);

    expect(ordered.map((entry) => entry.client_event_id)).toEqual(['c', 'b', 'a']);
  });
});

describe('medianOf', () => {
  it('ignores stages that were never reached', () => {
    expect(medianOf([10, null, 20, 30])).toBe(20);
  });

  it('averages the middle pair for an even count', () => {
    expect(medianOf([10, 20, 30, 40])).toBe(25);
  });

  it('is unmoved by a single outlier, which is why it is not the mean', () => {
    expect(medianOf([100, 104, 108, 112, 900])).toBe(108);
  });

  it('has nothing to say about nothing', () => {
    expect(medianOf([])).toBeNull();
    expect(medianOf([null, null])).toBeNull();
  });
});
