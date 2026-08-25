/**
 * A month as a grid, and how far it may be walked.
 *
 * Calendar arithmetic on the date string rather than on `Date`, for the reason
 * `shiftDate` already gives in `dashboard.ts`: a local `Date` shifts under DST
 * and would silently drop or repeat a day twice a year. Everything here is
 * string in, string out.
 *
 * The bounds are the whole reason this is not just a layout helper. The grid
 * reaches back to the earliest habit creation and never forward past today —
 * no arbitrary horizon, per goals-that-evolve decision 8. A grid that scrolled
 * further back would draw days that were never asked for anything, and one that
 * scrolled forward would offer to edit a day that has not happened.
 */

export interface MonthCell {
  /** Null for the leading and trailing blanks that align the weekdays. */
  localDate: string | null;
}

/** Monday-first, matching the week the engine counts quota periods in. */
const WEEK_STARTS_ON = 1;

export function monthOf(localDate: string): string {
  return localDate.slice(0, 7);
}

export function firstDayOf(month: string): string {
  return `${month}-01`;
}

export function lastDayOf(month: string): string {
  const [year, index] = month.split('-').map(Number);
  // Day zero of the next month is the last day of this one, and `Date.UTC`
  // normalises December into the following January without special-casing.
  const end = new Date(Date.UTC(year ?? 1970, index ?? 1, 0));
  return isoOf(end);
}

/**
 * Every cell of the month, padded so the first day lands under its weekday.
 *
 * Trailing blanks are included too, so the grid is always whole weeks and the
 * rows do not reflow as the month changes — a grid that changes height when you
 * page through it is a grid that makes you re-find the day you were looking at.
 */
export function monthCells(month: string): MonthCell[] {
  const first = firstDayOf(month);
  const last = lastDayOf(month);
  const lead = (weekdayOf(first) - WEEK_STARTS_ON + 7) % 7;

  const cells: MonthCell[] = Array.from({ length: lead }, () => ({ localDate: null }));
  for (let date = first; date <= last; date = addDays(date, 1)) cells.push({ localDate: date });

  while (cells.length % 7 !== 0) cells.push({ localDate: null });
  return cells;
}

/** ISO weekday, 1 = Monday through 7 = Sunday, matching `days_of_week`. */
export function weekdayOf(localDate: string): number {
  const [year, month, day] = localDate.split('-').map(Number);
  const at = new Date(Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1));
  return at.getUTCDay() === 0 ? 7 : at.getUTCDay();
}

export function addDays(localDate: string, days: number): string {
  const [year, month, day] = localDate.split('-').map(Number);
  return isoOf(new Date(Date.UTC(year ?? 1970, (month ?? 1) - 1, (day ?? 1) + days)));
}

export function addMonths(month: string, months: number): string {
  const [year, index] = month.split('-').map(Number);
  const at = new Date(Date.UTC(year ?? 1970, (index ?? 1) - 1 + months, 1));
  return isoOf(at).slice(0, 7);
}

export interface MonthBounds {
  /** The earliest month the grid may show. */
  earliest: string;
  /** The latest, which is the month today falls in. */
  latest: string;
}

/**
 * How far the grid may be walked, from the first thing ever recorded.
 *
 * No arbitrary horizon, and anchored on the log rather than on when the habits
 * were created. A creation date is not a fixed datum: `importSnapshot` rewrites
 * `created_at` on every sync and the seed stamps it with seed time — the same
 * instability that made `BACKFILL_EFFECTIVE_FROM` a sentinel instead of a
 * derived date. Anchoring the reachable range on it meant the left edge of
 * somebody's history could move on its own, by months, because a sync happened.
 *
 * An entry's `occurred_at` is a fact about a moment that was lived and nothing
 * rewrites it. It is also the more useful floor: months before anything was ever
 * recorded hold nothing to look at.
 *
 * Null — nothing recorded yet — is this month alone. A habit made today still
 * has today, and there is no history to walk into behind it.
 */
export function boundsFor(recordedFrom: string | null, today: string): MonthBounds {
  const latest = monthOf(today);
  if (recordedFrom === null) return { earliest: latest, latest };

  return { earliest: monthOf(recordedFrom > today ? today : recordedFrom), latest };
}

export function canGoBack(month: string, bounds: MonthBounds): boolean {
  return month > bounds.earliest;
}

export function canGoForward(month: string, bounds: MonthBounds): boolean {
  return month < bounds.latest;
}

/** The window a month's rollups have to be computed over, clamped to today. */
export function rangeFor(month: string, today: string): { from: string; to: string } {
  const last = lastDayOf(month);
  return { from: firstDayOf(month), to: last > today ? today : last };
}

function isoOf(at: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`;
}
