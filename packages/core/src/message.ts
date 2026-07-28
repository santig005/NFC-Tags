/**
 * Human-readable progress text.
 *
 * This lives server-side by design: an iOS shortcut can display the response
 * verbatim with no logic of its own, and every future client inherits the same
 * wording for free.
 */

import type { Progress } from './types.js';
import type { QuotaPace } from './quota.js';

/** Renders a quantity, promoting millilitres to litres once it reads better. */
export function formatQuantity(value: number, unit: string | null): string {
  if (unit === 'ml' && value >= 1000) {
    const litres = value / 1000;
    return `${trim(litres)} L`;
  }
  return unit ? `${trim(value)} ${unit}` : trim(value);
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
