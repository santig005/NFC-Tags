/**
 * Editing a habit without rewriting its past.
 *
 * Goals are meant to move — five minutes of reading becomes ten, three gym
 * sessions become four. The whole difficulty is that a goal is not just a
 * number: it has already produced windows, some of them filled, some of them
 * referenced by reminders that have gone out, and a streak that was genuinely
 * earned under the old target.
 *
 * The rule is that **only the current day or period is rebuilt**. Yesterday
 * happened under yesterday's goal and stays that way, so a streak can never be
 * retroactively destroyed — or invented — by an edit.
 */

import type { LocalDate } from '@nfc-tags/core';
import { applyEvent, generateWindows, resolveLocalDate } from '@nfc-tags/core';
import type { HabitDefinition, UpdateHabitRequest } from '@nfc-tags/schemas';
import { toHabitPlan } from '@nfc-tags/schemas';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import type { HabitRow, UserRow } from '../db/schema.js';
import { habits, windows } from '../db/schema.js';
import { toCoreWindow, toDefinition } from '../domain/mappers.js';
import { newId } from '../ids.js';
import { coreHabitOn, mintInitialVersion, upsertVersion } from './habitVersions.js';
import { localDayRange, loggedTotal, rangeOf } from './logged.js';
import { findWindows } from './windows.js';

export type UpdateHabitOutcome =
  | { status: 'updated'; habit: HabitRow }
  | { status: 'not_found' }
  | { status: 'rejected'; reason: string };

export type CreateHabitOutcome =
  | { status: 'created'; habit: HabitRow }
  | { status: 'conflict'; reason: string };

export type ArchiveHabitOutcome =
  | { status: 'archived' | 'restored'; habit: HabitRow }
  | { status: 'not_found' };

/**
 * Adds a habit to an account that already exists.
 *
 * Without this the only way to gain a habit is the profile seed, and the seed
 * always mints a *new* user — so adding one to a live account would orphan every
 * event already recorded under the old id. That makes this less of a convenience
 * than a repair: goals are meant to grow, and the seed cannot grow them.
 *
 * The definition is the same `habitDefinitionSchema` the profile uses, so the
 * cross-field rules — a type and schedule that disagree, a divisible goal with
 * nothing to divide by — are enforced once and identically in both paths.
 */
export function createHabit(
  db: Db,
  user: UserRow,
  definition: HabitDefinition,
  now: number,
): CreateHabitOutcome {
  // The unique index covers archived rows too, so a clash has two very different
  // causes and only one of them is a mistake.
  const clash = db
    .select()
    .from(habits)
    .where(and(eq(habits.userId, user.id), eq(habits.key, definition.key)))
    .get();

  if (clash) {
    return clash.archivedAt === null
      ? { status: 'conflict', reason: `A habit with the key "${definition.key}" already exists` }
      : {
          status: 'conflict',
          reason: `"${definition.key}" belongs to an archived habit — restore it instead of recreating it, so its history is not split in two`,
        };
  }

  const id = newId();

  db.insert(habits)
    .values({
      id,
      userId: user.id,
      key: definition.key,
      name: definition.name,
      icon: definition.icon ?? null,
      color: definition.color ?? null,
      type: definition.type,
      unit: definition.unit ?? null,
      targetValue: definition.target_value ?? null,
      stepValue: definition.step_value ?? null,
      schedule: definition.schedule,
      reminders: definition.reminders ?? null,
      dedupeSeconds: definition.dedupe_seconds,
      backfillHours: definition.backfill_hours,
      daysOfWeek: definition.days_of_week ?? null,
      active: definition.active,
      healthRecord: definition.health_record ?? null,
      archivedAt: null,
      createdAt: now,
    })
    .run();

  const created = db.select().from(habits).where(eq(habits.id, id)).get();
  if (!created) return { status: 'conflict', reason: 'insert did not persist' };

  // The plan, before anything can ask for it. A habit that exists without one is
  // a habit whose windows cannot be generated, and windows are materialised on
  // first touch — which can be the very next request.
  mintInitialVersion(db, created, now);

  // Windows are materialised on first touch, so nothing needs generating here:
  // the habit is usable the moment the day is next read.
  return { status: 'created', habit: created };
}

/**
 * Retires a habit without destroying what it recorded.
 *
 * Never a hard delete. Its events and windows are the history of days genuinely
 * lived, and a foreign key would either block the delete or cascade it into
 * erasing a streak somebody earned.
 *
 * Distinct from `active: false`, which is a pause — still configured, still
 * listed, simply generating nothing today. Archiving removes it from the account
 * altogether.
 */
export function archiveHabit(db: Db, user: UserRow, key: string, now: number): ArchiveHabitOutcome {
  const habit = db
    .select()
    .from(habits)
    .where(and(eq(habits.userId, user.id), eq(habits.key, key)))
    .get();

  if (!habit) return { status: 'not_found' };

  // Idempotent: archiving an archived habit is the state the caller asked for.
  if (habit.archivedAt !== null) return { status: 'archived', habit };

  db.update(habits).set({ archivedAt: now, active: false }).where(eq(habits.id, habit.id)).run();

  const updated = db.select().from(habits).where(eq(habits.id, habit.id)).get();
  return updated ? { status: 'archived', habit: updated } : { status: 'not_found' };
}

/**
 * Brings an archived habit back, which is what stops archiving being a one-way
 * door — and what makes refusing to recreate a taken key a reasonable answer
 * rather than a dead end.
 */
export function restoreHabit(db: Db, user: UserRow, key: string): ArchiveHabitOutcome {
  const habit = db
    .select()
    .from(habits)
    .where(and(eq(habits.userId, user.id), eq(habits.key, key)))
    .get();

  if (!habit) return { status: 'not_found' };

  db.update(habits).set({ archivedAt: null, active: true }).where(eq(habits.id, habit.id)).run();

  const updated = db.select().from(habits).where(eq(habits.id, habit.id)).get();
  return updated ? { status: 'restored', habit: updated } : { status: 'not_found' };
}

export function updateHabit(
  db: Db,
  user: UserRow,
  key: string,
  patch: UpdateHabitRequest,
  now: number,
): UpdateHabitOutcome {
  const habit = db
    .select()
    .from(habits)
    .where(and(eq(habits.userId, user.id), eq(habits.key, key)))
    .get();

  if (!habit) return { status: 'not_found' };

  // A schedule of a different kind would move the habit's windows to a
  // different date key entirely, orphaning everything already recorded.
  if (patch.schedule && patch.schedule.kind !== habit.schedule.kind) {
    return {
      status: 'rejected',
      reason: `Cannot change a ${habit.schedule.kind} habit into a ${patch.schedule.kind} one — create a new habit instead`,
    };
  }

  const updated: Partial<typeof habits.$inferInsert> = {};
  if (patch.name !== undefined) updated.name = patch.name;
  if (patch.icon !== undefined) updated.icon = patch.icon;
  if (patch.color !== undefined) updated.color = patch.color;
  if (patch.unit !== undefined) updated.unit = patch.unit;
  if (patch.target_value !== undefined) updated.targetValue = patch.target_value;
  if (patch.step_value !== undefined) updated.stepValue = patch.step_value;
  if (patch.schedule !== undefined) updated.schedule = patch.schedule;
  if (patch.reminders !== undefined) updated.reminders = patch.reminders;
  if (patch.dedupe_seconds !== undefined) updated.dedupeSeconds = patch.dedupe_seconds;
  if (patch.backfill_hours !== undefined) updated.backfillHours = patch.backfill_hours;
  if (patch.days_of_week !== undefined) updated.daysOfWeek = patch.days_of_week;
  if (patch.active !== undefined) updated.active = patch.active;
  if (patch.health_record !== undefined) updated.healthRecord = patch.health_record;

  db.update(habits).set(updated).where(eq(habits.id, habit.id)).run();

  const next = db.select().from(habits).where(eq(habits.id, habit.id)).get();
  if (!next) return { status: 'not_found' };

  const localDate = resolveLocalDate(now, user.timezone, user.dayStart);

  // A change to what the habit *asks for* is a new version, not just a new row.
  //
  // The row keeps the current definition — it is what a new version is minted
  // from, and what the un-versioned half (name, icon, reminders, dedupe) is read
  // off. But everything that generates windows is now read from the version, so
  // writing only the row would leave the edit with no effect at all: the day
  // would rebuild under the plan that was already there.
  //
  // `effective_from` is today, per decision 3. The common edit is "from now on";
  // retroactive is available and has to be chosen, because it is an assertion
  // about the past and should read as one. Decision 2 makes this an upsert:
  // editing a target twice in one day leaves one version, not two, and the
  // second would own zero days.
  if (touchesPlan(patch)) {
    upsertVersion(db, {
      habitId: next.id,
      effectiveFrom: localDate,
      plan: toHabitPlan(toDefinition(next)),
      origin: 'asserted',
      createdAt: now,
    });
  }

  rebuildWindows(db, user, next, localDate, now);

  return { status: 'updated', habit: next };
}

/** Whether a patch touches anything the window generator reads. */
function touchesPlan(patch: UpdateHabitRequest): boolean {
  return (
    patch.schedule !== undefined ||
    patch.unit !== undefined ||
    patch.target_value !== undefined ||
    patch.step_value !== undefined ||
    patch.days_of_week !== undefined
  );
}

/**
 * Regenerates the current day's or period's windows against the new goal,
 * preserving how much has already been logged.
 *
 * Surplus windows are marked `skipped` rather than deleted: reminders already
 * sent reference those rows, and a skipped window never counts against a
 * streak, so shrinking a goal cannot punish someone for the windows that no
 * longer exist.
 */
export function rebuildWindows(
  db: Db,
  user: UserRow,
  habit: HabitRow,
  localDate: LocalDate,
  now: number,
): void {
  const existing = findWindows(db, habit, localDate);
  // From the entries, not from the windows. Summing windows would silently drop
  // anything logged past the old goal, so raising a goal after a big day would
  // reopen windows for servings that had already happened.
  const alreadyLogged = loggedTotal(
    db,
    user,
    habit,
    localDate,
    rangeOf(existing, localDayRange(user, localDate)),
  );

  const plans = generateWindows({
    habit: coreHabitOn(db, habit, localDate),
    localDate,
    timezone: user.timezone,
    dayStart: user.dayStart,
  });

  db.transaction((tx) => {
    for (const plan of plans) {
      const match = existing.find((window) => window.idx === plan.index);

      if (match) {
        tx.update(windows)
          .set({
            opensAt: plan.opens_at,
            dueAt: plan.due_at,
            expectedValue: plan.expected_value,
            filledValue: 0,
            status: 'pending',
            satisfiedAt: null,
          })
          .where(eq(windows.id, match.id))
          .run();
      } else {
        tx.insert(windows)
          .values({
            id: newId(),
            userId: user.id,
            habitId: habit.id,
            localDate: plan.local_date,
            idx: plan.index,
            opensAt: plan.opens_at,
            dueAt: plan.due_at,
            expectedValue: plan.expected_value,
            filledValue: 0,
            status: 'pending',
            satisfiedAt: null,
            remindersSent: 0,
          })
          .onConflictDoNothing()
          .run();
      }
    }

    for (const surplus of existing.filter((window) => window.idx >= plans.length)) {
      tx.update(windows)
        .set({ status: 'skipped', filledValue: 0, satisfiedAt: null })
        .where(eq(windows.id, surplus.id))
        .run();
    }
  });

  if (alreadyLogged <= 0) return;

  // Re-spread what was already logged through the same cascade a real tap uses,
  // so the day reads exactly as if the new goal had been in place all along.
  const rebuilt = findWindows(db, habit, localDate);

  // The instant the re-spread is dated to, which becomes `satisfied_at` on
  // anything it refills. The same reasoning as the void re-spread in
  // `voidEvent.ts`, which copied this function and then got the fix this one
  // did not: `now` stamps a rebuilt day with the moment the goal was edited, so
  // once a goal can be edited retroactively — goals-that-evolve decision 5 —
  // changing July's target in August would date July's satisfactions to August.
  //
  // The end of the window set, capped at `now` because a day still in progress
  // ends in the future and `future_timestamp` is not waivable.
  const settledAt = Math.min(now, Math.max(...rebuilt.map((window) => window.dueAt)));

  const result = applyEvent({
    // The guards belong on a real tap, not on a replay of values the engine has
    // already accepted. They are not optional here: dating the re-spread to a
    // past day makes it stale, and a rejection returns *after* the reset loop
    // above has emptied every window — so a day with real entries in it would be
    // left reading as zero. `active: true` is the same case for a goal edit that
    // archives the habit in the same request.
    habit: { ...coreHabitOn(db, habit, localDate), active: true },
    windows: rebuilt.map(toCoreWindow),
    event: {
      client_event_id: `rebuild-${newId()}`,
      source: 'api',
      occurred_at: settledAt,
      value: alreadyLogged,
    },
    now,
    correction: true,
  });

  if (result.status !== 'applied') return;

  db.transaction((tx) => {
    for (const window of result.windows) {
      tx.update(windows)
        .set({
          filledValue: window.filled_value,
          status: window.status,
          satisfiedAt: window.satisfied_at ?? null,
        })
        .where(eq(windows.id, window.id))
        .run();
    }
  });
}
