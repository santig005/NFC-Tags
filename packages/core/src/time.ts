/**
 * Timezone-aware wall-clock helpers, built only on `Intl`.
 *
 * The package deliberately has no date library. Everything here reduces to one
 * primitive — "what is the UTC offset of this timezone at this instant" — which
 * `Intl.DateTimeFormat` answers correctly, including across DST transitions.
 *
 * No function reads the system clock. Callers always pass `now` explicitly.
 */

import type { Instant, LocalDate, LocalTime, Weekday } from './types.js';

export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      // h23 rather than hour12:false — the latter can yield hour "24" on some ICU builds.
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
}

/** The wall-clock reading a person in `timeZone` sees at `instant`. */
export function wallClockAt(instant: Instant, timeZone: string): WallClock {
  const parts = formatterFor(timeZone).formatToParts(new Date(instant));
  const read = (type: Intl.DateTimeFormatPartTypes): number => {
    const part = parts.find((p) => p.type === type);
    if (!part) throw new Error(`Intl did not return a "${type}" part for ${timeZone}`);
    return Number(part.value);
  };
  return {
    year: read('year'),
    month: read('month'),
    day: read('day'),
    hour: read('hour'),
    minute: read('minute'),
    second: read('second'),
  };
}

/** Milliseconds to add to UTC to obtain local time in `timeZone` at `instant`. */
export function timeZoneOffset(instant: Instant, timeZone: string): number {
  const wall = wallClockAt(instant, timeZone);
  const asUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
  // Intl drops sub-second precision, so compare against a floored instant.
  return asUtc - Math.floor(instant / 1000) * 1000;
}

export function parseLocalDate(date: LocalDate): { year: number; month: number; day: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) throw new Error(`Invalid LocalDate "${date}", expected YYYY-MM-DD`);
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
}

/** Parses `HH:MM`. Hour 24 is accepted and means midnight at the end of the day. */
export function parseLocalTime(time: LocalTime): { hour: number; minute: number } {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time);
  if (!match) throw new Error(`Invalid LocalTime "${time}", expected HH:MM`);
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 24 || minute > 59 || (hour === 24 && minute > 0)) {
    throw new Error(`Invalid LocalTime "${time}"`);
  }
  return { hour, minute };
}

/** Minutes since local midnight. Useful for ordering times without a date. */
export function minutesOfDay(time: LocalTime): number {
  const { hour, minute } = parseLocalTime(time);
  return hour * 60 + minute;
}

/** Minutes since local midnight for an absolute instant, in a given zone. */
export function minutesOfDayAt(instant: Instant, timeZone: string): number {
  const wall = wallClockAt(instant, timeZone);
  return wall.hour * 60 + wall.minute;
}

/** Whether an instant falls inside a wall-clock range that may wrap midnight. */
export function isWithinLocalRange(
  instant: Instant,
  timeZone: string,
  from: LocalTime,
  to: LocalTime,
): boolean {
  const current = minutesOfDayAt(instant, timeZone);
  const start = minutesOfDay(from);
  const end = minutesOfDay(to);
  return start <= end ? current >= start && current < end : current >= start || current < end;
}

/**
 * Resolves a wall-clock date and time in `timeZone` to an absolute instant.
 *
 * Guess using the offset at the naive UTC reading, then correct with the offset
 * at the candidate instant. That converges for every real zone, and matters on
 * DST days where the two offsets differ.
 *
 * Ambiguous times (the repeated hour when clocks go back) resolve to the first
 * occurrence. Nonexistent times (the skipped hour when clocks go forward) shift
 * forward past the gap. Both are the conventional choices.
 */
export function toInstant(date: LocalDate, time: LocalTime, timeZone: string): Instant {
  const { year, month, day } = parseLocalDate(date);
  const { hour, minute } = parseLocalTime(time);
  const naive = Date.UTC(year, month - 1, day, hour, minute);

  const firstOffset = timeZoneOffset(naive, timeZone);
  const firstCandidate = naive - firstOffset;
  const secondOffset = timeZoneOffset(firstCandidate, timeZone);
  if (secondOffset === firstOffset) return firstCandidate;

  const secondCandidate = naive - secondOffset;
  // If the corrected instant reads back consistently the time exists; otherwise
  // we are inside a spring-forward gap and the earlier guess is the shifted one.
  const thirdOffset = timeZoneOffset(secondCandidate, timeZone);
  return thirdOffset === secondOffset ? secondCandidate : firstCandidate;
}

export function formatLocalDate(year: number, month: number, day: number): LocalDate {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${year}-${pad(month)}-${pad(day)}`;
}

/** The calendar date visible in `timeZone` at `instant`. */
export function localDateAt(instant: Instant, timeZone: string): LocalDate {
  const wall = wallClockAt(instant, timeZone);
  return formatLocalDate(wall.year, wall.month, wall.day);
}

/**
 * The *logical* date an instant belongs to, honouring `dayStart`.
 *
 * With a `04:00` day start, 01:30 still belongs to the previous day — so staying
 * up past midnight does not silently break yesterday's streak.
 */
export function resolveLocalDate(
  instant: Instant,
  timeZone: string,
  dayStart: LocalTime = '00:00',
): LocalDate {
  const wall = wallClockAt(instant, timeZone);
  const calendarDate = formatLocalDate(wall.year, wall.month, wall.day);
  const { hour, minute } = parseLocalTime(dayStart);
  const isBeforeDayStart = wall.hour * 60 + wall.minute < hour * 60 + minute;
  return isBeforeDayStart ? addDays(calendarDate, -1) : calendarDate;
}

/** Calendar arithmetic on the date itself — never on instants, so DST cannot skew it. */
export function addDays(date: LocalDate, days: number): LocalDate {
  const { year, month, day } = parseLocalDate(date);
  const shifted = new Date(Date.UTC(year, month - 1, day + days));
  return formatLocalDate(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, shifted.getUTCDate());
}

/** Whole days between two local dates, `to - from`. */
export function daysBetween(from: LocalDate, to: LocalDate): number {
  const a = parseLocalDate(from);
  const b = parseLocalDate(to);
  const aUtc = Date.UTC(a.year, a.month - 1, a.day);
  const bUtc = Date.UTC(b.year, b.month - 1, b.day);
  return Math.round((bUtc - aUtc) / DAY_MS);
}

/** ISO weekday, 1 = Monday … 7 = Sunday. */
export function weekdayOf(date: LocalDate): Weekday {
  const { year, month, day } = parseLocalDate(date);
  const jsDay = new Date(Date.UTC(year, month - 1, day)).getUTCDay(); // 0 = Sunday
  return (jsDay === 0 ? 7 : jsDay) as Weekday;
}

export function startOfWeek(date: LocalDate, weekStartsOn: Weekday = 1): LocalDate {
  const offset = (weekdayOf(date) - weekStartsOn + 7) % 7;
  return addDays(date, -offset);
}

export function startOfMonth(date: LocalDate): LocalDate {
  const { year, month } = parseLocalDate(date);
  return formatLocalDate(year, month, 1);
}

export function startOfNextMonth(date: LocalDate): LocalDate {
  const { year, month } = parseLocalDate(date);
  return month === 12 ? formatLocalDate(year + 1, 1, 1) : formatLocalDate(year, month + 1, 1);
}

export function daysInMonth(date: LocalDate): number {
  return daysBetween(startOfMonth(date), startOfNextMonth(date));
}
