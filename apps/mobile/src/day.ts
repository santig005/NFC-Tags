/**
 * Turning the server's answer into an order and a headline.
 *
 * The server says what is true about each habit. What it cannot say is which of
 * them the person opening the app at 16:52 should look at first, because that is
 * a question about a screen. Both halves are here, pure and tested, because
 * "which card goes on top" is the whole of whether the dashboard works and it
 * would otherwise be buried in a component.
 */

import type { LocalDate } from '@nfc-tags/core';
import { addDays, DEFAULT_BACKFILL_HOURS, resolveLocalDate, toInstant } from '@nfc-tags/core';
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

/**
 * How far through today this habit is, as 0..1, for a mark that can be partly
 * filled.
 *
 * The headline counts habits and a habit is done or it is not, which is right
 * for a number and leaves two litres of water drunk out of two and a half
 * reading exactly like none. Counting windows instead was tried and reverted —
 * §7.10 — because it put three marks in three colours on the screen for one
 * habit. A single mark that is *part full* says the same thing without spending
 * another mark: one habit, one tick, and the tick knows how far along it is.
 *
 * `limit` is the reason this takes the type. A ceiling's `target` is the most
 * you may have, so filling toward it would draw a coffee curfew as an
 * achievement — the fuller the bar the worse the day. A ceiling has no progress
 * to show, only whether it still holds, so it is all or nothing.
 *
 * Everything else prefers `done / target`, which is the sentence the card is
 * already showing ("800 ml of 2 L", "2 of 3 this week"). Windows are the
 * fallback for habits with no quantity at all, and for a payload from a build
 * that predates the type.
 */
export function fillOf(entry: TodayHabit): number {
  const { progress } = entry;
  const byWindow =
    progress.windows_total === 0 ? 0 : progress.windows_satisfied / progress.windows_total;

  if (entry.habit.type === 'limit') return byWindow;
  if (progress.target === null || progress.target <= 0) return byWindow;

  return Math.max(0, Math.min(1, progress.done / progress.target));
}

/**
 * What one press of a habit's log button is worth, or null when it is not a
 * quantity at all.
 *
 * Here rather than in the screen because it decides what gets *recorded*, and
 * what gets recorded is not a widget's business. It moved after the button was
 * found to promise one number and store another: the label was built from this
 * and the call was made without it, so `logManual` fell back to the habit's
 * step — a card reading "1.6 L of 2 L" with a button saying "+ 400 ml" recorded
 * 800, finished the day, and said nothing.
 *
 * It is what the current window still wants, not the habit's step. Those differ
 * whenever a goal does not divide evenly — 2 L in steps of 800 is 800, 800, 400
 * — and the last one is the case nobody notices until the number is wrong.
 */
export function logStepOf(entry: TodayHabit): number | null {
  const pending = entry.windows.find((window) => window.status === 'pending');
  if (!pending || pending.expected_value === null) return null;

  const owed = pending.expected_value - pending.filled_value;
  if (owed <= 0) return null;

  // Rounded because these are floating-point subtractions of decimal amounts,
  // and 399.99999999999994 ml is not a thing to put in a health record.
  return Math.round(owed * 1e6) / 1e6;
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
    .map((row) =>
      row.entry.progress.next_due_at === null ? null : Date.parse(row.entry.progress.next_due_at),
    )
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
 * The instant a day should be drawn against, which is not always now.
 *
 * §1.10. `dayAxis` folds `now` into the span so the marker is always somewhere
 * on the ruler — right for today, and ruinous for any other day: 3 March viewed
 * in August produced an axis five months wide, so every window rendered at about
 * 0.6% of the width pinned to the left edge. What the person saw was an empty
 * rail, and what they concluded was that nothing had been recorded.
 *
 * Clamping rather than substituting, so today still passes through untouched and
 * there is one rule instead of a branch.
 */
export function axisReference(today: TodayResponse | null, now: number): number {
  const spans = (today?.habits ?? []).flatMap((entry) => entry.windows);
  if (spans.length === 0) return now;

  const opens = Math.min(...spans.map((window) => Date.parse(window.opens_at)));
  const due = Math.max(...spans.map((window) => Date.parse(window.due_at)));

  return Math.min(Math.max(now, opens), due);
}

/**
 * What the plan expected by now, against what is actually in.
 *
 * The strip drew the windows and a now-line and left the arithmetic between them
 * to the reader — which is the question actually being asked several times a
 * day. This is the answer, and it is taken from the engine rather than
 * recomputed: `behind_by` is already the sum of what expired windows are still
 * owed, and it is the number reminders fire on. Deriving a second, prettier
 * version here would produce a strip that says "behind" on a day the engine
 * calls on-track, and there is no worse defect available in this app than two
 * answers to the one question it exists to answer.
 *
 * That is also why the shortfall is not interpolated inside an open window. A
 * window open from noon until six expects its amount *by six*; treating it as
 * accruing hourly would make the marker disagree with the engine every
 * afternoon, and being ahead of a deadline is not being behind.
 */
export interface Pace {
  /** What closed windows are still owed. Zero means on pace, or ahead. */
  behindBy: number;
  /**
   * Since when — the deadline of the earliest closed window still owed
   * something. Null when nothing is owed.
   *
   * An instant rather than an amount, because the strip's axis is time: the gap
   * between this and the now-line *is* how long the day has been slipping, drawn
   * in the one unit the picture already speaks.
   */
  since: number | null;
  unit: string | null;
}

/**
 * Null for a habit with nothing to be behind by.
 *
 * A deadline is done or it is not; there is no pace in it, and a marker that
 * appeared the instant a deadline passed would say the same thing the window's
 * own colour already says, in a second visual language.
 */
export function paceOf(entry: TodayHabit, now: number): Pace | null {
  const measurable = entry.windows.some((window) => window.expected_value !== null);
  if (!measurable) return null;

  const behindBy = entry.progress.behind_by;
  if (behindBy <= 0) return { behindBy: 0, since: null, unit: entry.progress.unit };

  const owed = entry.windows
    .filter((window) => {
      const due = Date.parse(window.due_at);
      const open = window.status === 'pending' || window.status === 'missed';
      return due <= now && open && window.expected_value !== null;
    })
    .map((window) => Date.parse(window.due_at))
    .sort((a, b) => a - b);

  return { behindBy, since: owed[0] ?? null, unit: entry.progress.unit };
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

/**
 * What a write to a past day would be, for one habit.
 *
 * Not *whether* it is allowed — since the server stopped vetoing what a device
 * already accepted (editing-a-past-day §7.1), both sides accept an old-dated
 * entry from this app either way. What changes at the horizon is what the entry
 * **is**: inside it, an ordinary late tap that the plan still expected; outside
 * it, an assertion a person is making about a day that has closed, which has to
 * carry the correction envelope and be marked as entered by hand.
 *
 * That distinction is the whole of §6's first sentence, and it belongs here
 * rather than in the component for the reason every decision in this file does:
 * there is no RN component test harness in this repo, so a rule living in a
 * `.tsx` is a rule nothing can check.
 */
export type DayEditability =
  /** Inside the horizon: the ordinary path still counts an entry on this day. */
  | 'open'
  /** Past it: a write is a deliberate edit, and is recorded as one. */
  | 'correction'
  /** The day has not happened. A window that never opened cannot have been filled. */
  | 'not-yet';

/** Only the part of a habit this decision reads. */
export interface BackfillPolicy {
  /** Per habit and editable up to 14 days — never the constant it used to be. */
  backfill_hours?: number | undefined;
}

/** The zone the *user* keeps, which is not necessarily the one the phone is in. */
export interface DayZone {
  timezone: string;
  dayStart: string;
}

export function editabilityOf(
  habit: BackfillPolicy,
  localDate: LocalDate,
  zone: DayZone,
  now: number,
): DayEditability {
  if (localDate > resolveLocalDate(now, zone.timezone, zone.dayStart)) return 'not-yet';

  // Measured from the *end* of the day, because that is the latest instant an
  // entry filed against it could carry, and the engine measures the horizon from
  // the entry's own timestamp. Taking the end is what makes this answer "is any
  // entry on this day still ordinary" rather than "is the earliest one".
  //
  // Built with `toInstant` in the user's zone. The version this replaces used
  // `new Date(y, m, d)`, which is the *device's* zone — so carrying the phone
  // across a border moved the boundary and, in a zone with a DST change in the
  // day, moved it by an hour at home too.
  const endOfDay = toInstant(addDays(localDate, 1), zone.dayStart, zone.timezone);
  const horizon = (habit.backfill_hours ?? DEFAULT_BACKFILL_HOURS) * 60 * 60 * 1000;

  // Strictly greater, matching `applyEvent`: an entry exactly on the boundary is
  // still accepted there, and two answers to one question is the defect.
  return now - endOfDay > horizon ? 'correction' : 'open';
}

/**
 * Whether the day's editability has to be said per card, or once.
 *
 * Per-card was the honest answer and the wrong shape. The horizon is a property
 * of the habit, so the *decision* has to be per card — but every habit shares
 * the same 36 hours until somebody changes one, which makes the common case
 * eight cards carrying the identical sentence. That is a screen nobody reads,
 * and a screen nobody reads is one that cannot warn anybody.
 *
 * So: one line when they agree, per card only when they do not. The rule lives
 * here because "which of these to say" is a decision, and the component it used
 * to live in cannot be tested.
 */
export function noticeShape(modes: readonly DayEditability[]): {
  perCard: boolean;
  shared: DayEditability | null;
} {
  const distinct = [...new Set(modes)];
  if (distinct.length === 1) return { perCard: false, shared: distinct[0] ?? null };
  return { perCard: true, shared: null };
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
