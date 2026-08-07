/**
 * Event application: deciding what a single tap (or manual entry) actually
 * means for the day's windows.
 *
 * The rule that matters most is the cascade. Surplus flows forward into later
 * windows, so getting *ahead* is never mistaken for falling behind. Without it,
 * drinking two servings at 08:00 would still trigger a reminder at noon — the
 * exact failure mode that makes people abandon habit trackers.
 */

import type {
  Allocation,
  ApplyResult,
  EventInput,
  Habit,
  HabitWindow,
  Instant,
  RecentEvent,
} from '../types.js';
import { DEFAULT_BACKFILL_HOURS, DELIBERATE_SOURCES } from '../types.js';
import { HOUR_MS } from '../time.js';

/** Tolerance for client clocks running ahead of the server. */
const CLOCK_SKEW_TOLERANCE_MS = 2 * 60_000;

const DEFAULT_DEDUPE_SECONDS = 60;

export interface ApplyEventOptions {
  habit: Habit;
  /** Windows for the local date the event belongs to. Order does not matter. */
  windows: HabitWindow[];
  event: EventInput;
  now: Instant;
  /**
   * Recently applied events for this habit, used to reject repeats. Only needs
   * to span the last `dedupe_seconds`, plus whatever idempotency horizon the
   * caller wants to enforce.
   */
  recentEvents?: RecentEvent[];
  /**
   * A deliberate edit to a past day, asserted by a person on a screen.
   *
   * Waives `backfill_too_old` and nothing else. The horizon exists to stop a
   * *stale queued tap* from reviving a window that was genuinely missed — and a
   * stale tap and a hand-made correction have identical timestamps, so no
   * amount of looking at the event can tell them apart. The permission has to
   * arrive out of band, which is what this is.
   *
   * `future_timestamp` still fires, here and for every caller. A window that has
   * not opened cannot have been filled, whoever is doing the asserting.
   */
  correction?: boolean;
}

/**
 * Whether this is a physically repeated read of the same sticker.
 *
 * Exported because two engines have to answer it identically. The server
 * decides at ingest and simply never records a bounced tap; the phone has to
 * reach the same verdict at *its* ingest, or the same double-read counts on one
 * side and not on the other — permanently, since neither ever revisits it.
 * Getting that from one function rather than two copies is the point.
 *
 * It applies only to hardware taps: logging two servings on purpose must go
 * through, which is what `DELIBERATE_SOURCES` is for.
 */
export function isBouncedRead(
  habit: Pick<Habit, 'dedupe_seconds'>,
  event: Pick<EventInput, 'source' | 'occurred_at'>,
  recentEvents: readonly Pick<RecentEvent, 'occurred_at'>[],
): boolean {
  if (DELIBERATE_SOURCES.includes(event.source)) return false;

  const dedupeWindow = (habit.dedupe_seconds ?? DEFAULT_DEDUPE_SECONDS) * 1000;
  return recentEvents.some(
    (candidate) => Math.abs(event.occurred_at - candidate.occurred_at) < dedupeWindow,
  );
}

export function applyEvent(options: ApplyEventOptions): ApplyResult {
  const { habit, event, now, correction = false, recentEvents = [] } = options;

  if (habit.active === false) {
    return { status: 'rejected', reason: 'inactive_habit' };
  }

  const value = resolveValue(habit, event);
  if (!(value > 0)) {
    return { status: 'rejected', reason: 'non_positive_value' };
  }

  if (event.occurred_at > now + CLOCK_SKEW_TOLERANCE_MS) {
    return { status: 'rejected', reason: 'future_timestamp' };
  }

  if (!correction) {
    const backfillLimit = (habit.backfill_hours ?? DEFAULT_BACKFILL_HOURS) * HOUR_MS;
    if (now - event.occurred_at > backfillLimit) {
      return { status: 'rejected', reason: 'backfill_too_old' };
    }
  }

  // Idempotency guards against network retries and double-pressed buttons. It
  // applies to every source, because it is about delivery, not about intent.
  if (recentEvents.some((candidate) => candidate.client_event_id === event.client_event_id)) {
    return { status: 'duplicate', reason: 'idempotent', client_event_id: event.client_event_id };
  }

  // Debounce guards against NFC bounce — a physically repeated read.
  if (isBouncedRead(habit, event, recentEvents)) {
    return { status: 'duplicate', reason: 'debounce', client_event_id: event.client_event_id };
  }

  return allocate(options, value);
}

function allocate(options: ApplyEventOptions, value: number): ApplyResult {
  const { habit, event } = options;
  const windows = [...options.windows]
    .sort((a, b) => a.index - b.index)
    .map((window) => ({ ...window }));

  const isLimit = habit.schedule.kind === 'limit';
  const carryOver =
    habit.schedule.kind === 'distributed' ? (habit.schedule.carry_over ?? true) : true;

  const allocations: Allocation[] = [];
  let remaining = value;

  for (const window of windows) {
    if (remaining <= 0) break;
    // `skipped` and `satisfied` windows are closed. `missed` ones can still be
    // revived — the backfill horizon was already enforced above, or deliberately
    // waived there.
    if (window.status !== 'pending' && window.status !== 'missed') continue;

    if (isLimit) {
      // A ceiling, not a goal: it accumulates but is never satisfied by filling.
      window.filled_value = round(window.filled_value + remaining);
      allocations.push({ window_index: window.index, value: remaining, satisfied: false });
      remaining = 0;
      break;
    }

    // A null expectation means a plain check-off: any positive value completes it.
    const capacity =
      window.expected_value === null
        ? remaining
        : round(window.expected_value - window.filled_value);

    const taken = Math.max(0, Math.min(capacity, remaining));
    window.filled_value = round(window.filled_value + taken);

    // A partial fill leaves the window open — half a serving is not a serving.
    const satisfied =
      window.expected_value === null || window.filled_value >= window.expected_value;
    if (satisfied) {
      window.status = 'satisfied';
      window.satisfied_at = event.occurred_at;
    }

    allocations.push({ window_index: window.index, value: taken, satisfied });
    remaining = round(remaining - taken);

    if (!carryOver) break;
  }

  const overLimit = isLimit && windows.some(exceedsCeiling);

  return {
    status: 'applied',
    windows,
    allocations,
    bonus_value: Math.max(0, remaining),
    over_limit: overLimit,
  };
}

function exceedsCeiling(window: HabitWindow): boolean {
  return window.expected_value !== null && window.filled_value > window.expected_value;
}

function resolveValue(habit: Habit, event: EventInput): number {
  if (event.value !== undefined) return event.value;
  return habit.step_value ?? 1;
}

function round(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}
