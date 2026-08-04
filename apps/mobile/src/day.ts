/**
 * Turning the server's answer into an order and a headline.
 *
 * The server says what is true about each habit. What it cannot say is which of
 * them the person opening the app at 16:52 should look at first, because that is
 * a question about a screen. Both halves are here, pure and tested, because
 * "which card goes on top" is the whole of whether the dashboard works and it
 * would otherwise be buried in a component.
 */

import { resolveLocalDate } from '@nfc-tags/core';
import type { LocalDate } from '@nfc-tags/core';
import type { TodayHabit, TodayResponse, TodayWindow } from '@nfc-tags/schemas';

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

/**
 * The span every strip is drawn against: from the first window that opens today
 * to the last one that closes.
 *
 * Without a shared axis each habit normalises to its own windows, and a habit
 * with a single window has that window *be* the axis — a dose due between 08:00
 * and 09:00 renders as a bar from edge to edge, which is true and says nothing.
 * Against the day it is a short mark in the morning with `now` far to the right,
 * which says the whole thing at a glance.
 *
 * Sharing it has a second effect worth having: the rows become comparable. Water
 * spread across the day and a deadline at nine o'clock sit on the same ruler.
 *
 * Windows longer than a day are excluded — a weekly quota would stretch the
 * ruler over seven days and flatten everything else into it. Those keep their
 * own extent, which for them is the right one.
 */
export function dayAxis(today: TodayResponse | null, now: number): Axis | null {
  const spans = (today?.habits ?? [])
    .flatMap((entry) => entry.windows)
    .map((window) => ({ opens: Date.parse(window.opens_at), due: Date.parse(window.due_at) }))
    .filter((span) => span.due - span.opens <= LONGEST_DAY_WINDOW_MS);

  if (spans.length === 0) return null;

  // `now` is folded in so the marker is always somewhere on the ruler. At 23:00
  // with everything closed, a marker pinned to the right edge says "the day is
  // behind you"; no marker at all just looks like a rendering failure.
  return {
    from: Math.min(now, ...spans.map((span) => span.opens)),
    to: Math.max(now, ...spans.map((span) => span.due)),
  };
}

export interface Axis {
  from: number;
  to: number;
}

/**
 * Whether drawing the day is worth the space it takes.
 *
 * "Read for five minutes, any time before midnight" is one window covering the
 * whole day. The strip renders it faithfully as a bar from edge to edge — and a
 * bar with no variation in it is a chart that answers nothing, while costing a
 * row of height on every card. The deadline label already says the useful part.
 *
 * Anything with more than one window earns it, however short: two doses at eight
 * and eight is exactly the picture worth having.
 */
export function stripSaysSomething(windows: TodayWindow[], axis: Axis | null): boolean {
  if (windows.length === 0) return false;
  if (windows.length > 1) return true;
  if (axis === null) return false;

  const only = windows[0]!;
  const span = Date.parse(only.due_at) - Date.parse(only.opens_at);
  const day = axis.to - axis.from;

  return day > 0 && span / day < ALL_DAY_SHARE;
}

/** A window covering this much of the day is, for drawing purposes, the day. */
const ALL_DAY_SHARE = 0.85;

/** Anything longer belongs to a period rather than to a day. */
const LONGEST_DAY_WINDOW_MS = 18 * 60 * 60 * 1000;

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

/**
 * Which day the screen is actually looking at.
 *
 * The dashboard is computed entirely by the server, and the app keeps the last
 * answer so a sleeping laptop does not blank the screen. The failure that
 * arrangement produces is not a blank screen but a confident wrong one: with the
 * server unreachable for eighteen hours the app showed Sunday's totals under
 * Monday's date, and the only hint was a footnote reading "showing 00:17" — a
 * clock time, which is the one unit that cannot express "yesterday".
 *
 * Everything needed to catch that was already on the device. The payload names
 * the day it describes; the phone knows what time it is. Nothing compared them.
 */
export interface Freshness {
  /** The logical day the payload describes. Null before the first answer. */
  showing: LocalDate | null;
  /** The logical day it is now, resolved the same way the server resolves it. */
  today: LocalDate;
  /** The payload is about some day other than the one happening now. */
  outOfDate: boolean;
  /** It came from disk rather than from this attempt. */
  cached: boolean;
  fetchedAt: number | null;
}

export interface FetchedDay {
  value: TodayResponse | null;
  fetchedAt: number | null;
  stale: boolean;
}

export function freshnessOf(fetched: FetchedDay, now: number): Freshness {
  const payload = fetched.value;

  // The user's configured zone rather than the device's, so that carrying the
  // phone across a border does not silently re-file the day. Which of the two
  // should win once the engine is local is still open — moving-the-engine §5.
  const timezone = payload?.timezone ?? deviceTimeZone();
  // A payload cached by a build older than `day_start` has none. Midnight is the
  // wrong answer for this user but only between midnight and 04:00, and the next
  // successful fetch corrects it.
  const dayStart = payload?.day_start ?? '00:00';

  const showing = payload?.local_date ?? null;
  const today = resolveLocalDate(now, timezone, dayStart);

  return {
    showing,
    today,
    outOfDate: showing !== null && showing !== today,
    cached: fetched.stale,
    fetchedAt: fetched.fetchedAt,
  };
}

/**
 * What to tell the reader, as a shape rather than a sentence.
 *
 * The wording is the screen's business — it needs a locale to name a weekday —
 * but *which* of the three things to say is a decision, and decisions belong
 * where they can be tested.
 */
export type DayNotice =
  /** The numbers on screen belong to another day. The loud one. */
  | { kind: 'other-day'; showing: LocalDate; today: LocalDate }
  /** Today's numbers, but from disk. Worth a footnote, not a warning. */
  | { kind: 'copy'; fetchedAt: number }
  | null;

export function noticeFor(freshness: Freshness): DayNotice {
  // Ordered deliberately: a payload for the wrong day is worth saying whether it
  // came from the cache or straight from a server whose clock has drifted.
  if (freshness.outOfDate && freshness.showing !== null) {
    return { kind: 'other-day', showing: freshness.showing, today: freshness.today };
  }

  // Stale with nothing ever fetched is the empty state, which the screen already
  // says better than a footnote could.
  if (freshness.cached && freshness.fetchedAt !== null) {
    return { kind: 'copy', fetchedAt: freshness.fetchedAt };
  }

  return null;
}

function deviceTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function trim(value: number): string {
  return String(Math.round(value * 10) / 10);
}
