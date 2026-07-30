/**
 * Reading the stopwatch.
 *
 * The native side records instants and nothing else. All arithmetic lives here,
 * where it is pure and testable, because a harness that computed its own deltas
 * inside the window it measures would be lying about the number it reports.
 *
 * Every mark is a millisecond reading of Android's monotonic clock
 * (`SystemClock.elapsedRealtime()`), on the same clock as the process start, so
 * differences are meaningful and absolute values are not.
 */

/** What the native side writes when a mark was never reached. */
export const UNSET = -1;

/**
 * Above this, the process was already alive when the tap arrived.
 *
 * A cold launch puts the activity's `onCreate` a few hundred milliseconds after
 * the process starts; an app opened earlier puts it seconds or minutes later. The
 * boundary is generous because the age is reported alongside the verdict, so an
 * ambiguous run is visible rather than silently classified.
 */
export const COLD_PROCESS_AGE_LIMIT_MS = 3_000;

export interface MarkSet {
  process_start: number;
  attach_base_context: number;
  application_on_create_entry: number;
  application_on_create_exit: number;
  tap_activity_on_create: number;
  tap_id_generated: number;
  spool_written: number;
  toast_requested: number;
  finish_called: number;
}

export interface MetricRecord {
  schema: number;
  recorded_at: number;
  client_event_id: string;
  tag_id: string | null;
  process_name: string;
  isolated_process: boolean;
  debuggable: boolean;
  device: string;
  android_sdk: number;
  failure: string | null;
  marks: MarkSet;
}

export interface Interval {
  label: string;
  /** `null` when either end of the interval was never marked. */
  ms: number | null;
  /** What the interval is made of, so a big number says who to blame. */
  note?: string;
}

export interface Summary {
  /** The process was created to serve this tap. Only a cold run judges Expo. */
  cold: boolean;
  /** How long the process had been alive when the tap landed. */
  processAgeAtTapMs: number | null;
  intervals: Interval[];
  /** `Application.onCreate` start to finish. The number that decides. */
  applicationOnCreateMs: number | null;
  /**
   * Process start to the toast being requested: everything the app is
   * responsible for on a cold tap. The perceived total adds Android's tag
   * dispatch on top, and that part only logcat can tell you.
   */
  coldAppWorkMs: number | null;
  /** Activity start to the toast being requested. The warm anchor. */
  tapWorkMs: number | null;
}

function delta(from: number, to: number): number | null {
  if (from === UNSET || to === UNSET) return null;
  return to - from;
}

/**
 * Turns one record into the breakdown that answers the question.
 *
 * A cold run reports the whole chain, because the point is which stage is
 * expensive. A warm run reports only the activity's own work: the application
 * marks it carries belong to an earlier launch and cannot say anything about the
 * cost of starting Expo.
 */
export function summarise(record: MetricRecord): Summary {
  const m = record.marks;
  const processAgeAtTapMs = delta(m.process_start, m.tap_activity_on_create);
  const cold = processAgeAtTapMs !== null && processAgeAtTapMs <= COLD_PROCESS_AGE_LIMIT_MS;

  const tapIntervals: Interval[] = [
    {
      label: 'activity start → id',
      ms: delta(m.tap_activity_on_create, m.tap_id_generated),
      note: 'UUID.randomUUID, which seeds SecureRandom on first use',
    },
    {
      label: 'id → spool written',
      ms: delta(m.tap_id_generated, m.spool_written),
      note: 'serialise, write, fsync, rename',
    },
    {
      label: 'spool → toast requested',
      ms: delta(m.spool_written, m.toast_requested),
      note: 'queued with the system; appearing on screen is later and only the eye sees it',
    },
    {
      label: 'toast → finish()',
      ms: delta(m.toast_requested, m.finish_called),
    },
  ];

  const intervals: Interval[] = cold
    ? [
        {
          label: 'process start → attachBaseContext',
          ms: delta(m.process_start, m.attach_base_context),
          note: 'zygote fork, class loading, Application constructed',
        },
        {
          label: 'attachBaseContext → onCreate',
          ms: delta(m.attach_base_context, m.application_on_create_entry),
          note: 'startup ContentProviders — no guard in onCreate can avoid these, only a separate process can',
        },
        {
          label: 'Application.onCreate',
          ms: delta(m.application_on_create_entry, m.application_on_create_exit),
          note: 'Expo and React Native initialising. This is the number that decides',
        },
        {
          label: 'onCreate → activity start',
          ms: delta(m.application_on_create_exit, m.tap_activity_on_create),
          note: 'the framework launching TapActivity',
        },
        ...tapIntervals,
      ]
    : tapIntervals;

  return {
    cold,
    processAgeAtTapMs,
    intervals,
    applicationOnCreateMs: delta(m.application_on_create_entry, m.application_on_create_exit),
    coldAppWorkMs: cold ? delta(m.process_start, m.toast_requested) : null,
    tapWorkMs: delta(m.tap_activity_on_create, m.toast_requested),
  };
}

/** Newest first: the last tap is the one being looked for. */
export function byMostRecent(records: MetricRecord[]): MetricRecord[] {
  return [...records].sort((a, b) => b.recorded_at - a.recorded_at);
}

/**
 * The median rather than the mean, over runs where the stage was reached.
 *
 * One cold start that hit a busy CPU should not move the number that decides a
 * stack, and with five samples an outlier is half the mean.
 */
export function medianOf(values: (number | null)[]): number | null {
  const present = values.filter((value): value is number => value !== null).sort((a, b) => a - b);
  if (present.length === 0) return null;

  const middle = Math.floor(present.length / 2);
  if (present.length % 2 === 1) return present[middle] ?? null;

  const lower = present[middle - 1];
  const upper = present[middle];
  if (lower === undefined || upper === undefined) return null;
  return (lower + upper) / 2;
}
