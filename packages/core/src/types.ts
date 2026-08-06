/**
 * Domain types shared by every consumer of the engine.
 *
 * Two conventions hold throughout the package:
 *  - `Instant` is always epoch milliseconds (absolute, timezone-free).
 *  - `LocalDate` / `LocalTime` are always wall-clock values in the *user's*
 *    timezone. They are meaningless without the timezone that produced them.
 */

/** Epoch milliseconds. */
export type Instant = number;

/** Wall-clock date in the user's timezone, `YYYY-MM-DD`. */
export type LocalDate = string;

/** Wall-clock time in the user's timezone, `HH:MM`. `24:00` means end of day. */
export type LocalTime = string;

/** ISO weekday, 1 = Monday … 7 = Sunday. */
export type Weekday = 1 | 2 | 3 | 4 | 5 | 6 | 7;

export type HabitType = 'count' | 'deadline' | 'fixed_times' | 'limit' | 'periodic' | 'quota';

export type WindowStatus = 'pending' | 'satisfied' | 'missed' | 'skipped';

export type EventSource = 'nfc' | 'widget' | 'manual' | 'notification' | 'shortcut' | 'api';

/**
 * Sources that represent deliberate user intent rather than a hardware tap.
 * These bypass the anti-bounce debounce window: logging two servings in a row
 * on purpose must never be silently swallowed.
 */
export const DELIBERATE_SOURCES: readonly EventSource[] = ['manual', 'widget', 'notification'];

/**
 * Sources that can only reach a server through a device's own durable spool.
 *
 * A different axis from `DELIBERATE_SOURCES`, which is about intent. This is
 * about *who already accepted the event*: for these, the device's engine counted
 * the tap when it happened, so a server refusing it as too old is a replica
 * vetoing data its own writer accepted — permanent divergence, with nothing on
 * screen to say so. The horizon is kept for `api` and `shortcut`, which is what
 * a browser, an iOS Shortcut or a replayed request can reach, and where it is
 * still doing the job it was written for.
 *
 * Being on this list is not an upgrade to a correction. A stale tap stays a
 * stale tap: it keeps its own timestamp and is never marked as entered by hand.
 */
export const SPOOLED_SOURCES: readonly EventSource[] = [
  'nfc',
  'widget',
  'notification',
  'manual',
];

/**
 * How far back the ordinary logging path still accepts an entry, in hours.
 *
 * Here rather than beside the check that reads it, because a screen has to be
 * able to say *which* path a write to a past day would take before it takes it,
 * and a second copy of this number in the app is exactly the defect being fixed
 * (goals-that-evolve §5.4). It is a fallback: every habit built through the
 * schema carries its own value, and this only answers for one that does not.
 */
export const DEFAULT_BACKFILL_HOURS = 36;

export type Schedule =
  /** Spread `target_value` across the day in `step_value` sized windows. */
  | {
      kind: 'distributed';
      /** `HH:MM`, or the symbolic `'wake'` resolved against the user's wake time. */
      start: LocalTime | 'wake';
      end: LocalTime;
      /** When false, surplus never flows into later windows. Defaults to true. */
      carry_over?: boolean;
    }
  /** One window that must be satisfied before `due_at`. */
  | { kind: 'deadline'; opens_at: LocalTime; due_at: LocalTime }
  /** One window per listed time, each expiring `grace_minutes` later. */
  | { kind: 'fixed_times'; times: LocalTime[]; grace_minutes?: number }
  /** A daily ceiling rather than a goal. */
  | { kind: 'limit'; max_value: number; window: 'day' }
  /** Recurs every `every_days` days, anchored on the last completion. */
  | { kind: 'periodic'; every_days: number; preferred_time?: LocalTime }
  /**
   * N times within a period, on no particular days — a gym target, say.
   * Unlike every other kind, its window spans the whole period rather than a
   * day, and urgency comes from days left versus sessions left.
   */
  | {
      kind: 'quota';
      period: 'week' | 'month';
      target_count: number;
      /** ISO weekday the week begins on. Defaults to Monday. */
      week_starts_on?: Weekday;
      /** When the daily nudge is anchored. Defaults to 18:00. */
      preferred_time?: LocalTime;
    };

export interface ReminderConfig {
  /**
   * Wall-clock times to nudge at, when the window is still pending.
   *
   * This is the natural way to say "remind me at 20:00 if I have not done it
   * yet", which as an offset would have to be written as some number of minutes
   * before an arbitrary end-of-day deadline. When present it replaces
   * `offsets_minutes` entirely.
   */
  at?: LocalTime[];
  /** Minutes relative to `due_at`. Negative fires before, positive after. */
  offsets_minutes: number[];
  max_per_window?: number;
  max_per_day?: number;
  respect_quiet_hours?: boolean;
  escalate?: boolean;
  auto_mute_after_ignored?: number;
}

export interface Habit {
  id: string;
  key: string;
  type: HabitType;
  schedule: Schedule;
  unit?: string | null;
  target_value?: number | null;
  step_value?: number | null;
  reminders?: ReminderConfig;
  /** Anti-bounce window for `nfc` events only. Defaults to 60. */
  dedupe_seconds?: number;
  /** How far back a backfilled event may revive a missed window. Defaults to 36. */
  backfill_hours?: number;
  /** Defaults to every day. */
  days_of_week?: Weekday[];
  active?: boolean;
}

/** A window as produced by the generator, before it is persisted. */
export interface WindowPlan {
  index: number;
  /**
   * The logical date this window is filed under. For day-scoped habits it is
   * the date it was generated for; for `quota` it is the period start, since
   * one window spans the whole period.
   */
  local_date: LocalDate;
  opens_at: Instant;
  due_at: Instant;
  /** `null` when the habit has no numeric target (a plain check-off). */
  expected_value: number | null;
}

/** A materialised window with its accumulated state. */
export interface HabitWindow extends WindowPlan {
  id: string;
  habit_id: string;
  filled_value: number;
  status: WindowStatus;
  satisfied_at?: Instant | null;
  reminders_sent?: number;
}

export interface EventInput {
  /** Client-generated idempotency key. Required for every source. */
  client_event_id: string;
  source: EventSource;
  occurred_at: Instant;
  /** Defaults to `habit.step_value`, or 1 when the habit has no step. */
  value?: number;
}

/** The subset of an already-applied event the engine needs to detect repeats. */
export interface RecentEvent {
  client_event_id: string;
  source: EventSource;
  occurred_at: Instant;
}

export interface Allocation {
  window_index: number;
  value: number;
  /** True when this allocation is what pushed the window to `satisfied`. */
  satisfied: boolean;
}

export type RejectionReason =
  | 'inactive_habit'
  | 'future_timestamp'
  | 'backfill_too_old'
  | 'non_positive_value';

export type DuplicateReason = 'idempotent' | 'debounce';

export type ApplyResult =
  | { status: 'rejected'; reason: RejectionReason }
  | { status: 'duplicate'; reason: DuplicateReason; client_event_id: string }
  | {
      status: 'applied';
      /** Windows after the event, in the same order they were passed in. */
      windows: HabitWindow[];
      allocations: Allocation[];
      /** Value that landed beyond every eligible window. Counts toward the day. */
      bonus_value: number;
      /** True for `limit` habits once the ceiling is exceeded. */
      over_limit: boolean;
    };

export interface Progress {
  done: number;
  target: number | null;
  unit: string | null;
  /** Sum of the shortfall across windows already due but not satisfied. */
  behind_by: number;
  remaining: number | null;
  next_due_at: Instant | null;
  windows_satisfied: number;
  windows_total: number;
}
