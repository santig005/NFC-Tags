/**
 * The day's reminders, handed to something that will still be awake.
 *
 * What this file is *for* is the part worth stating. An alarm lives in the
 * system's `AlarmManagerService`, not in this process, so it survives the app
 * being reaped — that is the whole reason a phone can promise a reminder at all
 * with the laptop asleep. But the app has to say what to register while it is
 * still alive, and it will not be alive at any of the moments it is describing.
 * So this is a plan, complete, made once, for something else to execute.
 *
 * The plan is computed here and registered through a port, so everything in
 * this module runs in Node under vitest with no device and no platform. The one
 * implementation of that port lives in [notifications.ts](notifications.ts) and
 * is the only file that knows the platform exists — the same arrangement as
 * `LabelSink` and `SpoolSource`.
 */

import type { Habit, PlannedReminder } from '@nfc-tags/core';
import { planReminders, resolveLocalDate, windowDateFor } from '@nfc-tags/core';
import type { TodayResponse } from '@nfc-tags/schemas';
import { computeToday, schedulableWindows, toCoreHabit } from './engine';
import { readHabits, readProfile } from './snapshot';
import type { SqlDatabase } from './sql';
import { planAt, readVersions } from './versions';

/** One alarm. Flat on purpose: the port hands it straight to the platform. */
export interface ReminderEntry {
  /**
   * What makes two plans comparable.
   *
   * A refresh runs on every sync and every log, so the common case is a plan
   * that is mostly the same as the one already registered. Re-registering all
   * of it would churn the system's alarm table many times a day for no change;
   * identity is what lets a refresh cancel and schedule only the difference.
   *
   * Built from the window and the instant, so *moving* a reminder — a goal
   * edit, a window filled early — reads as one alarm retired and another made,
   * which is exactly what it is.
   */
  id: string;
  /** Epoch milliseconds. What the alarm is set for. */
  at: number;
  /** Names the notification. A reminder saying "Recorded" would be useless. */
  habit_key: string;
  title: string;
  body: string;
}

export interface ReminderPlan {
  /** When the plan was made, so a stale one is visible rather than guessed at. */
  planned_at: number;
  /** The local date it covers. Nothing is ever planned for another. */
  local_date: string;
  entries: ReminderEntry[];
}

/** One alarm the platform is currently holding on this app's behalf. */
export interface ScheduledReminder {
  /** The plan's identity, carried through the platform and back. */
  id: string;
  /** What the platform calls it, which is what cancelling needs. */
  handle: string;
}

/**
 * Where a plan is registered. Implemented once, in `notifications.ts`.
 *
 * `scheduled()` must return only this app's *reminders* — anything else the
 * app has scheduled is not ours to cancel, and reconciliation cancels
 * everything it does not recognise.
 */
export interface ReminderScheduler {
  scheduled(): Promise<ScheduledReminder[]>;
  schedule(entry: ReminderEntry): Promise<void>;
  cancel(handle: string): Promise<void>;
}

/**
 * Everything today still deserves, oldest first.
 *
 * Returns an empty plan rather than throwing when there is nothing to compute
 * from — a phone that has never synced has no habits, which is not an error and
 * not "no reminders today". Kotlin treats both the same way, because the only
 * safe reading of "I do not know" is to register nothing.
 */
export async function planToday(db: SqlDatabase, now: number): Promise<ReminderPlan> {
  const profile = await readProfile(db);
  const today = await computeToday(db, now);

  if (profile === null || today === null) {
    return { planned_at: now, local_date: '', entries: [] };
  }

  // Through `schedulableWindows`, which is the one door scheduling is allowed
  // through. It answers with nothing for any day but the one happening now, so
  // a rebuild of a past day can never reach this with windows to schedule.
  const open = new Set(schedulableWindows(today, today.local_date).map((window) => window.id));

  const entries: ReminderEntry[] = [];
  const habits = await readHabits(db);

  for (const stored of habits) {
    if (stored.archivedAt !== null) continue;

    const versions = await readVersions(db, stored.key);
    const habit = toCoreHabit(stored, planAt(versions, today.local_date));
    if (habit === null) continue;

    const windows = windowsOf(today, habit).filter((window) => open.has(window.id));
    if (windows.length === 0) continue;

    const planned = planReminders({
      habit,
      windows,
      now,
      timezone: profile.timezone,
      localDate: today.local_date,
      today: today.local_date,
      quietHours:
        profile.quietFrom && profile.quietTo
          ? { from: profile.quietFrom, to: profile.quietTo }
          : null,
    });

    for (const entry of planned) {
      entries.push({
        id: `${entry.window_id}|${entry.at}`,
        at: entry.at,
        habit_key: stored.key,
        title: stored.definition.name,
        body: describe(entry, habit, stored.definition.unit ?? null),
      });
    }
  }

  entries.sort((a, b) => a.at - b.at);
  return { planned_at: now, local_date: today.local_date, entries };
}

export interface ReminderRefresh {
  /** Alarms newly registered. */
  scheduled: number;
  /** Alarms retired — either moved, or no longer deserved. */
  cancelled: number;
  /** Alarms already correct, and therefore left alone. */
  unchanged: number;
}

/**
 * Makes what is registered match what today deserves.
 *
 * Cancels first. Registering the new set before retiring the old one would put
 * a moment on the clock where both are live, and a phone reaped inside that
 * moment keeps both — which is the one failure a reminder must not have, since
 * being nudged twice is what makes people turn notifications off.
 *
 * Every failure is swallowed per entry rather than aborting. A refresh runs on
 * every sync; a plan that is half-registered is recovered by the next one,
 * whereas a thrown error takes the sync down with it.
 */
export async function reconcile(
  plan: ReminderPlan,
  scheduler: ReminderScheduler,
): Promise<ReminderRefresh> {
  const registered = await scheduler.scheduled();
  const wanted = new Map(plan.entries.map((entry) => [entry.id, entry]));
  const held = new Set(registered.map((row) => row.id));

  let cancelled = 0;
  for (const row of registered) {
    if (wanted.has(row.id)) continue;
    try {
      await scheduler.cancel(row.handle);
      cancelled += 1;
    } catch {
      // Left registered. It fires once more than it should, which is a worse
      // outcome than not firing but a recoverable one — the next refresh tries
      // again, and a cancel that failed because it already fired is a no-op.
    }
  }

  let scheduled = 0;
  let unchanged = 0;
  for (const entry of plan.entries) {
    if (held.has(entry.id)) {
      unchanged += 1;
      continue;
    }
    try {
      await scheduler.schedule(entry);
      scheduled += 1;
    } catch {
      // Nothing to do here but leave it unscheduled and try again next time.
    }
  }

  return { scheduled, cancelled, unchanged };
}

/**
 * Whether a write at `at` could move any of today's alarms.
 *
 * The day boundary is the whole of it, and it is why this takes a profile
 * rather than comparing calendar dates: someone whose day starts at 04:00 logs
 * something at 01:00 and it belongs to *yesterday*, whose nudges are all long
 * past. Comparing `2026-08-16` to `2026-08-17` would replan for a change that
 * cannot matter, and — worse, on the other side of the boundary — skip one that
 * can.
 */
export function couldChangeToday(
  profile: { timezone: string; dayStart: string },
  at: number,
  now: number,
): boolean {
  const on = (instant: number) => resolveLocalDate(instant, profile.timezone, profile.dayStart);
  return on(at) === on(now);
}

/** Plans and registers in one step, which is how every caller wants it. */
export async function refreshReminders(
  db: SqlDatabase,
  scheduler: ReminderScheduler,
  now: number,
): Promise<ReminderRefresh> {
  return reconcile(await planToday(db, now), scheduler);
}

/**
 * What the notification says.
 *
 * Names the amount when there is one, because a nudge that can be acted on
 * without opening anything is the difference between a reminder and an
 * interruption. Never says how far behind you are — a reminder is an invitation,
 * and arithmetic about failure is not.
 */
function describe(entry: PlannedReminder, habit: Habit, unit: string | null): string {
  // A quota's nudge is about the period, not about today, and its suggested
  // value is what one tap would log rather than what is still owed — so naming
  // an amount here would name the wrong number.
  if (entry.reason === 'quota_pace') {
    const period =
      habit.schedule.kind === 'quota' && habit.schedule.period === 'month' ? 'month' : 'week';
    return `Still time this ${period}.`;
  }

  if (entry.suggested_value === null) {
    return entry.reason === 'overdue' ? 'Still open today.' : 'Coming up.';
  }

  const amount = unit ? `${entry.suggested_value} ${unit}` : String(entry.suggested_value);
  return entry.reason === 'overdue' ? `${amount} still to go today.` : `${amount} to go.`;
}

function windowsOf(today: TodayResponse, habit: Habit) {
  const entry = today.habits.find((row) => row.habit.key === habit.key);
  if (!entry) return [];

  // Not `today.local_date`: a quota's window is filed under the start of its
  // period, and its pace is measured from that date. Stamping today's date on it
  // would put a Wednesday's nudge in a period that began on Wednesday — a week
  // ending four days early, and a habit that reads as urgent on the wrong day.
  const localDate = windowDateFor(habit, today.local_date);

  // Back into the engine's shape. `TodayResponse` carries instants as ISO
  // strings for the wire; the planner works in epoch milliseconds like the rest
  // of the engine does.
  return entry.windows.map((window) => ({
    id: window.id,
    habit_id: habit.key,
    index: window.index,
    local_date: localDate,
    opens_at: Date.parse(window.opens_at),
    due_at: Date.parse(window.due_at),
    expected_value: window.expected_value,
    filled_value: window.filled_value,
    status: window.status,
  }));
}
