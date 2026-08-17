/**
 * Deciding whether to interrupt someone *right now*.
 *
 * This is one of the two ways the reminder rules are asked, and the rules
 * themselves are not here — they are in [schedule.ts](schedule.ts), which
 * produces every nudge a habit's day contains. All this file does is pick which
 * of them applies to this moment, and it is the shape a server with a scheduler
 * tick needs. A phone cannot poll, so it asks for the plan instead.
 *
 * The two used to be separate implementations and had drifted apart in four ways
 * for windows and entirely for quotas; `reminders.agreement.test.ts` is what
 * keeps them from doing it again. **This half has exactly one consumer, the
 * server's scheduler tick, and goes when it does** (`docs/retiring-the-server.md`
 * §4). Nothing in the rule set goes with it.
 *
 * Two rules shape what the selection is allowed to do.
 *
 * **At most one reminder per habit per evaluation.** If the scheduler is down
 * all afternoon, coming back must not fire five notifications for five expired
 * hydration windows. It fires one, for the window that still deserves action,
 * and the shortfall is carried in the message instead.
 *
 * **Silence is a feature.** Quiet hours, per-window and per-day caps, and
 * auto-muting after repeated ignores are all first-class. A documented DIY
 * attempt at exactly this product removed reminders entirely because they became
 * counterproductive; that is the failure mode being designed against.
 */

import type { ReminderCandidate, ReminderReason, ReminderUrgency } from './schedule.js';
import { breaksQuietHours, MAX_LATENESS_MS, reminderCandidates } from './schedule.js';
import type { Habit, HabitWindow, Instant, LocalDate, LocalTime } from './types.js';

export type { ReminderReason, ReminderUrgency };

export interface DueReminder {
  habit_key: string;
  window_id: string;
  reason: ReminderReason;
  urgency: ReminderUrgency;
  /** The configured offset that triggered it. `null` for a quota nudge. */
  offset_minutes: number | null;
  /** What the window still needs, so a notification action can log exactly it. */
  suggested_value: number | null;
}

export interface EvaluateRemindersOptions {
  habit: Habit;
  /** Windows for the habit's current logical date or period. */
  windows: HabitWindow[];
  now: Instant;
  timezone: string;
  /** The user's current local date. */
  today: LocalDate;
  quietHours?: { from: LocalTime; to: LocalTime } | null;
  /** Reminders already delivered for this habit today. */
  sentToday?: number;
  /** Consecutive reminders that produced no event afterwards. */
  ignoredStreak?: number;
  /** When the last quota nudge was delivered. */
  lastNudgeAt?: Instant | null;
}

export function evaluateReminders(options: EvaluateRemindersOptions): DueReminder | null {
  const { habit, windows, now, timezone, today, quietHours, sentToday = 0 } = options;
  const config = habit.reminders;

  if (!config) return null;

  // The daily cap, counted from what actually went out. The plan applies the same
  // cap to its own front, because nothing will be awake to count.
  if (sentToday >= (config.max_per_day ?? Number.POSITIVE_INFINITY)) return null;

  // Asked of *now* as well as of the nudge's own instant, because a tick running
  // late is delivering at a different moment than the one it is delivering for:
  // a 22:25 nudge sent by a 22:35 tick lands inside quiet hours that start at
  // 22:30. The candidates were already filtered on their own instants, so this
  // only ever adds silence — which is the side to err on.
  if (breaksQuietHours(config, quietHours, now, timezone)) return null;

  const candidates = reminderCandidates({
    habit,
    windows,
    timezone,
    date: today,
    quietHours,
    ignoredStreak: options.ignoredStreak,
    lastNudgeAt: options.lastNudgeAt,
  });

  let best: ReminderCandidate | null = null;

  for (const candidate of atTheCursor(candidates)) {
    // The moment has to have arrived, and not too long ago. Both bounds matter:
    // firing early is a lie about the deadline, and firing hours late is noise
    // about a day that is over.
    if (now < candidate.at || now > candidate.at + MAX_LATENESS_MS) continue;

    // Latest eligible wins: it is the window still worth acting on, and it is
    // what keeps a catch-up tick to one notification.
    if (!best || candidate.at > best.at) best = candidate;
  }

  if (!best) return null;

  return {
    habit_key: habit.key,
    window_id: best.window.id,
    reason: best.reason,
    urgency: best.urgency,
    offset_minutes: best.offset_minutes,
    suggested_value: best.suggested_value,
  };
}

/**
 * The candidates a cursor is actually pointing at, one per window at most.
 *
 * This is the difference between the two callers, and it is not a disagreement
 * about the rules. A tick delivers one nudge and advances `reminders_sent` by
 * one, so the only candidate it may consider is the one that cursor names; a plan
 * registers the whole remaining set at once, because nothing will be awake to
 * advance anything.
 *
 * The exact index matters rather than "the earliest still standing". Firing a
 * later one leaves the cursor pointing at a nudge that has already gone out, and
 * the next tick sends it again — which is the one failure a reminder must not
 * have, since being nudged twice is what makes people turn notifications off.
 */
function atTheCursor(candidates: ReminderCandidate[]): ReminderCandidate[] {
  return candidates.filter(
    (candidate) =>
      // A quota is paced by `lastNudgeAt` instead, because its one window spans
      // the whole period: a cursor would spend the week's nudges on its first
      // day and then hold the window closed for the six that matter.
      candidate.reason === 'quota_pace' ||
      candidate.index === (candidate.window.reminders_sent ?? 0),
  );
}
