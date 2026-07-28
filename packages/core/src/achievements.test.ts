import { describe, it, expect } from 'vitest';
import { evaluateAchievements } from './achievements.js';
import type { EvaluateAchievementsOptions } from './achievements.js';
import { gym, hydration } from './__fixtures__/habits.js';
import type { Progress } from './types.js';

const progress = (overrides: Partial<Progress> = {}): Progress => ({
  done: 500,
  target: 2500,
  unit: 'ml',
  behind_by: 0,
  remaining: 2000,
  next_due_at: null,
  windows_satisfied: 1,
  windows_total: 5,
  ...overrides,
});

const options = (overrides: Partial<EvaluateAchievementsOptions> = {}) =>
  evaluateAchievements({
    habit: hydration,
    localDate: '2026-07-28',
    progress: progress(),
    streakDays: 1,
    bestStreakDays: 5,
    totalEvents: 10,
    daysSincePreviousLog: 0,
    ...overrides,
  });

const codes = (result: ReturnType<typeof options>): string[] => result.map((item) => item.code);

describe('quiet by default', () => {
  it('says nothing for an ordinary tap', () => {
    expect(options()).toEqual([]);
  });

  it('says nothing on a non-milestone streak day', () => {
    expect(options({ streakDays: 4, bestStreakDays: 30 })).toEqual([]);
  });
});

describe('streaks', () => {
  it.each([3, 7, 14, 30, 60, 100, 200, 365])('celebrates day %i', (days) => {
    const result = options({ streakDays: days, bestStreakDays: 1000 });
    expect(codes(result)).toContain('streak');
    expect(result[0]?.title).toBe(`${days} days in a row 🔥`);
  });

  it('scopes a milestone so it cannot unlock twice', () => {
    expect(options({ streakDays: 7, bestStreakDays: 1000 })[0]?.scope).toBe('7');
  });

  it('reports a new personal best', () => {
    const result = options({ streakDays: 6, bestStreakDays: 5 });
    expect(codes(result)).toContain('personal_best');
    expect(result[0]?.detail).toContain('previous best of 5');
  });

  it('does not claim a personal best for merely matching one', () => {
    expect(codes(options({ streakDays: 5, bestStreakDays: 5 }))).not.toContain('personal_best');
  });

  it('does not double up when a milestone is also a personal best', () => {
    // Two notifications for the same fact is noise; the milestone says it better.
    const result = codes(options({ streakDays: 7, bestStreakDays: 5 }));
    expect(result).toContain('streak');
    expect(result).not.toContain('personal_best');
  });
});

describe('daily goal', () => {
  it('acknowledges hitting the target', () => {
    const result = options({ progress: progress({ done: 2500, remaining: 0 }) });
    expect(codes(result)).toContain('goal_met');
    expect(result[0]?.detail).toBe('2500 ml — target reached.');
  });

  it('scopes it per day so it can recur tomorrow', () => {
    const result = options({ progress: progress({ remaining: 0 }) });
    expect(result[0]?.scope).toBe('2026-07-28');
  });

  it('stays quiet for a habit with no target', () => {
    const result = options({ progress: progress({ target: null, remaining: null }) });
    expect(codes(result)).not.toContain('goal_met');
  });
});

describe('returning after time away', () => {
  it('acknowledges a comeback', () => {
    const result = options({ daysSincePreviousLog: 9 });
    expect(codes(result)).toContain('comeback');
    expect(result[0]?.detail).toContain('9 days away');
  });

  it('ignores an ordinary one-day gap', () => {
    expect(codes(options({ daysSincePreviousLog: 1 }))).not.toContain('comeback');
  });

  it('does not treat a first-ever log as a comeback', () => {
    const result = codes(options({ daysSincePreviousLog: null, totalEvents: 1 }));
    expect(result).toContain('first_log');
    expect(result).not.toContain('comeback');
  });
});

describe('first log', () => {
  it('fires once, ever', () => {
    const result = options({ totalEvents: 1, daysSincePreviousLog: null });
    expect(codes(result)).toContain('first_log');
    expect(result.find((item) => item.code === 'first_log')?.scope).toBe('');
  });
});

describe('quota', () => {
  it('celebrates hitting the weekly target', () => {
    const result = evaluateAchievements({
      habit: gym,
      localDate: '2026-07-31',
      progress: progress({ target: 3, done: 3, unit: 'sessions', remaining: 0 }),
      streakDays: 1,
      bestStreakDays: 5,
      totalEvents: 12,
      daysSincePreviousLog: 2,
      quota: {
        done: 3,
        target: 3,
        sessions_remaining: 0,
        days_remaining: 3,
        slack: 3,
        available_today: true,
        urgency: 'complete',
      },
    });

    expect(result[0]?.code).toBe('quota_complete');
    expect(result[0]?.title).toBe('Weekly target hit');
    // Scoped to the week so it unlocks again next week, not twice this one.
    expect(result[0]?.scope).toBe('2026-07-27');
  });

  it('stays quiet while the target is still open', () => {
    const result = evaluateAchievements({
      habit: gym,
      localDate: '2026-07-31',
      progress: progress({ target: 3, done: 1, unit: 'sessions', remaining: 2 }),
      streakDays: 1,
      bestStreakDays: 5,
      totalEvents: 12,
      daysSincePreviousLog: 2,
      quota: {
        done: 1,
        target: 3,
        sessions_remaining: 2,
        days_remaining: 3,
        slack: 1,
        available_today: true,
        urgency: 'tight',
      },
    });

    expect(codes(result)).not.toContain('quota_complete');
  });
});
