/**
 * The history as a grid: every habit, every date in a range, read from what was
 * already written down.
 *
 * ## Why this is not `computeHistory` with more columns
 *
 * `computeHistory` answers a different question and pays a different price. It
 * loops `computeDay` over the range, and `computeDay` — through `describeHabit`
 * — resolves versions, rebuilds the day, computes progress, builds a sentence,
 * finds the window to act on, and walks a streak back up to `LOOKBACK_DAYS`
 * (400) *per habit, per day*. A month of a dozen habits is some four hundred
 * streak walks to draw thirty-one dots.
 *
 * A grid cell uses none of that. It wants `expected_value`, `filled_value`,
 * `status` and `due_at`, which are four columns of the windows table under an
 * index on `(habit_key, local_date)`. So this reads them: two queries for the
 * whole screen, whatever the range and however many habits are in it.
 *
 * It is also why there is no `computeWeek` or `computeMonth` beside
 * `computeDay`. A quota's window is filed under the first day of its period by
 * `windowDateFor`, so the period row *is* the aggregate — a weekly quota is one
 * row per week, a monthly one twelve rows a year, already on disk. There is
 * nothing to aggregate; there was only ever something to read. What the three
 * views differ in is which dates they ask for, which is why they share this.
 *
 * ## Why it does not materialise
 *
 * `rebuildDay` closes an expired window as `missed` and `persist` writes it, so
 * *asking about* a day the phone never saw records it as failed. That is not a
 * hypothetical: `computeHistory` already materialises every day of every month
 * you page to. A history view that writes history manufactures the past it is
 * supposed to report, and a grid would do it a habit at a time. So nothing here
 * generates and nothing here writes.
 *
 * The cost is that absence becomes ambiguous, and `CellState` is where that cost
 * is paid rather than hidden.
 */

import type { Habit, LocalDate, WindowStatus } from '@nfc-tags/core';
import { addDays, appliesOnDate, resolveLocalDate, toInstant, windowDateFor } from '@nfc-tags/core';
import { projectDay, settleStatus, toCoreHabit } from './engine';
import { EVENTS_TABLE, WINDOWS_TABLE } from './migrations';
import type { Profile, StoredHabit } from './snapshot';
import { readHabits, readProfile } from './snapshot';
import type { SqlDatabase } from './sql';
import type { StoredVersion } from './versions';
import { planAt, readVersions } from './versions';

/**
 * What one cell can say.
 *
 * Six, where a paper tracker has two, and the extra four are the whole reason a
 * grid drawn from this is worth more than a grid drawn by hand:
 *
 *  - `satisfied` — every window of the date met, or deliberately skipped.
 *  - `partial` — something was recorded and it was not enough. A paper cross
 *    cannot hold 1.2 of 2 L; `filled` and `expected` can.
 *  - `missed` — the date passed still owing, and the app was there to see it.
 *  - `pending` — not over yet. Today's cell, and a quota's current period.
 *  - `unknown` — nothing recorded, and no grounds to call it a failure. A day
 *    the phone was off is not a day you failed, which `HistoryScreen` already
 *    refuses to say for the day as a whole and this refuses to say per habit.
 *  - `off` — the habit was not being asked for then: before it existed, or on a
 *    weekday its plan excludes.
 *
 * `off` is only asserted where it is knowable without generating the day — from
 * `days_of_week` and the creation date. A `periodic` habit's rest days are a
 * function of its last completion, which only generation knows, so those come
 * back as `unknown`. Reporting no opinion is honest; inventing `off` would not
 * be.
 */
export type CellState = 'satisfied' | 'partial' | 'missed' | 'pending' | 'unknown' | 'off';

/** What one cell of a row covers. A quota's cell is its whole period. */
export type Cadence = 'day' | 'week' | 'month';

export interface GridCell {
  /** The date the window is filed under: a day, or a period's first day. */
  localDate: LocalDate;
  state: CellState;
  /** What was recorded against it. */
  filled: number;
  /** What it asked for, or null for a habit with no quantity. */
  expected: number | null;
}

export interface GridHabit {
  key: string;
  name: string;
  /** What a column is labelled with. A name does not fit in a column. */
  icon: string | null;
  unit: string | null;
  cadence: Cadence;
  /** Every date the range covers at this cadence, ascending. Never sparse. */
  cells: GridCell[];
}

export interface Grid {
  from: LocalDate;
  to: LocalDate;
  today: LocalDate;
  habits: GridHabit[];
}

export interface Completion {
  /** Dates that ended met. */
  done: number;
  /** Dates there is a verdict for at all. The denominator, and it can be zero. */
  judged: number;
  /** Whole percent, or null when there is nothing to divide. */
  percent: number | null;
}

/**
 * How many of the days that can be judged were complete.
 *
 * The denominator is the whole design of this number, and it is three
 * exclusions:
 *
 *  - **`unknown` is not counted.** A day the phone was off is not a day you
 *    failed, and this file says so everywhere else; letting those days into the
 *    denominator would quietly make the figure a measure of how often the app
 *    ran rather than of how often the habit was kept.
 *  - **`off` is not counted.** Nothing was asked for, so nothing was missed.
 *  - **`pending` is not counted.** Today is not over. Counting it would make
 *    every percentage dip at midnight and climb back by evening, which is a
 *    number that moves for reasons that are not about you.
 *
 * `partial` counts against, because the question is complete days: 1.2 L of 2 L
 * is a day the goal was not met, and a figure that gave part marks would be
 * higher than the tracker it is drawn beside.
 *
 * A skipped date counts as done, which is not a new opinion — `computeHistory`
 * has always counted satisfied or skipped as done, and a deliberate skip is the
 * habit working rather than the habit failing.
 */
export function completionOf(habit: GridHabit): Completion {
  let done = 0;
  let judged = 0;

  for (const cell of habit.cells) {
    if (cell.state === 'satisfied') {
      done += 1;
      judged += 1;
      continue;
    }
    if (cell.state === 'partial' || cell.state === 'missed') judged += 1;
  }

  return { done, judged, percent: judged === 0 ? null : Math.round((done / judged) * 100) };
}

/**
 * How far below `from` to look for a window row.
 *
 * A quota's row is filed under the first day of its period, which for the first
 * week or month of a range is a date before the range begins. Without this, a
 * grid of August would find no row for the week that started on the 28th of July
 * and would report a met week as unknown. A month is the longest period there
 * is, so a month is enough.
 */
const PERIOD_LOOKBEHIND_DAYS = 31;

/**
 * The grid for `[from, to]`, or null before a first sync.
 *
 * Null rather than an empty grid, for the reason `planToday` gives: "I do not
 * know" and "there is nothing" are different answers, and a screen that draws
 * them the same way tells somebody their history is empty when it is merely
 * unread.
 */
export async function readGrid(
  db: SqlDatabase,
  from: LocalDate,
  to: LocalDate,
  now: number,
): Promise<Grid | null> {
  const profile = await readProfile(db);
  if (profile === null) return null;

  const today = resolveLocalDate(now, profile.timezone, profile.dayStart);
  if (from > to) return { from, to, today, habits: [] };

  const stored = (await readHabits(db)).filter(
    (habit) => habit.archivedAt === null && habit.definition.active !== false,
  );

  const rows = await windowRows(db, addDays(from, -PERIOD_LOOKBEHIND_DAYS), to);
  const seen = await datesWithARecord(db, profile, from, to);

  const habits: GridHabit[] = [];
  for (const entry of stored) {
    habits.push(await rowFor(db, profile, entry, { from, to, now, rows, seen }));
  }

  return { from, to, today, habits };
}

interface RangeContext {
  from: LocalDate;
  to: LocalDate;
  now: number;
  rows: WindowIndex;
  seen: Set<LocalDate>;
}

async function rowFor(
  db: SqlDatabase,
  profile: Profile,
  stored: StoredHabit,
  range: RangeContext,
): Promise<GridHabit> {
  const versions = await readVersions(db, stored.key);
  const held = range.rows.get(stored.key) ?? new Map<string, WindowRow[]>();

  const cadence = cadenceOf(habitOn(stored, versions, range.to));

  const cells: GridCell[] = [];
  for (const date of cellDates(stored, versions, cadence, range)) {
    cells.push(
      await cellFor({
        db,
        windows: held.get(date) ?? [],
        habit: habitOn(stored, versions, date),
        stored,
        versions,
        profile,
        date,
        cadence,
        now: range.now,
        seen: range.seen,
      }),
    );
  }

  return {
    key: stored.key,
    name: stored.definition.name,
    icon: stored.definition.icon ?? null,
    unit: stored.definition.unit ?? null,
    cadence,
    cells,
  };
}

/**
 * The row's shape, taken from the latest plan in range rather than per date.
 *
 * A row has one shape, so a habit that became a weekly quota partway through the
 * range has to be drawn as one thing or the other. The latest wins, because that
 * is the habit somebody is looking at the history *of*. The alternative is a row
 * that is half days and half weeks, which is not a row.
 */
function cadenceOf(habit: Habit | null): Cadence {
  if (habit === null || habit.schedule.kind !== 'quota') return 'day';
  return habit.schedule.period === 'month' ? 'month' : 'week';
}

function habitOn(stored: StoredHabit, versions: StoredVersion[], date: LocalDate): Habit | null {
  return toCoreHabit(stored, planAt(versions, date));
}

/**
 * The dates this row has a cell for.
 *
 * Daily is every date in range. A quota's is every *period* the range touches,
 * found by asking `windowDateFor` where each date is filed and keeping the
 * answers — the same function that filed the rows, so these dates cannot drift
 * from what is stored.
 */
function cellDates(
  stored: StoredHabit,
  versions: StoredVersion[],
  cadence: Cadence,
  range: RangeContext,
): LocalDate[] {
  const dates: LocalDate[] = [];

  for (let date = range.from; date <= range.to; date = addDays(date, 1)) {
    if (cadence === 'day') {
      dates.push(date);
      continue;
    }

    const habit = habitOn(stored, versions, date);
    if (habit === null) continue;

    const start = windowDateFor(habit, date);
    if (!dates.includes(start)) dates.push(start);
  }

  return dates;
}

interface CellOptions {
  db: SqlDatabase;
  windows: WindowRow[];
  habit: Habit | null;
  stored: StoredHabit;
  versions: StoredVersion[];
  profile: Profile;
  date: LocalDate;
  cadence: Cadence;
  now: number;
  seen: Set<LocalDate>;
}

async function cellFor(options: CellOptions): Promise<GridCell> {
  const { db, habit, stored, versions, profile, date, cadence, now, seen } = options;
  const blank = (state: CellState): GridCell => ({
    localDate: date,
    state,
    filled: 0,
    expected: null,
  });

  // Nothing cached for this date, and the two reasons for that are not the same
  // fact: the habit was not being asked for then, or nobody has ever computed
  // it. They are told apart by asking the engine what the day *was* — through
  // `projectDay`, which decides a day exactly as `rebuildDay` does and then does
  // not write it down.
  //
  // That is also what makes `off` exact rather than a guess. A `periodic`
  // habit's rest days are a function of its last completion, which only
  // generation knows, so a plan that comes back empty is the only trustworthy
  // way to say the habit was not due.
  //
  // The case this exists for is a restore. The backup carries the habits, their
  // versions and the log, but not the window cache — that is derived — so every
  // past day of a restored phone has no row, and a grid that could only read
  // would report a complete history as `unknown`. The cost is a projection per
  // empty cell, paid once per cold range and never on the warm path.
  let windows = options.windows;
  if (windows.length === 0) {
    if (habit === null) return blank('off');
    if (date < resolveLocalDate(stored.createdAt, profile.timezone, profile.dayStart)) {
      return blank('off');
    }
    if (!appliesOnDate(habit, date)) return blank('off');

    const projected = await projectDay(db, profile, stored, date, now, versions);
    if (projected.length === 0) return blank('off');

    windows = projected.map((window) => ({
      localDate: window.local_date,
      expected: window.expected_value,
      filled: window.filled_value,
      status: window.status,
      dueAt: window.due_at,
    }));
  }

  // What the stored rows *mean* now, which is not always what they say. A row
  // written while its window was still open stays `pending` in the table forever
  // unless something rebuilds that day, so the rule that closes a window has to
  // be applied on the way out — by `settleStatus`, which is the engine's own.
  const resolved =
    habit === null
      ? windows
      : windows.map((window) => ({
          ...window,
          status: settleStatus(
            {
              status: window.status,
              due_at: window.dueAt,
              expected_value: window.expected,
              filled_value: window.filled,
            },
            habit,
            now,
          ),
        }));

  const expected = totalExpected(resolved);
  const filled = round(resolved.reduce((sum, window) => sum + window.filled, 0));
  const settled = resolved.every(
    (window) => window.status === 'satisfied' || window.status === 'skipped',
  );

  // Whether the app has any evidence the date happened at all — asked of the
  // whole day across every habit, not of this one. A day hydration has nothing
  // on is a real miss if anything else was logged; a day *nothing* was logged on
  // is a day the phone was probably off.
  //
  // Daily cells only. A quota period spans a week or a month, and a few unseen
  // days inside it do not make the period's own row unknowable.
  const sawTheDate = cadence !== 'day' || seen.has(date);

  if (settled) {
    // A ceiling is met by absence: `closeIfExpired` closes an unfilled `limit`
    // as satisfied, whether it was honoured or the phone was simply off. On a
    // date with no record at all, that green is a claim nobody made.
    const unearned = stored.definition.type === 'limit' && filled === 0 && !sawTheDate;
    if (unearned) return { ...blank('unknown'), expected };
    return { localDate: date, state: 'satisfied', filled, expected };
  }

  // Still open and not yet over. Asked of `due_at` rather than of the date, so a
  // quota's current period — whose row is filed days or weeks back — reads as
  // pending rather than missed, without this having to reason about periods.
  const open = resolved.some((window) => window.status === 'pending');
  const lastDue = Math.max(...resolved.map((window) => window.dueAt));
  if (open && lastDue > now) return { localDate: date, state: 'pending', filled, expected };

  if (filled > 0) return { localDate: date, state: 'partial', filled, expected };
  if (!sawTheDate) return { ...blank('unknown'), expected };
  return { ...blank('missed'), expected };
}

/** Null only when nothing in the cell asked for an amount at all. */
function totalExpected(windows: WindowRow[]): number | null {
  const quantified = windows.filter((window) => window.expected !== null);
  if (quantified.length === 0) return null;
  return round(quantified.reduce((sum, window) => sum + (window.expected ?? 0), 0));
}

interface WindowRow {
  localDate: string;
  expected: number | null;
  filled: number;
  status: WindowStatus;
  dueAt: number;
}

/** Every habit's rows for the range, indexed by habit and then by date. */
type WindowIndex = Map<string, Map<string, WindowRow[]>>;

async function windowRows(db: SqlDatabase, from: LocalDate, to: LocalDate): Promise<WindowIndex> {
  const rows = await db.all<{
    habit_key: string;
    local_date: string;
    expected_value: number | null;
    filled_value: number;
    status: string;
    due_at: number;
  }>(
    `SELECT habit_key, local_date, expected_value, filled_value, status, due_at
       FROM ${WINDOWS_TABLE}
      WHERE local_date >= ? AND local_date <= ?
      ORDER BY habit_key, local_date, idx`,
    [from, to],
  );

  const index: WindowIndex = new Map();

  for (const row of rows) {
    const byDate = index.get(row.habit_key) ?? new Map<string, WindowRow[]>();
    const held = byDate.get(row.local_date) ?? [];

    held.push({
      localDate: row.local_date,
      expected: row.expected_value,
      filled: row.filled_value,
      status: row.status as WindowStatus,
      dueAt: row.due_at,
    });

    byDate.set(row.local_date, held);
    index.set(row.habit_key, byDate);
  }

  return index;
}

/**
 * The local dates the app has any record of, from any habit.
 *
 * Voided entries count. A retracted log is still proof that the phone was in
 * somebody's hand that day, and this is only ever asked "was anything running",
 * never "did it go well".
 *
 * Bucketed here rather than in SQL because a local date is a function of a
 * timezone and a day boundary, which the query cannot express — the same reason
 * `rebuildDay` reads a generous instant range and matches exactly afterwards.
 */
async function datesWithARecord(
  db: SqlDatabase,
  profile: Profile,
  from: LocalDate,
  to: LocalDate,
): Promise<Set<LocalDate>> {
  const rows = await db.all<{ occurred_at: number }>(
    `SELECT occurred_at FROM ${EVENTS_TABLE} WHERE occurred_at >= ? AND occurred_at < ?`,
    [
      toInstant(from, profile.dayStart, profile.timezone),
      toInstant(addDays(to, 1), profile.dayStart, profile.timezone),
    ],
  );

  const dates = new Set<LocalDate>();
  for (const row of rows) {
    dates.add(resolveLocalDate(row.occurred_at, profile.timezone, profile.dayStart));
  }
  return dates;
}

/** Sums of floats, kept to something a screen can print. */
function round(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}
