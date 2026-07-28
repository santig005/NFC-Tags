import { describe, it, expect } from 'vitest';
import { computeProgress } from './progress.js';
import { buildProgressMessage, formatQuantity } from './message.js';
import { applyEvent } from './apply/applyEvent.js';
import { generateWindows } from './windows/generate.js';
import { toInstant } from './time.js';
import { TZ_NO_DST, hydration, materialise } from './__fixtures__/habits.js';
import type { HabitWindow } from './types.js';

const DATE = '2026-07-28';
const at = (time: string): number => toInstant(DATE, time, TZ_NO_DST);

const freshWindows = (): HabitWindow[] =>
  materialise(
    generateWindows({ habit: hydration, localDate: DATE, timezone: TZ_NO_DST }),
    hydration,
    DATE,
  );

describe('computeProgress', () => {
  it('reports nothing done at the start of the day', () => {
    const progress = computeProgress({ habit: hydration, windows: freshWindows(), now: at('07:30') });

    expect(progress).toMatchObject({
      done: 0,
      target: 2500,
      unit: 'ml',
      behind_by: 0,
      remaining: 2500,
      windows_satisfied: 0,
      windows_total: 5,
    });
    expect(progress.next_due_at).toBe(at('09:36'));
  });

  it('counts expired unsatisfied windows as behind', () => {
    // 12:30: windows 0 and 1 are both past due and untouched.
    const progress = computeProgress({ habit: hydration, windows: freshWindows(), now: at('12:30') });

    expect(progress.behind_by).toBe(1000);
    expect(progress.next_due_at).toBe(at('14:48'));
  });

  it('does not count a partially filled expired window twice', () => {
    const windows = freshWindows();
    windows[0]!.filled_value = 200;

    const progress = computeProgress({ habit: hydration, windows, now: at('10:00') });
    expect(progress.behind_by).toBe(300);
  });

  it('reports zero behind after getting ahead — the reason the cascade exists', () => {
    // Two servings at 08:00, then check in at 12:30. Windows 0 and 1 are past
    // due but already satisfied, so nothing is owed and no reminder is due.
    const applied = applyEvent({
      habit: hydration,
      windows: freshWindows(),
      event: { client_event_id: 'evt-1', source: 'nfc', occurred_at: at('08:00'), value: 1000 },
      now: at('08:00'),
    });
    expect(applied.status).toBe('applied');
    if (applied.status !== 'applied') return;

    const progress = computeProgress({
      habit: hydration,
      windows: applied.windows,
      now: at('12:30'),
    });

    expect(progress.behind_by).toBe(0);
    expect(progress.done).toBe(1000);
    expect(progress.remaining).toBe(1500);
    expect(progress.next_due_at).toBe(at('14:48'));
  });

  it('ignores skipped windows when measuring shortfall', () => {
    const windows = freshWindows();
    windows[0]!.status = 'skipped';

    const progress = computeProgress({ habit: hydration, windows, now: at('12:30') });
    expect(progress.behind_by).toBe(500);
  });

  it('returns no next deadline once the day is over', () => {
    const progress = computeProgress({ habit: hydration, windows: freshWindows(), now: at('21:00') });
    expect(progress.next_due_at).toBeNull();
    expect(progress.behind_by).toBe(2500);
  });
});

describe('messages', () => {
  it('promotes millilitres to litres once they read better', () => {
    expect(formatQuantity(500, 'ml')).toBe('500 ml');
    expect(formatQuantity(1500, 'ml')).toBe('1.5 L');
    expect(formatQuantity(2, 'cups')).toBe('2 cups');
    expect(formatQuantity(3, null)).toBe('3');
  });

  it('says how far behind the user is', () => {
    const progress = computeProgress({ habit: hydration, windows: freshWindows(), now: at('12:30') });
    expect(buildProgressMessage({ progress })).toBe('0 ml of 2.5 L · 1 L behind');
  });

  it('confirms being on track', () => {
    const windows = freshWindows();
    windows[0]!.filled_value = 500;
    windows[0]!.status = 'satisfied';

    const progress = computeProgress({ habit: hydration, windows, now: at('10:00') });
    expect(buildProgressMessage({ progress })).toBe('500 ml of 2.5 L · on track');
  });

  it('announces completion', () => {
    const windows = freshWindows().map((window) => ({
      ...window,
      filled_value: 500,
      status: 'satisfied' as const,
    }));

    const progress = computeProgress({ habit: hydration, windows, now: at('20:30') });
    expect(buildProgressMessage({ progress })).toBe('2.5 L of 2.5 L · done for today');
  });

  it('warns when a limit has been exceeded', () => {
    const progress = computeProgress({ habit: hydration, windows: freshWindows(), now: at('08:00') });
    expect(buildProgressMessage({ progress, overLimit: true })).toContain('over your limit');
  });
});
