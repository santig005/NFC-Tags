/**
 * The scheduler tick.
 *
 * Two jobs, both idempotent so a tick can run as often as you like and a missed
 * tick costs nothing:
 *
 *  1. Close windows whose moment has passed, so they stop being candidates for
 *     reminders and start counting against the streak.
 *  2. Ask the engine whether any habit deserves an interruption right now, and
 *     record what went out.
 *
 * Every decision lives in `@nfc-tags/core`; this only supplies state and
 * persists the answer.
 */

import { and, count, desc, eq, isNull, lt, ne } from 'drizzle-orm';
import { evaluateReminders, resolveLocalDate } from '@nfc-tags/core';
import type { DueReminder } from '@nfc-tags/core';
import type { Db } from '../db/client.js';
import { devices, habits, reminders, users, windows } from '../db/schema.js';
import type { HabitRow, UserRow } from '../db/schema.js';
import { toCoreHabit, toCoreWindow } from '../domain/mappers.js';
import { describeHabit } from '../domain/state.js';
import { newId } from '../ids.js';
import { coreHabitOn } from './habitVersions.js';
import { ensureWindows } from './windows.js';
import { buildReminderPayload } from '../notifications/payload.js';
import { consoleTransport } from '../notifications/delivery.js';
import type { ReminderTransport } from '../notifications/delivery.js';

export interface TickResult {
  closed: number;
  sent: number;
}

export interface TickOptions {
  now: number;
  transport?: ReminderTransport;
}

export async function runSchedulerTick(db: Db, options: TickOptions): Promise<TickResult> {
  const { now, transport = consoleTransport } = options;
  const result: TickResult = { closed: 0, sent: 0 };

  result.closed = closeExpiredWindows(db, now);

  for (const user of db.select().from(users).all()) {
    const localDate = resolveLocalDate(now, user.timezone, user.dayStart);
    const activeHabits = db
      .select()
      .from(habits)
      .where(and(eq(habits.userId, user.id), eq(habits.active, true), isNull(habits.archivedAt)))
      .all();

    for (const habit of activeHabits) {
      const due = evaluateHabit(db, user, habit, localDate, now);
      if (!due) continue;
      if (await deliver(db, user, habit, localDate, due, now, transport)) result.sent += 1;
    }
  }

  return result;
}

/**
 * How long a window stays open past its deadline before being declared missed.
 *
 * This is not slack for the user — `behind_by` counts an overdue window
 * immediately either way. It exists because reminders only fire for `pending`
 * windows: closing one the instant it expires would kill its own "shortly
 * after" nudge before it ever went out. The grace comfortably outlasts the
 * engine's latest offset plus its lateness tolerance.
 */
const CLOSE_GRACE_MS = 3 * 60 * 60 * 1000;

/**
 * A window whose moment has fully passed is missed. Doing this on every tick
 * rather than only at midnight keeps the streak honest at every hour of the
 * day, and it is idempotent, so a missed tick costs nothing.
 */
export function closeExpiredWindows(db: Db, now: number): number {
  const cutoff = now - CLOSE_GRACE_MS;

  const expired = db
    .select({ window: windows, habitType: habits.type })
    .from(windows)
    .innerJoin(habits, eq(habits.id, windows.habitId))
    .where(and(eq(windows.status, 'pending'), lt(windows.dueAt, cutoff)))
    .all();

  if (expired.length === 0) return 0;

  db.transaction((tx) => {
    for (const row of expired) {
      // A ceiling inverts the meaning of an unfilled window: reaching the end
      // of the day under the limit is the success, not the failure. Closing it
      // as `missed` would have quietly destroyed the streak of every habit
      // someone is trying to *reduce*.
      const stayedUnderLimit =
        row.habitType === 'limit' &&
        (row.window.expectedValue === null || row.window.filledValue <= row.window.expectedValue);

      tx.update(windows)
        .set(
          stayedUnderLimit
            ? { status: 'satisfied', satisfiedAt: row.window.dueAt }
            : { status: 'missed' },
        )
        .where(eq(windows.id, row.window.id))
        .run();
    }
  });

  return expired.length;
}

function evaluateHabit(
  db: Db,
  user: UserRow,
  habit: HabitRow,
  localDate: string,
  now: number,
): DueReminder | null {
  const windowRows = ensureWindows(db, user, habit, localDate);
  if (windowRows.length === 0) return null;

  return evaluateReminders({
    // Reminders are about now, so this is today's plan — but `schedule` is
    // versioned, and `preferred_time` is read from it, so it still has to be
    // resolved rather than taken off the row.
    habit: coreHabitOn(db, habit, localDate),
    windows: windowRows.map(toCoreWindow),
    now,
    timezone: user.timezone,
    today: localDate,
    quietHours:
      user.quietFrom && user.quietTo ? { from: user.quietFrom, to: user.quietTo } : null,
    sentToday: countSentToday(db, habit.id, localDate),
    ignoredStreak: countIgnoredStreak(db, habit.id),
    lastNudgeAt: lastReminderAt(db, habit.id),
  });
}

function countSentToday(db: Db, habitId: string, localDate: string): number {
  const row = db
    .select({ total: count() })
    .from(reminders)
    .where(and(eq(reminders.habitId, habitId), eq(reminders.localDate, localDate)))
    .get();
  return row?.total ?? 0;
}

/** How many of the most recent reminders in a row produced no event. */
function countIgnoredStreak(db: Db, habitId: string): number {
  const recent = db
    .select({ acknowledgedAt: reminders.acknowledgedAt })
    .from(reminders)
    .where(eq(reminders.habitId, habitId))
    .orderBy(desc(reminders.sentAt))
    .limit(20)
    .all();

  let streak = 0;
  for (const row of recent) {
    if (row.acknowledgedAt !== null) break;
    streak += 1;
  }
  return streak;
}

function lastReminderAt(db: Db, habitId: string): number | null {
  const row = db
    .select({ sentAt: reminders.sentAt })
    .from(reminders)
    .where(eq(reminders.habitId, habitId))
    .orderBy(desc(reminders.sentAt))
    .limit(1)
    .get();
  return row?.sentAt ?? null;
}

async function deliver(
  db: Db,
  user: UserRow,
  habit: HabitRow,
  localDate: string,
  due: DueReminder,
  now: number,
  transport: ReminderTransport,
): Promise<boolean> {
  const state = describeHabit(db, user, habit, localDate, now);
  const payload = buildReminderPayload(due, habit, state.message);

  const userDevices = db.select().from(devices).where(eq(devices.userId, user.id)).all();
  const alreadySent = windowRemindersSent(db, due.window_id) ?? 0;
  const outcome = await transport.send(payload, userDevices);

  db.transaction((tx) => {
    tx.insert(reminders)
      .values({
        id: newId(),
        userId: user.id,
        habitId: habit.id,
        windowId: due.window_id,
        sentAt: now,
        localDate,
        reason: due.reason,
        urgency: due.urgency,
        acknowledgedAt: null,
        delivered: outcome.delivered,
      })
      .run();

    // Advancing the cursor is what stops the same offset firing on every tick.
    // It happens even when delivery failed: retrying a stale nudge forever is
    // worse than missing one.
    tx.update(windows)
      .set({ remindersSent: alreadySent + 1 })
      .where(and(eq(windows.id, due.window_id), ne(windows.status, 'satisfied')))
      .run();
  });

  return true;
}

function windowRemindersSent(db: Db, windowId: string): number | undefined {
  return db
    .select({ remindersSent: windows.remindersSent })
    .from(windows)
    .where(eq(windows.id, windowId))
    .get()?.remindersSent;
}
