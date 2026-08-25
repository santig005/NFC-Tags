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

import type {
  Habit,
  HabitWindow,
  LocalDate,
  PlannedReminder,
  ReminderCandidate,
} from '@nfc-tags/core';
import {
  addDays,
  planReminders,
  reminderCandidates,
  resolveLocalDate,
  toInstant,
  windowDateFor,
} from '@nfc-tags/core';
import type { TodayResponse } from '@nfc-tags/schemas';
import { computeToday, schedulableWindows, toCoreHabit } from './engine';
import type { Profile } from './snapshot';
import { readEvents, readHabits, readProfile } from './snapshot';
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
  const quietHours =
    profile.quietFrom && profile.quietTo ? { from: profile.quietFrom, to: profile.quietTo } : null;

  const entries: ReminderEntry[] = [];
  const habits = await readHabits(db);

  for (const stored of habits) {
    if (stored.archivedAt !== null) continue;

    const versions = await readVersions(db, stored.key);
    const habit = toCoreHabit(stored, planAt(versions, today.local_date));
    if (habit === null) continue;

    const windows = windowsOf(today, habit).filter((window) => open.has(window.id));
    const [first] = windows;
    if (first === undefined) continue;

    const planned = planReminders({
      habit,
      windows,
      now,
      timezone: profile.timezone,
      localDate: today.local_date,
      today: today.local_date,
      quietHours,
      lastNudgeAt:
        habit.schedule.kind === 'quota'
          ? await lastQuotaNudge({
              db,
              profile,
              habit,
              window: first,
              today: today.local_date,
              quietHours,
            })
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

interface LastQuotaNudgeOptions {
  db: SqlDatabase;
  profile: Profile;
  habit: Habit;
  /** The habit's window for the period being planned. */
  window: HabitWindow;
  today: LocalDate;
  quietHours: { from: string; to: string } | null;
}

/**
 * When this habit was last nudged about its period — derived, never stored.
 *
 * A quota's cadence is spaced by how much slack is left: loosely while there is
 * room, daily once every remaining day is needed. That needs to know when the
 * last nudge went out, and the phone has no record of one: an alarm is handed to
 * the system and fires with nothing of ours awake to write it down.
 *
 * So it replays the rules instead. Every day of the period so far is run through
 * the same `reminderCandidates` that planned it, against the fill the log says
 * the habit had by the end of that day, carrying the answer forward. What comes
 * out is the anchor of the most recent day the rules would have nudged on.
 *
 * Derived rather than recorded for the reason everything else here is
 * (moving-the-engine §3.2), and for one more: a stored nudge log would be a table
 * that has to be in the backup or lose its contents on every restore. The log is
 * already in the backup, so this cannot drift from it and cannot be left out of
 * it.
 *
 * What it assumes is that a nudge the rules called for on a past day was
 * actually delivered, and there is one way for that to be wrong: nothing of ours
 * ran that day at all, so no alarm was ever registered. Then the day counts as
 * nudged and its nudge is *lost* rather than deferred — the cadence carries on
 * from a nudge that never happened. It costs at most one nudge per day the phone
 * never woke on, and the alternative is a stored log that spaces nothing after a
 * restore. Erring toward silence is the side this product errs on.
 */
async function lastQuotaNudge(options: LastQuotaNudgeOptions): Promise<number | null> {
  const { db, profile, habit, window, today, quietHours } = options;

  const periodStart = window.local_date;
  if (periodStart >= today) return null;

  const from = toInstant(periodStart, profile.dayStart, profile.timezone);
  const until = toInstant(today, profile.dayStart, profile.timezone);
  const events = await readEvents(db, habit.key, from, until);

  let last: number | null = null;

  for (let date = periodStart; date < today; date = addDays(date, 1)) {
    const endOfDay = toInstant(addDays(date, 1), profile.dayStart, profile.timezone);

    // The log as it stood then, which means honouring *when* an entry was undone
    // rather than whether it has been by now. Reading the current flag would let
    // undoing a Monday session on Wednesday invent a Monday nudge that never went
    // out, and suppress Wednesday's on the strength of it.
    const filled = events
      .filter(
        (event) =>
          event.occurredAt < endOfDay && (event.voidedAt === null || event.voidedAt >= endOfDay),
      )
      .reduce((total, event) => total + event.value, 0);

    // The window as it stood that evening. Its expectation is the period's
    // target, which does not move within a period, so only the fill and what the
    // fill settles have to be wound back.
    const asOf: HabitWindow = {
      ...window,
      filled_value: filled,
      status:
        window.expected_value !== null && filled >= window.expected_value ? 'satisfied' : 'pending',
    };

    const candidates: ReminderCandidate[] = reminderCandidates({
      habit,
      windows: [asOf],
      timezone: profile.timezone,
      date,
      quietHours,
      lastNudgeAt: last,
    });

    const nudge = candidates.find((candidate) => candidate.reason === 'quota_pace');
    if (nudge) last = nudge.at;
  }

  return last;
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
 *
 * The amount is the *window's* share and never the day's shortfall, and the
 * wording has to carry that or it states something false. A distributed goal
 * splits into slices — 2 L in steps of 800 is 800, 800, 400 — so a nudge that
 * said "800 ml still to go today" on a day with nothing logged was naming one
 * slice while claiming the whole day, and was off by 1.2 L at the very moment
 * it was most confident. The number is what one tap would log (the same
 * `logStepOf` the card's button offers); an invitation to drink that much now
 * is the only claim it can support, so that is the only claim it makes.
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
  return entry.reason === 'overdue' ? `Still time for ${amount}.` : `Time for ${amount}.`;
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
  //
  // No `reminders_sent`: the cursor is a delivery count and nothing here counts
  // deliveries — it is the tick's half of the rule set, and it is always zero on
  // this side. What stands in for it is the plan never registering an instant that
  // has passed. Where that is *not* enough is `max_per_day`, which counts from the
  // front of each plan, so a replan later in the day starts its allowance again;
  // `status.md` §3 carries it.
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
