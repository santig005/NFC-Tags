import { describe, expect, it } from 'vitest';
import { gym, materialise, TZ_NO_DST } from './__fixtures__/habits.js';
import { applyEvent } from './apply/applyEvent.js';
import { buildQuotaMessage } from './message.js';
import { computeQuotaPace, quotaNudgeIntervalDays } from './quota.js';
import { toInstant } from './time.js';
import type { Habit, HabitWindow } from './types.js';
import { generateWindows, periodEndDate, windowDateFor } from './windows/generate.js';

// 2026-07-27 is a Monday, so the week runs Mon 27th → Sun 2nd August.
const MONDAY = '2026-07-27';
const FRIDAY = '2026-07-31';
const SUNDAY = '2026-08-02';

function weekWindow(today = MONDAY, filled = 0, habit: Habit = gym): HabitWindow {
  const plans = generateWindows({ habit, localDate: today, timezone: TZ_NO_DST });
  const [window] = materialise(plans, habit);
  if (!window) throw new Error('expected a quota window');
  return { ...window, filled_value: filled };
}

describe('period boundaries', () => {
  it('files every day of the week under the same window', () => {
    for (const date of [MONDAY, FRIDAY, SUNDAY]) {
      expect(windowDateFor(gym, date)).toBe(MONDAY);
    }
  });

  it('rolls over to the next week', () => {
    expect(windowDateFor(gym, '2026-08-03')).toBe('2026-08-03');
    expect(periodEndDate(gym, MONDAY)).toBe('2026-08-03');
  });

  it('honours a week starting on Sunday', () => {
    const habit: Habit = {
      ...gym,
      schedule: { kind: 'quota', period: 'week', target_count: 3, week_starts_on: 7 },
    };
    expect(windowDateFor(habit, FRIDAY)).toBe('2026-07-26');
  });

  it('supports monthly quotas', () => {
    const habit: Habit = { ...gym, schedule: { kind: 'quota', period: 'month', target_count: 8 } };
    expect(windowDateFor(habit, FRIDAY)).toBe('2026-07-01');
    expect(periodEndDate(habit, FRIDAY)).toBe('2026-08-01');
  });
});

describe('window generation', () => {
  it('produces one window spanning the period', () => {
    const windows = generateWindows({ habit: gym, localDate: FRIDAY, timezone: TZ_NO_DST });

    expect(windows).toHaveLength(1);
    expect(windows[0]?.local_date).toBe(MONDAY);
    expect(windows[0]?.expected_value).toBe(3);
    expect(windows[0]?.opens_at).toBe(toInstant(MONDAY, '00:00', TZ_NO_DST));
    expect(windows[0]?.due_at).toBe(toInstant('2026-08-03', '00:00', TZ_NO_DST));
  });
});

describe('logging sessions', () => {
  it('accumulates and only satisfies on the last one', () => {
    let windows = [weekWindow(MONDAY)];

    for (let session = 1; session <= 3; session += 1) {
      const result = applyEvent({
        habit: gym,
        windows,
        event: {
          client_event_id: `session-${session}`,
          source: 'nfc',
          occurred_at: toInstant(MONDAY, '19:00', TZ_NO_DST),
        },
        now: toInstant(MONDAY, '19:00', TZ_NO_DST),
      });

      expect(result.status).toBe('applied');
      if (result.status !== 'applied') return;
      windows = result.windows;

      expect(windows[0]?.filled_value).toBe(session);
      expect(windows[0]?.status).toBe(session === 3 ? 'satisfied' : 'pending');
    }
  });
});

describe('pace', () => {
  it('is relaxed at the start of the week', () => {
    // Monday: 3 owed, 7 days left.
    const pace = computeQuotaPace({ habit: gym, window: weekWindow(MONDAY), today: MONDAY });
    expect(pace).toMatchObject({ sessions_remaining: 3, days_remaining: 7, slack: 4 });
    expect(pace?.urgency).toBe('relaxed');
  });

  it('tightens as the week runs out', () => {
    // Friday with none logged: 3 owed, 3 days left — every day is needed.
    const pace = computeQuotaPace({ habit: gym, window: weekWindow(FRIDAY), today: FRIDAY });
    expect(pace).toMatchObject({ sessions_remaining: 3, days_remaining: 3, slack: 0 });
    expect(pace?.urgency).toBe('critical');
  });

  it('is tight with exactly one spare day', () => {
    const pace = computeQuotaPace({ habit: gym, window: weekWindow(FRIDAY, 1), today: FRIDAY });
    expect(pace).toMatchObject({ sessions_remaining: 2, days_remaining: 3, slack: 1 });
    expect(pace?.urgency).toBe('tight');
  });

  it('reports a period that can no longer be reached', () => {
    // Sunday with none logged: 3 owed, 1 day left.
    const pace = computeQuotaPace({ habit: gym, window: weekWindow(SUNDAY), today: SUNDAY });
    expect(pace?.slack).toBe(-2);
    expect(pace?.urgency).toBe('lost');
  });

  it('reports completion regardless of days left', () => {
    const pace = computeQuotaPace({ habit: gym, window: weekWindow(MONDAY, 3), today: MONDAY });
    expect(pace?.urgency).toBe('complete');
    expect(pace?.sessions_remaining).toBe(0);
  });

  it('reports zero days left for a window from a past period', () => {
    const stale = weekWindow(MONDAY);
    const pace = computeQuotaPace({ habit: gym, window: stale, today: '2026-08-05' });
    expect(pace?.days_remaining).toBe(0);
    expect(pace?.urgency).toBe('lost');
  });
});

describe('nudge cadence', () => {
  it('spaces out when there is room and goes daily when there is not', () => {
    expect(quotaNudgeIntervalDays('relaxed')).toBe(3);
    expect(quotaNudgeIntervalDays('tight')).toBe(2);
    expect(quotaNudgeIntervalDays('critical')).toBe(1);
  });

  it('goes silent once finished or out of reach', () => {
    expect(quotaNudgeIntervalDays('complete')).toBeNull();
    expect(quotaNudgeIntervalDays('lost')).toBeNull();
  });
});

describe('messages', () => {
  it('counts sessions and days rather than shortfall', () => {
    const pace = computeQuotaPace({ habit: gym, window: weekWindow(FRIDAY, 1), today: FRIDAY });
    expect(buildQuotaMessage({ pace: pace!, period: 'week' })).toBe(
      '1 of 3 this week · 3 days left',
    );
  });

  it('says plainly when the period is out of reach', () => {
    const pace = computeQuotaPace({ habit: gym, window: weekWindow(SUNDAY), today: SUNDAY });
    expect(buildQuotaMessage({ pace: pace!, period: 'week' })).toContain('not reachable');
  });

  it('celebrates completion', () => {
    const pace = computeQuotaPace({ habit: gym, window: weekWindow(MONDAY, 3), today: MONDAY });
    expect(buildQuotaMessage({ pace: pace!, period: 'week' })).toBe('3 of 3 this week · done 🎉');
  });
});
