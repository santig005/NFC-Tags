/**
 * The day's reminders, written down for something that will still be awake.
 *
 * The other direction of the same arrangement as `labels.json`: JS writes,
 * Kotlin reads, atomic rename, no schema shared between the two languages beyond
 * one flat object. It is the shape this app already uses for the tap's label
 * cache, and it is used again here for the same reason — a native module bridge
 * would have to be initialised in `Application.onCreate`, which is the path the
 * tap is measured against.
 *
 * What this file is *for* is the part worth stating. An alarm lives in the
 * system's `AlarmManagerService`, not in this process, so it survives the app
 * being reaped — that is the whole reason a phone can promise a reminder at all
 * with the laptop asleep. But the app has to say what to register while it is
 * still alive, and it will not be alive at any of the moments it is describing.
 * So this is a plan, complete, written once, for something else to execute.
 */

import { planReminders } from '@nfc-tags/core';
import type { PlannedReminder } from '@nfc-tags/core';
import type { TodayResponse } from '@nfc-tags/schemas';
import { computeToday, schedulableWindows, toCoreHabit } from './engine';
import { readHabits, readProfile } from './snapshot';
import { planAt, readVersions } from './versions';
import type { SqlDatabase } from './sql';

export const REMINDERS_FILE = 'reminders.json';

/** One alarm, in the shape Kotlin reads it. Flat on purpose. */
export interface ReminderEntry {
  /** Epoch milliseconds. What `AlarmManager` is given. */
  at: number;
  /** Names the notification. A reminder saying "Recorded" would be useless. */
  habit_key: string;
  title: string;
  body: string;
}

export interface ReminderFile {
  /** When the plan was made, so a stale one is visible rather than guessed at. */
  planned_at: number;
  /** The local date it covers. Kotlin does not schedule for any other. */
  local_date: string;
  entries: ReminderEntry[];
}

/** Where the plan is written. Mirrors `LabelSink`. */
export interface ReminderSink {
  write(file: ReminderFile): Promise<void>;
}

/**
 * Everything today still deserves, oldest first.
 *
 * Returns an empty plan rather than throwing when there is nothing to compute
 * from — a phone that has never synced has no habits, which is not an error and
 * not "no reminders today". Kotlin treats both the same way, because the only
 * safe reading of "I do not know" is to register nothing.
 */
export async function planToday(db: SqlDatabase, now: number): Promise<ReminderFile> {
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

    const windows = windowsOf(today, stored.key).filter((window) => open.has(window.id));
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
        at: entry.at,
        habit_key: stored.key,
        title: stored.definition.name,
        body: describe(entry, stored.definition.unit ?? null),
      });
    }
  }

  entries.sort((a, b) => a.at - b.at);
  return { planned_at: now, local_date: today.local_date, entries };
}

/** Plans and writes in one step, which is how every caller wants it. */
export async function refreshReminders(
  db: SqlDatabase,
  sink: ReminderSink,
  now: number,
): Promise<number> {
  const file = await planToday(db, now);
  await sink.write(file);
  return file.entries.length;
}

/**
 * What the notification says.
 *
 * Names the amount when there is one, because a nudge that can be acted on
 * without opening anything is the difference between a reminder and an
 * interruption. Never says how far behind you are — a reminder is an invitation,
 * and arithmetic about failure is not.
 */
function describe(entry: PlannedReminder, unit: string | null): string {
  if (entry.suggested_value === null) {
    return entry.reason === 'overdue' ? 'Still open today.' : 'Coming up.';
  }

  const amount = unit ? `${entry.suggested_value} ${unit}` : String(entry.suggested_value);
  return entry.reason === 'overdue' ? `${amount} still to go today.` : `${amount} to go.`;
}

function windowsOf(today: TodayResponse, habitKey: string) {
  const entry = today.habits.find((row) => row.habit.key === habitKey);
  if (!entry) return [];

  // Back into the engine's shape. `TodayResponse` carries instants as ISO
  // strings for the wire; the planner works in epoch milliseconds like the rest
  // of the engine does.
  return entry.windows.map((window) => ({
    id: window.id,
    habit_id: habitKey,
    index: window.index,
    local_date: today.local_date,
    opens_at: Date.parse(window.opens_at),
    due_at: Date.parse(window.due_at),
    expected_value: window.expected_value,
    filled_value: window.filled_value,
    status: window.status,
  }));
}
