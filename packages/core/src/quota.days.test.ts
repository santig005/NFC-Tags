import { describe, it, expect } from 'vitest';
import { computeQuotaPace } from './quota.js';
import { evaluateReminders } from './reminders.js';
import { generateWindows } from './windows/generate.js';
import { toInstant, DAY_MS } from './time.js';
import { TZ_NO_DST, materialise } from './__fixtures__/habits.js';
import type { Habit, HabitWindow } from './types.js';

// The week of 2026-07-27: Monday the 27th through Sunday the 2nd of August.
const MONDAY = '2026-07-27';
const WEDNESDAY = '2026-07-29';
const SATURDAY = '2026-08-01';
const SUNDAY = '2026-08-02';

/** Once a week, but only on a weekend — a call to family. */
const weekendCall: Habit = {
  id: 'habit-family',
  key: 'family-call',
  type: 'quota',
  unit: 'calls',
  step_value: 1,
  days_of_week: [6, 7],
  schedule: { kind: 'quota', period: 'week', target_count: 1, preferred_time: '11:00' },
  reminders: { offsets_minutes: [0], max_per_day: 1 },
};

/** Once a week, any day at all — a walk. */
const walk: Habit = {
  ...weekendCall,
  id: 'habit-walk',
  key: 'walk',
  days_of_week: undefined,
};

function windowFor(habit: Habit, today: string, filled = 0): HabitWindow {
  const [window] = materialise(
    generateWindows({ habit, localDate: today, timezone: TZ_NO_DST }),
    habit,
  );
  if (!window) throw new Error('expected a quota window');
  return { ...window, filled_value: filled };
}

describe('restricted days still produce the period window', () => {
  it('exists on a day the habit cannot happen', () => {
    // Filtering the window away on a Wednesday would erase the whole week's
    // target rather than merely marking Wednesday unavailable.
    const windows = generateWindows({
      habit: weekendCall,
      localDate: WEDNESDAY,
      timezone: TZ_NO_DST,
    });
    expect(windows).toHaveLength(1);
    expect(windows[0]?.local_date).toBe(MONDAY);
  });
});

describe('pacing counts only days the habit may happen on', () => {
  it('sees two chances left on a Wednesday, not five', () => {
    const pace = computeQuotaPace({
      habit: weekendCall,
      window: windowFor(weekendCall, WEDNESDAY),
      today: WEDNESDAY,
    });

    expect(pace?.days_remaining).toBe(2);
    expect(pace?.slack).toBe(1);
    expect(pace?.urgency).toBe('tight');
  });

  it('sees every day as a chance when there is no restriction', () => {
    const pace = computeQuotaPace({
      habit: walk,
      window: windowFor(walk, WEDNESDAY),
      today: WEDNESDAY,
    });

    expect(pace?.days_remaining).toBe(5);
    expect(pace?.urgency).toBe('relaxed');
  });

  it('turns critical on the last available day', () => {
    const pace = computeQuotaPace({
      habit: weekendCall,
      window: windowFor(weekendCall, SUNDAY),
      today: SUNDAY,
    });

    expect(pace?.days_remaining).toBe(1);
    expect(pace?.slack).toBe(0);
    expect(pace?.urgency).toBe('critical');
  });

  it('reports the week as lost once the available days run out', () => {
    const habit: Habit = {
      ...weekendCall,
      schedule: { kind: 'quota', period: 'week', target_count: 2, preferred_time: '11:00' },
    };
    // Two calls owed on a Sunday, with only Sunday left.
    const pace = computeQuotaPace({ habit, window: windowFor(habit, SUNDAY), today: SUNDAY });
    expect(pace?.urgency).toBe('lost');
  });
});

describe('nudges', () => {
  const evaluateOn = (habit: Habit, today: string, time: string) =>
    evaluateReminders({
      habit,
      windows: [windowFor(habit, today)],
      now: toInstant(today, time, TZ_NO_DST),
      timezone: TZ_NO_DST,
      today,
      lastNudgeAt: toInstant(today, time, TZ_NO_DST) - 7 * DAY_MS,
    });

  it('stays silent on a day the habit cannot happen', () => {
    // There is nothing the user could do about it on a Wednesday.
    expect(evaluateOn(weekendCall, WEDNESDAY, '11:00')).toBeNull();
  });

  it('nudges on an available day', () => {
    expect(evaluateOn(weekendCall, SATURDAY, '11:00')).toMatchObject({ reason: 'quota_pace' });
  });

  it('nudges on any day when the habit is unrestricted', () => {
    expect(evaluateOn(walk, WEDNESDAY, '11:00')).toMatchObject({ reason: 'quota_pace' });
  });
});
