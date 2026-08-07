/**
 * Unlocking recognition, once.
 *
 * The engine proposes what this moment could be worth acknowledging; the
 * database decides whether it is actually new. That split is what keeps the
 * rules pure and makes "seven days in a row" fire on the seventh day and never
 * again on the eighth tap of the seventh day.
 */

import { and, count, desc, eq, lt } from 'drizzle-orm';
import { evaluateAchievements, resolveLocalDate } from '@nfc-tags/core';
import type { LocalDate, Progress, QuotaPace } from '@nfc-tags/core';
import type { AchievementPayload } from '@nfc-tags/schemas';
import type { Db } from '../db/client.js';
import { achievements, events } from '../db/schema.js';
import type { HabitRow, UserRow } from '../db/schema.js';
import { coreHabitOn } from './habitVersions.js';
import { summariseStreaks } from './streak.js';
import { newId } from '../ids.js';
import { daysBetween } from '@nfc-tags/core';

export interface UnlockOptions {
  user: UserRow;
  habit: HabitRow;
  localDate: LocalDate;
  progress: Progress;
  quota: QuotaPace | null;
  /** The event that triggered this, so its own timestamp is excluded. */
  occurredAt: number;
  now: number;
}

export function unlockAchievements(db: Db, options: UnlockOptions): AchievementPayload[] {
  const { user, habit, localDate, progress, quota, occurredAt, now } = options;

  const streaks = summariseStreaks(db, habit, localDate);
  const totalEvents =
    db
      .select({ total: count() })
      .from(events)
      .where(and(eq(events.habitId, habit.id), eq(events.status, 'applied')))
      .get()?.total ?? 0;

  const candidates = evaluateAchievements({
    habit: coreHabitOn(db, habit, localDate),
    localDate,
    progress,
    streakDays: streaks.current,
    bestStreakDays: streaks.best,
    totalEvents,
    daysSincePreviousLog: daysSincePreviousLog(db, habit, user, occurredAt),
    quota,
  });

  const unlocked: AchievementPayload[] = [];

  for (const candidate of candidates) {
    // The unique index does the deciding: an insert that conflicts means it was
    // already earned, so nothing is reported and nothing is duplicated.
    const inserted = db
      .insert(achievements)
      .values({
        id: newId(),
        userId: user.id,
        habitId: habit.id,
        code: candidate.code,
        scope: candidate.scope,
        title: candidate.title,
        detail: candidate.detail,
        localDate,
        unlockedAt: now,
      })
      .onConflictDoNothing()
      .returning({ id: achievements.id })
      .all();

    if (inserted.length > 0) {
      unlocked.push({ code: candidate.code, title: candidate.title, detail: candidate.detail });
    }
  }

  return unlocked;
}

/** Days between this log and the one before it. `null` when it is the first. */
function daysSincePreviousLog(
  db: Db,
  habit: HabitRow,
  user: UserRow,
  occurredAt: number,
): number | null {
  const previous = db
    .select({ occurredAt: events.occurredAt })
    .from(events)
    .where(
      and(
        eq(events.habitId, habit.id),
        eq(events.status, 'applied'),
        lt(events.occurredAt, occurredAt),
      ),
    )
    .orderBy(desc(events.occurredAt))
    .limit(1)
    .get();

  if (!previous) return null;

  return daysBetween(
    resolveLocalDate(previous.occurredAt, user.timezone, user.dayStart),
    resolveLocalDate(occurredAt, user.timezone, user.dayStart),
  );
}
