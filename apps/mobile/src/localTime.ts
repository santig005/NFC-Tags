/**
 * Wall-clock times as the form handles them, away from the widget that shows them.
 *
 * These were free-text fields, and the cost showed up in the data rather than on
 * the screen: `localTimeSchema` accepts `8:00` as readily as `08:00`, so what
 * somebody typed is what got stored, and the habits list ended up reading
 * "before 8:00" beside "At 05:00" for two habits configured the same way. A
 * picker cannot produce that, and normalising here means the ones already stored
 * are repaired the next time they are saved.
 *
 * `24:00` is deliberately representable: the schema allows it for end-of-day,
 * and a picker that could not express it would quietly refuse a habit that
 * already exists.
 */

/** Minutes since midnight, or null for anything that is not a time. */
export function parseLocalTime(raw: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(raw.trim());
  if (!match) return null;

  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour === 24 && minute === 0) return 24 * 60;
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

/** Minutes since midnight as `HH:MM`, always padded. */
export function formatLocalTime(minutes: number): string {
  const clamped = Math.max(0, Math.min(24 * 60, Math.round(minutes)));
  const hour = Math.floor(clamped / 60);
  const minute = clamped % 60;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/**
 * A stored time made presentable, leaving anything unparseable alone.
 *
 * Returning the raw string rather than a placeholder is the point: a value this
 * cannot read is a value the schema will reject, and the person needs to see
 * what it actually says in order to fix it.
 */
export function normaliseLocalTime(raw: string): string {
  const minutes = parseLocalTime(raw);
  return minutes === null ? raw.trim() : formatLocalTime(minutes);
}

/**
 * A comma-separated list of times, in order and without duplicates.
 *
 * Sorted because two reminder times mean nothing as a sequence and everything as
 * a set — and because `planReminders` used to slice an unsorted list, so the
 * order somebody typed decided which nudge survived a cap.
 */
export function parseTimeList(raw: string): string[] {
  const times = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
    .map(normaliseLocalTime);

  return [...new Set(times)].sort(compareTimes);
}

export function formatTimeList(times: readonly string[]): string {
  return times.join(', ');
}

/** Unparseable entries sort last, where they are visible rather than buried. */
function compareTimes(left: string, right: string): number {
  const a = parseLocalTime(left);
  const b = parseLocalTime(right);
  if (a === null && b === null) return left.localeCompare(right);
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}
