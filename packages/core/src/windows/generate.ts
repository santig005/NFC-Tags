/**
 * Window generation: turns a habit's schedule into the concrete opportunities
 * to comply on a given local date.
 *
 * A window is the unit the whole system reasons about — reminders fire against
 * `due_at`, "behind by" is a sum over expired windows, and streaks are decided
 * by their statuses. Generating them ahead of time (rather than deriving them on
 * read) keeps the scheduler query cheap and preserves an auditable history even
 * when a goal changes later.
 */

import type { Habit, LocalDate, LocalTime, Schedule, WindowPlan } from '../types.js';
import { MINUTE_MS, toInstant, minutesOfDay, addDays, daysBetween, weekdayOf } from '../time.js';

/** Upper bound on windows per habit per day — a guard against absurd configs. */
const MAX_WINDOWS_PER_DAY = 48;

export interface GenerateWindowsOptions {
  habit: Habit;
  localDate: LocalDate;
  timezone: string;
  /**
   * Resolves `schedule.start: 'wake'`. Pass the user's actual wake time when
   * known; otherwise the day start is used, and finally `07:00`.
   */
  wakeTime?: LocalTime;
  /** The user's day boundary, used by `limit` habits. Defaults to `00:00`. */
  dayStart?: LocalTime;
  /** Last date this habit was completed. Only `periodic` schedules need it. */
  lastCompletedDate?: LocalDate;
}

/**
 * Returns the windows for `localDate`, ordered by `index`.
 * An empty array means the habit does not apply that day.
 */
export function generateWindows(options: GenerateWindowsOptions): WindowPlan[] {
  const { habit, localDate } = options;

  if (habit.active === false) return [];
  if (habit.days_of_week && !habit.days_of_week.includes(weekdayOf(localDate))) return [];

  switch (habit.schedule.kind) {
    case 'distributed':
      return distributedWindows(habit.schedule, options);
    case 'deadline':
      return deadlineWindows(habit.schedule, options);
    case 'fixed_times':
      return fixedTimeWindows(habit.schedule, options);
    case 'limit':
      return limitWindows(habit.schedule, options);
    case 'periodic':
      return periodicWindows(habit.schedule, options);
  }
}

/**
 * Resolves a wall-clock time on `localDate`, rolling to the next day when the
 * time is not after `notBefore`. That is what lets a window run 20:00 → 01:00.
 */
function instantOf(
  time: LocalTime,
  localDate: LocalDate,
  timezone: string,
  notBefore?: LocalTime,
): number {
  const rollsOver = notBefore !== undefined && minutesOfDay(time) <= minutesOfDay(notBefore);
  const date = rollsOver ? addDays(localDate, 1) : localDate;
  return toInstant(date, time, timezone);
}

function distributedWindows(
  schedule: Extract<Schedule, { kind: 'distributed' }>,
  options: GenerateWindowsOptions,
): WindowPlan[] {
  const { habit, localDate, timezone } = options;
  const start =
    schedule.start === 'wake' ? (options.wakeTime ?? options.dayStart ?? '07:00') : schedule.start;

  const opensAt = toInstant(localDate, start, timezone);
  const closesAt = instantOf(schedule.end, localDate, timezone, start);
  const span = closesAt - opensAt;
  if (span <= 0) return [];

  const target = habit.target_value ?? null;
  const step = habit.step_value ?? null;

  // Without both a target and a step there is nothing to split: one window
  // covering the whole span, carrying whatever target exists.
  if (target === null || step === null || step <= 0) {
    return [{ index: 0, opens_at: opensAt, due_at: closesAt, expected_value: target }];
  }

  const count = Math.min(Math.max(Math.ceil(target / step), 1), MAX_WINDOWS_PER_DAY);
  const slice = span / count;

  return Array.from({ length: count }, (_, index) => {
    // The final window carries the remainder, so the expected values always
    // sum to exactly `target` (2200 over 500-sized steps → 500×4 + 200).
    const isLast = index === count - 1;
    const expected = isLast ? round(target - step * (count - 1)) : step;
    return {
      index,
      opens_at: Math.round(opensAt + slice * index),
      due_at: Math.round(opensAt + slice * (index + 1)),
      expected_value: expected,
    };
  });
}

function deadlineWindows(
  schedule: Extract<Schedule, { kind: 'deadline' }>,
  options: GenerateWindowsOptions,
): WindowPlan[] {
  const { habit, localDate, timezone } = options;
  return [
    {
      index: 0,
      opens_at: toInstant(localDate, schedule.opens_at, timezone),
      due_at: instantOf(schedule.due_at, localDate, timezone, schedule.opens_at),
      expected_value: habit.target_value ?? habit.step_value ?? null,
    },
  ];
}

function fixedTimeWindows(
  schedule: Extract<Schedule, { kind: 'fixed_times' }>,
  options: GenerateWindowsOptions,
): WindowPlan[] {
  const { habit, localDate, timezone } = options;
  const grace = (schedule.grace_minutes ?? 60) * MINUTE_MS;
  const expected = habit.step_value ?? 1;

  // Logging early is not a problem: the allocator always fills the earliest
  // pending window, so a dose taken at 07:45 lands in the 08:00 window.
  return [...schedule.times]
    .sort((a, b) => minutesOfDay(a) - minutesOfDay(b))
    .slice(0, MAX_WINDOWS_PER_DAY)
    .map((time, index) => {
      const opensAt = toInstant(localDate, time, timezone);
      return { index, opens_at: opensAt, due_at: opensAt + grace, expected_value: expected };
    });
}

function limitWindows(
  schedule: Extract<Schedule, { kind: 'limit' }>,
  options: GenerateWindowsOptions,
): WindowPlan[] {
  const { localDate, timezone } = options;
  const dayStart = options.dayStart ?? '00:00';
  const opensAt = toInstant(localDate, dayStart, timezone);
  const closesAt = toInstant(addDays(localDate, 1), dayStart, timezone);

  // `expected_value` is a ceiling here, not a goal. Nothing satisfies this
  // window by filling it; the day-close job decides based on staying under.
  return [{ index: 0, opens_at: opensAt, due_at: closesAt, expected_value: schedule.max_value }];
}

function periodicWindows(
  schedule: Extract<Schedule, { kind: 'periodic' }>,
  options: GenerateWindowsOptions,
): WindowPlan[] {
  const { habit, localDate, timezone, lastCompletedDate } = options;
  const every = Math.max(1, Math.round(schedule.every_days));

  // Never completed: it is due today. Otherwise it is due once the interval has
  // fully elapsed, and stays due every day after that until it is done.
  if (lastCompletedDate && daysBetween(lastCompletedDate, localDate) < every) return [];

  const time = schedule.preferred_time ?? '10:00';
  const opensAt = toInstant(localDate, time, timezone);
  const closesAt = toInstant(addDays(localDate, 1), '00:00', timezone);
  return [
    {
      index: 0,
      opens_at: opensAt,
      due_at: closesAt,
      expected_value: habit.step_value ?? 1,
    },
  ];
}

/** Trims binary-float noise from arithmetic on user-facing quantities. */
function round(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}
