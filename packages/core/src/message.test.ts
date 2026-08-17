/**
 * The sentence every client displays verbatim.
 *
 * It had no tests of its own, which is how "0 dose of 1 dose" survived into
 * notifications: nothing in the suite ever read a message with a countable unit
 * in it. Progress and quota logic were covered, and the wording was not.
 */

import { describe, expect, it } from 'vitest';
import { buildProgressMessage, buildQuotaMessage, formatQuantity } from './message.js';
import type { Progress } from './types.js';

function progress(overrides: Partial<Progress> = {}): Progress {
  return {
    done: 0,
    target: 2500,
    unit: 'ml',
    behind_by: 0,
    remaining: 2500,
    next_due_at: null,
    windows_satisfied: 0,
    windows_total: 5,
    ...overrides,
  } as Progress;
}

describe('formatQuantity', () => {
  it('pluralises a countable unit', () => {
    expect(formatQuantity(0, 'dose')).toBe('0 doses');
    expect(formatQuantity(1, 'dose')).toBe('1 dose');
    expect(formatQuantity(2, 'dose')).toBe('2 doses');
  });

  it('leaves a symbol of measurement alone, because it is not a noun', () => {
    // "500 mls" is wrong in a way "500 doses" is not.
    expect(formatQuantity(500, 'ml')).toBe('500 ml');
    expect(formatQuantity(1, 'ml')).toBe('1 ml');
    expect(formatQuantity(30, 'min')).toBe('30 min');
    expect(formatQuantity(5, 'kg')).toBe('5 kg');
  });

  it('promotes millilitres to litres once that reads better', () => {
    expect(formatQuantity(999, 'ml')).toBe('999 ml');
    expect(formatQuantity(1000, 'ml')).toBe('1 L');
    expect(formatQuantity(2500, 'ml')).toBe('2.5 L');
  });

  it('adds -es where -s would not do', () => {
    expect(formatQuantity(2, 'box')).toBe('2 boxes');
    expect(formatQuantity(2, 'stretch')).toBe('2 stretches');
    expect(formatQuantity(2, 'wash')).toBe('2 washes');
  });

  it('leaves an already-plural unit rather than doubling it', () => {
    // The convention is the singular, but writing the plural is the mistake
    // people make, and "3 sessionses" is the worse of the two failures.
    expect(formatQuantity(3, 'sessions')).toBe('3 sessions');
  });

  it('decides the plural from the figure it actually prints', () => {
    // Rounded to "1", so the sentence must not read "1 doses".
    expect(formatQuantity(1.001, 'dose')).toBe('1 dose');
    expect(formatQuantity(1.5, 'dose')).toBe('1.5 doses');
  });

  it('says nothing about a unit that does not exist', () => {
    expect(formatQuantity(3, null)).toBe('3');
  });
});

describe('buildProgressMessage', () => {
  it('reads correctly for a single-dose habit, which was the reported bug', () => {
    const message = buildProgressMessage({
      progress: progress({ done: 0, target: 1, unit: 'dose', remaining: 1, behind_by: 1 }),
    });

    expect(message).toBe('0 doses of 1 dose · 1 dose behind');
  });

  it('reports being on track', () => {
    expect(buildProgressMessage({ progress: progress({ done: 500, remaining: 2000 }) })).toBe(
      '500 ml of 2.5 L · on track',
    );
  });

  it('reports a shortfall', () => {
    expect(
      buildProgressMessage({ progress: progress({ done: 500, remaining: 2000, behind_by: 1000 }) }),
    ).toBe('500 ml of 2.5 L · 1 L behind');
  });

  it('reports a finished day', () => {
    expect(buildProgressMessage({ progress: progress({ done: 2500, remaining: 0 }) })).toBe(
      '2.5 L of 2.5 L · done for today',
    );
  });

  it('counts without judging when there is no target', () => {
    expect(
      buildProgressMessage({ progress: progress({ done: 2, target: null, unit: 'page' }) }),
    ).toBe('2 pages logged');
  });

  it('says plainly when a ceiling has been passed', () => {
    expect(
      buildProgressMessage({
        progress: progress({ done: 3, target: 2, unit: 'cup' }),
        overLimit: true,
      }),
    ).toBe('3 cups of 2 cups · over your limit');
  });
});

describe('buildQuotaMessage', () => {
  const pace = (overrides: Record<string, unknown> = {}) =>
    ({
      done: 1,
      target: 3,
      sessions_remaining: 2,
      days_remaining: 4,
      slack: 2,
      urgency: 'relaxed',
      available_today: true,
      ...overrides,
    }) as Parameters<typeof buildQuotaMessage>[0]['pace'];

  it('counts days, and counts one correctly', () => {
    expect(buildQuotaMessage({ pace: pace(), period: 'week' })).toBe(
      '1 of 3 this week · 4 days left',
    );
    expect(buildQuotaMessage({ pace: pace({ days_remaining: 1 }), period: 'week' })).toBe(
      '1 of 3 this week · 1 day left',
    );
  });

  it('tells someone to go today only when they could', () => {
    expect(
      buildQuotaMessage({ pace: pace({ urgency: 'critical', days_remaining: 2 }), period: 'week' }),
    ).toBe('1 of 3 this week · 2 days left, go today');

    // On a day the habit cannot happen, "go today" is advice nobody can take.
    expect(
      buildQuotaMessage({
        pace: pace({ urgency: 'critical', days_remaining: 2, available_today: false }),
        period: 'week',
      }),
    ).toBe('1 of 3 this week · 2 days left, every one counts');
  });

  it('stops pretending once the period is arithmetically lost', () => {
    expect(buildQuotaMessage({ pace: pace({ urgency: 'lost' }), period: 'week' })).toBe(
      '1 of 3 this week · not reachable this week',
    );
  });

  it('celebrates a finished period', () => {
    expect(
      buildQuotaMessage({ pace: pace({ done: 3, urgency: 'complete' }), period: 'week' }),
    ).toBe('3 of 3 this week · done 🎉');
  });
});
