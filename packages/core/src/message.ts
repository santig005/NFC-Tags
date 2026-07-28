/**
 * Human-readable progress text.
 *
 * This lives server-side by design: an iOS shortcut can display the response
 * verbatim with no logic of its own, and every future client inherits the same
 * wording for free.
 */

import type { Progress } from './types.js';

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

function trim(value: number): string {
  return String(Math.round(value * 100) / 100);
}
