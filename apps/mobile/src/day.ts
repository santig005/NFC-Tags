/**
 * Turning the server's answer into an order and a headline.
 *
 * The server says what is true about each habit. What it cannot say is which of
 * them the person opening the app at 16:52 should look at first, because that is
 * a question about a screen. Both halves are here, pure and tested, because
 * "which card goes on top" is the whole of whether the dashboard works and it
 * would otherwise be buried in a component.
 */

import type { TodayHabit, TodayResponse } from '@nfc-tags/schemas';

/**
 * `none` is not a failure and not an achievement: the habit does not apply
 * today, so it counts towards neither side of the headline. A gym target of
 * three a week is not owed anything on a Tuesday.
 */
export type HabitState = 'behind' | 'missed' | 'open' | 'done' | 'none';

/** Attention first, then what is still winnable, then what is settled. */
const ORDER: Record<HabitState, number> = { behind: 0, missed: 1, open: 2, done: 3, none: 4 };

export function stateOf(entry: TodayHabit, now: number): HabitState {
  const windows = entry.windows;
  if (windows.length === 0) return 'none';

  // `skipped` counts as settled, matching the streak rule: the escape hatch for
  // travel and illness must not paint the day red.
  const settled = windows.every(
    (window) => window.status === 'satisfied' || window.status === 'skipped',
  );
  if (settled) return 'done';

  // Being behind outranks having time left, because it is the only state that
  // asks for something right now.
  if (entry.progress.behind_by > 0) return 'behind';

  const winnable = windows.some(
    (window) => window.status !== 'satisfied' && Date.parse(window.due_at) > now,
  );
  return winnable ? 'open' : 'missed';
}

export interface DayEntry {
  entry: TodayHabit;
  state: HabitState;
}

export interface DaySummary {
  entries: DayEntry[];
  /** Of the habits that apply today. A day nothing applies to is 0 of 0. */
  done: number;
  applicable: number;
  behind: number;
  /** The next deadline across every habit still owed something. */
  nextDueAt: number | null;
}

export function summariseDay(today: TodayResponse | null, now: number): DaySummary {
  const entries = (today?.habits ?? [])
    .map((entry) => ({ entry, state: stateOf(entry, now) }))
    .sort(byUrgency);

  const applicable = entries.filter((row) => row.state !== 'none');

  const deadlines = applicable
    .filter((row) => row.state !== 'done')
    .map((row) => (row.entry.progress.next_due_at === null ? null : Date.parse(row.entry.progress.next_due_at)))
    .filter((instant): instant is number => instant !== null);

  return {
    entries,
    done: applicable.filter((row) => row.state === 'done').length,
    applicable: applicable.length,
    behind: applicable.filter((row) => row.state === 'behind').length,
    nextDueAt: deadlines.length === 0 ? null : Math.min(...deadlines),
  };
}

/**
 * Within a group, the soonest deadline first — that is the one a person can
 * still do something about. A habit with no deadline left sorts after the ones
 * that have one, then by name so the order never wobbles between refreshes.
 */
function byUrgency(a: DayEntry, b: DayEntry): number {
  const group = ORDER[a.state] - ORDER[b.state];
  if (group !== 0) return group;

  const dueA = a.entry.progress.next_due_at;
  const dueB = b.entry.progress.next_due_at;
  if (dueA !== null && dueB !== null && dueA !== dueB) return dueA < dueB ? -1 : 1;
  if (dueA !== null && dueB === null) return -1;
  if (dueA === null && dueB !== null) return 1;

  return a.entry.habit.name.localeCompare(b.entry.habit.name);
}

/** "in 32 min", "in 3 h" — a deadline is only useful as a distance from now. */
export function untilLabel(instant: number, now: number): string {
  const minutes = Math.round((instant - now) / 60_000);
  if (minutes <= 0) return 'now';
  if (minutes < 60) return `in ${minutes} min`;

  const hours = minutes / 60;
  return hours < 10 ? `in ${trim(hours)} h` : `in ${Math.round(hours)} h`;
}

export function clockOf(instant: number): string {
  const date = new Date(instant);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function trim(value: number): string {
  return String(Math.round(value * 10) / 10);
}
