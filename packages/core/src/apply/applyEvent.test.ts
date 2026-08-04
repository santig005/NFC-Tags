import { describe, it, expect } from 'vitest';
import { applyEvent } from './applyEvent.js';
import { generateWindows } from '../windows/generate.js';
import { toInstant, HOUR_MS } from '../time.js';
import {
  TZ_NO_DST,
  caffeine,
  hydration,
  materialise,
  medication,
  windDown,
} from '../__fixtures__/habits.js';
import type { EventInput, Habit, HabitWindow } from '../types.js';

const DATE = '2026-07-28';
const at = (time: string): number => toInstant(DATE, time, TZ_NO_DST);

function windowsFor(habit: Habit, options: { dayStart?: string } = {}): HabitWindow[] {
  return materialise(
    generateWindows({ habit, localDate: DATE, timezone: TZ_NO_DST, ...options }),
    habit,
    DATE,
  );
}

function tap(overrides: Partial<EventInput> = {}): EventInput {
  return {
    client_event_id: `evt-${Math.random()}`,
    source: 'nfc',
    occurred_at: at('08:00'),
    ...overrides,
  };
}

describe('allocation', () => {
  it('fills the first window with a single tap', () => {
    const result = applyEvent({
      habit: hydration,
      windows: windowsFor(hydration),
      event: tap(),
      now: at('08:00'),
    });

    expect(result.status).toBe('applied');
    if (result.status !== 'applied') return;
    expect(result.allocations).toEqual([{ window_index: 0, value: 500, satisfied: true }]);
    expect(result.windows[0]?.status).toBe('satisfied');
    expect(result.windows[1]?.status).toBe('pending');
    expect(result.bonus_value).toBe(0);
  });

  it('cascades surplus into later windows', () => {
    // Two servings at once: this must satisfy windows 0 AND 1, so no reminder
    // fires at noon for something already done.
    const result = applyEvent({
      habit: hydration,
      windows: windowsFor(hydration),
      event: tap({ value: 1000 }),
      now: at('08:00'),
    });

    expect(result.status).toBe('applied');
    if (result.status !== 'applied') return;
    expect(result.allocations).toEqual([
      { window_index: 0, value: 500, satisfied: true },
      { window_index: 1, value: 500, satisfied: true },
    ]);
    expect(result.windows.filter((w) => w.status === 'satisfied')).toHaveLength(2);
  });

  it('leaves a window pending on a partial fill', () => {
    const result = applyEvent({
      habit: hydration,
      windows: windowsFor(hydration),
      event: tap({ value: 250 }),
      now: at('08:00'),
    });

    expect(result.status).toBe('applied');
    if (result.status !== 'applied') return;
    expect(result.windows[0]?.status).toBe('pending');
    expect(result.windows[0]?.filled_value).toBe(250);
    expect(result.allocations[0]?.satisfied).toBe(false);
  });

  it('records value beyond every window as a bonus', () => {
    const result = applyEvent({
      habit: hydration,
      windows: windowsFor(hydration),
      event: tap({ value: 3000 }),
      now: at('08:00'),
    });

    expect(result.status).toBe('applied');
    if (result.status !== 'applied') return;
    expect(result.windows.every((w) => w.status === 'satisfied')).toBe(true);
    expect(result.bonus_value).toBe(500);
  });

  it('keeps surplus out of later windows when carry_over is off', () => {
    const habit: Habit = {
      ...hydration,
      schedule: { kind: 'distributed', start: '07:00', end: '20:00', carry_over: false },
    };
    const result = applyEvent({
      habit,
      windows: windowsFor(habit),
      event: tap({ value: 1000 }),
      now: at('08:00'),
    });

    expect(result.status).toBe('applied');
    if (result.status !== 'applied') return;
    expect(result.windows[1]?.status).toBe('pending');
    expect(result.bonus_value).toBe(500);
  });

  it('never fills a skipped window', () => {
    const windows = windowsFor(hydration);
    windows[0]!.status = 'skipped';

    const result = applyEvent({
      habit: hydration,
      windows,
      event: tap(),
      now: at('08:00'),
    });

    expect(result.status).toBe('applied');
    if (result.status !== 'applied') return;
    expect(result.windows[0]?.status).toBe('skipped');
    expect(result.windows[1]?.status).toBe('satisfied');
  });

  it('satisfies a check-off window that has no numeric expectation', () => {
    const result = applyEvent({
      habit: windDown,
      windows: windowsFor(windDown),
      event: tap({ occurred_at: at('21:00') }),
      now: at('21:00'),
    });

    expect(result.status).toBe('applied');
    if (result.status !== 'applied') return;
    expect(result.windows[0]?.status).toBe('satisfied');
    expect(result.bonus_value).toBe(0);
  });

  it('fills the earliest pending window even when logged early', () => {
    // A dose taken at 07:45 belongs to the 08:00 slot, not to nothing.
    const result = applyEvent({
      habit: medication,
      windows: windowsFor(medication),
      event: tap({ occurred_at: at('07:45') }),
      now: at('07:45'),
    });

    expect(result.status).toBe('applied');
    if (result.status !== 'applied') return;
    expect(result.allocations).toEqual([{ window_index: 0, value: 1, satisfied: true }]);
  });
});

describe('limit habits', () => {
  it('accumulates without ever satisfying the window', () => {
    const result = applyEvent({
      habit: caffeine,
      windows: windowsFor(caffeine, { dayStart: '04:00' }),
      event: tap({ value: 1 }),
      now: at('08:00'),
    });

    expect(result.status).toBe('applied');
    if (result.status !== 'applied') return;
    expect(result.windows[0]?.status).toBe('pending');
    expect(result.windows[0]?.filled_value).toBe(1);
    expect(result.over_limit).toBe(false);
  });

  it('flags going over the ceiling', () => {
    const windows = windowsFor(caffeine, { dayStart: '04:00' });
    windows[0]!.filled_value = 2;

    const result = applyEvent({
      habit: caffeine,
      windows,
      event: tap({ value: 1 }),
      now: at('08:00'),
    });

    expect(result.status).toBe('applied');
    if (result.status !== 'applied') return;
    expect(result.over_limit).toBe(true);
  });
});

describe('duplicate protection', () => {
  it('rejects a repeated client_event_id from any source', () => {
    const event = tap({ source: 'manual', client_event_id: 'evt-1' });
    const result = applyEvent({
      habit: hydration,
      windows: windowsFor(hydration),
      event,
      now: at('08:00'),
      recentEvents: [{ client_event_id: 'evt-1', source: 'manual', occurred_at: at('07:00') }],
    });

    expect(result).toMatchObject({ status: 'duplicate', reason: 'idempotent' });
  });

  it('debounces a bounced NFC read', () => {
    const result = applyEvent({
      habit: hydration,
      windows: windowsFor(hydration),
      event: tap({ occurred_at: at('08:00') + 5_000 }),
      now: at('08:00') + 5_000,
      recentEvents: [{ client_event_id: 'evt-a', source: 'nfc', occurred_at: at('08:00') }],
    });

    expect(result).toMatchObject({ status: 'duplicate', reason: 'debounce' });
  });

  it('lets a tap through once the debounce window has passed', () => {
    // hydration.dedupe_seconds is 90.
    const result = applyEvent({
      habit: hydration,
      windows: windowsFor(hydration),
      event: tap({ occurred_at: at('08:00') + 91_000 }),
      now: at('08:00') + 91_000,
      recentEvents: [{ client_event_id: 'evt-a', source: 'nfc', occurred_at: at('08:00') }],
    });

    expect(result.status).toBe('applied');
  });

  it('never debounces deliberate entries', () => {
    // Logging two servings back to back on purpose must both count.
    for (const source of ['manual', 'widget', 'notification'] as const) {
      const result = applyEvent({
        habit: hydration,
        windows: windowsFor(hydration),
        event: tap({ source, occurred_at: at('08:00') + 5_000 }),
        now: at('08:00') + 5_000,
        recentEvents: [{ client_event_id: 'evt-a', source: 'manual', occurred_at: at('08:00') }],
      });
      expect(result.status).toBe('applied');
    }
  });
});

describe('backfill', () => {
  it('revives a missed window within the backfill horizon', () => {
    const windows = windowsFor(hydration);
    windows[0]!.status = 'missed';

    const result = applyEvent({
      habit: hydration,
      windows,
      event: tap({ source: 'manual', occurred_at: at('09:00') }),
      now: at('18:00'),
    });

    expect(result.status).toBe('applied');
    if (result.status !== 'applied') return;
    expect(result.windows[0]?.status).toBe('satisfied');
    expect(result.windows[0]?.satisfied_at).toBe(at('09:00'));
  });

  it('rejects an entry older than the backfill horizon', () => {
    const habit: Habit = { ...hydration, backfill_hours: 36 };
    const result = applyEvent({
      habit,
      windows: windowsFor(habit),
      event: tap({ source: 'manual', occurred_at: at('08:00') - 40 * HOUR_MS }),
      now: at('08:00'),
    });

    expect(result).toMatchObject({ status: 'rejected', reason: 'backfill_too_old' });
  });
});

/**
 * These two tests are the whole authorisation model for editing a past day.
 *
 * The flag waives exactly one rejection. Anything it waived beyond that would be
 * a second, quieter way to write history, and the first test below would still
 * pass while the second stopped meaning anything.
 */
describe('corrections', () => {
  it('applies an entry older than the backfill horizon', () => {
    const habit: Habit = { ...hydration, backfill_hours: 36 };
    const result = applyEvent({
      habit,
      windows: windowsFor(habit),
      event: tap({ source: 'manual', occurred_at: at('08:00') - 40 * HOUR_MS }),
      now: at('08:00'),
      correction: true,
    });

    expect(result.status).toBe('applied');
  });

  it('still rejects a future timestamp', () => {
    // Nothing authorises filling a window that has not opened. A correction is
    // an assertion about what happened, and tomorrow has not.
    const result = applyEvent({
      habit: hydration,
      windows: windowsFor(hydration),
      event: tap({ source: 'manual', occurred_at: at('08:10') }),
      now: at('08:00'),
      correction: true,
    });

    expect(result).toMatchObject({ status: 'rejected', reason: 'future_timestamp' });
  });
});

describe('rejections', () => {
  it('rejects timestamps beyond the clock-skew tolerance', () => {
    const result = applyEvent({
      habit: hydration,
      windows: windowsFor(hydration),
      event: tap({ occurred_at: at('08:10') }),
      now: at('08:00'),
    });

    expect(result).toMatchObject({ status: 'rejected', reason: 'future_timestamp' });
  });

  it('tolerates a small clock skew', () => {
    const result = applyEvent({
      habit: hydration,
      windows: windowsFor(hydration),
      event: tap({ occurred_at: at('08:00') + 60_000 }),
      now: at('08:00'),
    });

    expect(result.status).toBe('applied');
  });

  it('rejects an inactive habit', () => {
    const habit: Habit = { ...hydration, active: false };
    const result = applyEvent({
      habit,
      windows: [],
      event: tap(),
      now: at('08:00'),
    });

    expect(result).toMatchObject({ status: 'rejected', reason: 'inactive_habit' });
  });

  it('rejects a non-positive value', () => {
    const result = applyEvent({
      habit: hydration,
      windows: windowsFor(hydration),
      event: tap({ value: 0 }),
      now: at('08:00'),
    });

    expect(result).toMatchObject({ status: 'rejected', reason: 'non_positive_value' });
  });
});

describe('purity', () => {
  it('does not mutate the windows it was given', () => {
    const windows = windowsFor(hydration);
    const before = structuredClone(windows);

    applyEvent({ habit: hydration, windows, event: tap(), now: at('08:00') });

    expect(windows).toEqual(before);
  });
});
