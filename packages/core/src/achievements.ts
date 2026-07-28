/**
 * Recognition at the moment of the tap.
 *
 * Deliberately not XP, levels or currency. What actually reinforces a habit is
 * immediate, honest acknowledgement of something real that just happened — so
 * every rule here fires on a fact already in the data (a streak length, a goal
 * met, a return after time away) and never on an invented score.
 *
 * These are returned in the same response the phone shows as a toast, so
 * tapping a sticker can answer "7 days in a row 🔥" without opening anything.
 */

import type { Habit, LocalDate, Progress } from './types.js';
import type { QuotaPace } from './quota.js';
import { windowDateFor } from './windows/generate.js';

export type AchievementCode =
  | 'first_log'
  | 'goal_met'
  | 'streak'
  | 'personal_best'
  | 'comeback'
  | 'quota_complete';

export interface Achievement {
  code: AchievementCode;
  title: string;
  detail: string;
  /**
   * How often it may unlock. An empty scope means once ever for this habit;
   * anything else (a date, a period, a milestone) may unlock once per value.
   */
  scope: string;
}

/** Milestones worth interrupting for. Sparse on purpose — daily praise is noise. */
const STREAK_MILESTONES = [3, 7, 14, 30, 60, 100, 200, 365];

/** Days away that make returning worth acknowledging rather than ignoring. */
const COMEBACK_THRESHOLD_DAYS = 3;

export interface EvaluateAchievementsOptions {
  habit: Habit;
  localDate: LocalDate;
  progress: Progress;
  /** Current streak, counting today. */
  streakDays: number;
  /** Longest streak reached before today. */
  bestStreakDays: number;
  /** Applied events for this habit, including the one just recorded. */
  totalEvents: number;
  /** Days between this log and the previous one. `null` when it is the first. */
  daysSincePreviousLog: number | null;
  quota?: QuotaPace | null;
}

/**
 * Candidates for this moment, most notable first. Whether each is genuinely
 * new is the caller's job — it needs the unlock history to decide.
 */
export function evaluateAchievements(options: EvaluateAchievementsOptions): Achievement[] {
  const { habit, localDate, progress, streakDays, bestStreakDays, quota } = options;
  const unlocked: Achievement[] = [];

  if (quota?.urgency === 'complete') {
    const period = habit.schedule.kind === 'quota' ? habit.schedule.period : 'week';
    unlocked.push({
      code: 'quota_complete',
      title: `${period === 'week' ? 'Weekly' : 'Monthly'} target hit`,
      detail: `${quota.target} of ${quota.target} done.`,
      scope: windowDateFor(habit, localDate),
    });
  }

  const milestone = STREAK_MILESTONES.find((value) => value === streakDays);
  if (milestone !== undefined) {
    unlocked.push({
      code: 'streak',
      title: `${milestone} days in a row 🔥`,
      detail: 'Kept it going without a gap.',
      scope: String(milestone),
    });
  }

  // Only worth saying once the run is long enough to mean something, and only
  // when it genuinely beats the previous best rather than matching it.
  if (streakDays > bestStreakDays && streakDays >= 3 && milestone === undefined) {
    unlocked.push({
      code: 'personal_best',
      title: 'Longest run yet',
      detail: `${streakDays} days beats your previous best of ${bestStreakDays}.`,
      scope: String(streakDays),
    });
  }

  if (progress.target !== null && progress.remaining === 0) {
    unlocked.push({
      code: 'goal_met',
      title: 'Done for today',
      detail: `${progress.done}${progress.unit ? ` ${progress.unit}` : ''} — target reached.`,
      scope: localDate,
    });
  }

  if (
    options.daysSincePreviousLog !== null &&
    options.daysSincePreviousLog >= COMEBACK_THRESHOLD_DAYS
  ) {
    unlocked.push({
      code: 'comeback',
      title: 'Back at it',
      detail: `${options.daysSincePreviousLog} days away, and you picked it back up.`,
      scope: localDate,
    });
  }

  if (options.totalEvents === 1) {
    unlocked.push({
      code: 'first_log',
      title: 'First one down',
      detail: 'Every streak starts here.',
      scope: '',
    });
  }

  return unlocked;
}
