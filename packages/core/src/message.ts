/**
 * Human-readable progress text.
 *
 * This lives server-side by design: an iOS shortcut can display the response
 * verbatim with no logic of its own, and every future client inherits the same
 * wording for free.
 */

import type { Progress } from './types.js';
import type { QuotaPace } from './quota.js';

/**
 * Units of measurement, which never take a plural.
 *
 * "500 mls" is wrong in a way "500 doses" is not: a symbol is an abbreviation,
 * not a noun. Everything outside this set is treated as something countable.
 */
const INVARIANT_UNITS = new Set([
  'ml',
  'l',
  'cl',
  'dl',
  'g',
  'kg',
  'mg',
  'oz',
  'lb',
  'km',
  'm',
  'cm',
  'mm',
  'mi',
  'ft',
  'min',
  's',
  'h',
  'kcal',
  'cal',
  '%',
]);

/**
 * Pluralises a countable unit.
 *
 * Units are written in the singular by convention — `dose`, `session`, `page`.
 * A unit that already ends in `s` is taken as being plural already and left
 * alone, because "3 sessionses" is a worse failure than the slightly stiff
 * "1 sessions", and writing the plural is the mistake people actually make.
 */
function pluralise(count: number, unit: string): string {
  if (count === 1 || INVARIANT_UNITS.has(unit.toLowerCase())) return unit;
  if (unit.endsWith('s')) return unit;
  return /(x|z|ch|sh)$/.test(unit) ? `${unit}es` : `${unit}s`;
}

/** Renders a quantity, promoting millilitres to litres once it reads better. */
export function formatQuantity(value: number, unit: string | null): string {
  if (unit === 'ml' && value >= 1000) {
    const litres = value / 1000;
    return `${trim(litres)} L`;
  }
  if (!unit) return trim(value);

  // The rounded figure decides the plural, so "1 dose" is never printed next to
  // a value the reader sees as 1.5.
  const shown = trim(value);
  return `${shown} ${pluralise(Number(shown), unit)}`;
}

export interface BuildProgressMessageOptions {
  progress: Progress;
  overLimit?: boolean;
}

export function buildProgressMessage(options: BuildProgressMessageOptions): string {
  const { progress, overLimit = false } = options;
  const { done, target, unit, behind_by: behindBy } = progress;

  if (overLimit) {
    return target === null
      ? `${formatQuantity(done, unit)} · over your limit`
      : `${formatQuantity(done, unit)} of ${formatQuantity(target, unit)} · over your limit`;
  }

  if (target === null) {
    return `${formatQuantity(done, unit)} logged`;
  }

  const headline = `${formatQuantity(done, unit)} of ${formatQuantity(target, unit)}`;

  if (behindBy > 0) {
    return `${headline} · ${formatQuantity(behindBy, unit)} behind`;
  }
  if (progress.remaining === 0) {
    return `${headline} · done for today`;
  }
  return `${headline} · on track`;
}

export interface BuildQuotaMessageOptions {
  pace: QuotaPace;
  period: 'week' | 'month';
}

/**
 * Quota progress reads in sessions and days, not litres and shortfalls — and
 * it says plainly when the period is out of reach rather than pretending.
 */
export function buildQuotaMessage(options: BuildQuotaMessageOptions): string {
  const { pace, period } = options;
  const headline = `${pace.done} of ${pace.target} this ${period}`;

  switch (pace.urgency) {
    case 'complete':
      return `${headline} · done 🎉`;
    case 'lost':
      return `${headline} · not reachable this ${period}`;
    case 'critical':
      // "Go today" is wrong advice on a day the habit cannot happen — a
      // weekend-only commitment read on a Wednesday needs the other wording.
      return pace.available_today
        ? `${headline} · ${plural(pace.days_remaining, 'day')} left, go today`
        : `${headline} · ${plural(pace.days_remaining, 'day')} left, every one counts`;
    case 'tight':
    case 'relaxed':
      return `${headline} · ${plural(pace.days_remaining, 'day')} left`;
  }
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function trim(value: number): string {
  return String(Math.round(value * 100) / 100);
}
