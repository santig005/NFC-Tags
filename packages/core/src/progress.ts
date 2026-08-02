/**
 * Derived daily state.
 *
 * `behind_by` is the number the whole product hangs on: it is what separates
 * "remind me" from "leave me alone". It counts only windows that have already
 * expired, so being early or exactly on pace never reads as a shortfall.
 *
 * `done` answers a different question, and the difference is the point:
 * **windows are the plan, events are the record.** A window fills to what was
 * planned for it and no further, so anything logged after the last one is
 * satisfied has nowhere to go — real, stored, and invisible to a total summed
 * from windows alone. Passing `loggedTotal` is what makes going past the goal
 * count as going past the goal.
 */

import type { Habit, HabitWindow, Instant, Progress } from './types.js';

export interface ComputeProgressOptions {
  habit: Habit;
  /** Windows for a single local date. */
  windows: HabitWindow[];
  now: Instant;
  /**
   * Everything recorded against this window set that still counts, surplus
   * included. Optional, because a caller holding windows and nothing else —
   * a test, a projection — still gets a usable answer without it.
   */
  loggedTotal?: number;
}

export function computeProgress(options: ComputeProgressOptions): Progress {
  const { habit, windows, now, loggedTotal } = options;

  const filled = round(windows.reduce((sum, window) => sum + window.filled_value, 0));
  // Never below what the windows already hold: a total arriving short of them
  // can only be a bug, and losing visible progress is the worst way to show one.
  const done = loggedTotal === undefined ? filled : round(Math.max(filled, loggedTotal));
  const target = resolveTarget(habit, windows);

  const behindBy = round(
    windows.reduce((sum, window) => {
      const expired = window.due_at <= now;
      const open = window.status === 'pending' || window.status === 'missed';
      if (!expired || !open || window.expected_value === null) return sum;
      return sum + Math.max(0, window.expected_value - window.filled_value);
    }, 0),
  );

  const upcoming = windows
    .filter((window) => window.status === 'pending' && window.due_at > now)
    .sort((a, b) => a.due_at - b.due_at);

  return {
    done,
    target,
    unit: habit.unit ?? null,
    behind_by: behindBy,
    remaining: target === null ? null : Math.max(0, round(target - done)),
    next_due_at: upcoming[0]?.due_at ?? null,
    windows_satisfied: windows.filter((window) => window.status === 'satisfied').length,
    windows_total: windows.length,
  };
}

/**
 * The habit's own target wins. Falling back to the sum of expectations keeps
 * check-off habits (two doses, three sessions) reporting something meaningful.
 */
function resolveTarget(habit: Habit, windows: HabitWindow[]): number | null {
  if (habit.target_value !== null && habit.target_value !== undefined) return habit.target_value;
  if (windows.length === 0) return null;
  if (windows.some((window) => window.expected_value === null)) return null;
  return round(windows.reduce((sum, window) => sum + (window.expected_value ?? 0), 0));
}

function round(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}
