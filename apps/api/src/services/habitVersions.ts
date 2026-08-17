/**
 * What a habit was asking for, and from when.
 *
 * The version in effect on a date is `max(effective_from) <= date` — one indexed
 * lookup, and the whole of the mechanism. See docs/goals-that-evolve.md §1.
 *
 * **Every habit must have a version, for every date, forever.** That invariant is
 * what the rest of this file protects. A missing version has no safe answer:
 * generating nothing makes a lived day read as "the habit does not apply", and
 * falling back to the current definition applies today's goal to the past, which
 * is the fiction versioning exists to remove.
 */

import type { Habit, LocalDate } from '@nfc-tags/core';
import type { HabitPlan } from '@nfc-tags/schemas';
import { toHabitPlan } from '@nfc-tags/schemas';
import { and, asc, desc, eq, lte, notInArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import type { HabitRow, HabitVersionRow } from '../db/schema.js';
import { habits, habitVersions } from '../db/schema.js';
import { toCoreHabit, toDefinition } from '../domain/mappers.js';
import { newId } from '../ids.js';

/**
 * The effective date every *first* version carries, whatever its origin.
 *
 * A constant rather than the habit's creation date, and the reasons compound:
 *
 *  - **It makes the lookup total.** No date can fall below it, so no date is
 *    without a plan — including dates that arrive later, which they do: a
 *    correction can file an entry against a day earlier than anything in the log.
 *  - **`created_at` is not fixed.** The seed stamps it with seed time and an
 *    import rewrites it, so a derived date could move *later* than days that
 *    already have events, opening a gap under a version already written.
 *    Closing that gap would mean lowering an `effective_from` — a change of key,
 *    which is deleting and reinserting the record of a plan.
 *  - **It makes this server's mint and the phone's mint the same row.** Both
 *    sides mint independently; on a constant they collide on
 *    `(habit, effective_from)` and the upsert converges them.
 *  - **It keeps the minted set identifiable forever**, so a later correction can
 *    find exactly the rows this pass wrote and nothing else.
 *
 * `1900-01-01` and not `0001-01-01`, because `Date.UTC` remaps years 0-99 and
 * that date silently comes back in 1901; and not `1970-01-01`, which is what a
 * zero timestamp resolves to and so cannot be told from a parse failure.
 */
export const FIRST_EFFECTIVE_FROM = '1900-01-01';

/** Writes a version, replacing whatever held that effective date. */
export function upsertVersion(
  db: Db,
  version: {
    habitId: string;
    effectiveFrom: LocalDate;
    plan: HabitPlan;
    origin: 'asserted' | 'backfilled';
    createdAt: number;
  },
): void {
  db.insert(habitVersions)
    .values({ id: newId(), ...version })
    .onConflictDoUpdate({
      target: [habitVersions.habitId, habitVersions.effectiveFrom],
      set: {
        plan: version.plan,
        origin: version.origin,
        createdAt: version.createdAt,
      },
    })
    .run();
}

/**
 * The first version of a habit somebody has just chosen.
 *
 * `asserted`, because they did choose it, and on the sentinel because there is
 * no earlier plan for it to be wrong about. Decision 6's "reconstructed" label
 * needs both halves — a backfilled origin *and* a day older than the claim — so
 * a habit created here never makes a day read as reconstructed, which is right:
 * it has no history to reconstruct.
 */
export function mintInitialVersion(db: Db, habit: HabitRow, now: number): void {
  upsertVersion(db, {
    habitId: habit.id,
    effectiveFrom: FIRST_EFFECTIVE_FROM,
    plan: toHabitPlan(toDefinition(habit)),
    origin: 'asserted',
    createdAt: now,
  });
}

/** Every version of one habit, oldest first. */
export function versionsOf(db: Db, habitId: string): HabitVersionRow[] {
  return db
    .select()
    .from(habitVersions)
    .where(eq(habitVersions.habitId, habitId))
    .orderBy(asc(habitVersions.effectiveFrom))
    .all();
}

/**
 * The version governing a date: the latest effective at or before it.
 *
 * Undefined only when a habit has no versions at all, which `backfillVersions`
 * exists to make impossible. A caller that quietly substitutes the current
 * definition would be reintroducing the bug this table removes.
 */
export function versionOn(db: Db, habitId: string, date: LocalDate): HabitVersionRow | undefined {
  return db
    .select()
    .from(habitVersions)
    .where(and(eq(habitVersions.habitId, habitId), lte(habitVersions.effectiveFrom, date)))
    .orderBy(desc(habitVersions.effectiveFrom))
    .limit(1)
    .get();
}

/**
 * The plan governing a date, chosen from versions already in hand.
 *
 * The pure twin of `versionOn`, and it exists for the loops. The calendar draws
 * up to a year and the streak walk goes back four hundred days; a query per date
 * would turn one indexed lookup into hundreds, and — worse — it would make
 * resolving per date expensive enough that the next person hoists it back out of
 * the loop, which is the bug this change closes.
 *
 * Versions must be sorted by `effective_from` ascending, as `versionsOf`
 * returns them.
 */
export function planAt(versions: HabitVersionRow[], date: LocalDate): HabitPlan | null {
  let found: HabitPlan | null = null;
  for (const version of versions) {
    if (version.effectiveFrom > date) break;
    found = version.plan;
  }
  return found;
}

/**
 * The habit as of a date: the row, with that date's plan laid over it.
 *
 * An overlay rather than a replacement. What a habit *asked for* belongs to a
 * date; what it *is* does not — a rename applies retroactively, because it is
 * the same habit, and `dedupe_seconds`, `backfill_hours` and `active` are
 * policies about now rather than facts about a day.
 */
export function coreHabitFrom(row: HabitRow, plan: HabitPlan | null): Habit {
  const base = toCoreHabit(row);
  if (plan === null) return base;

  return {
    ...base,
    schedule: plan.schedule,
    unit: plan.unit ?? null,
    target_value: plan.target_value ?? null,
    step_value: plan.step_value ?? null,
    days_of_week: plan.days_of_week ?? undefined,
  };
}

/**
 * The habit as of a date, resolved against the database.
 *
 * The one place a missing version falls back to the row's own columns, and it is
 * deliberately the only one. It cannot happen — `backfillVersions` runs at
 * startup and the first version sits on a date no real date can precede — but if
 * it ever did, a server that keeps answering with today's plan is a better
 * failure than one that returns nothing, because its window rows are a private
 * view that cannot reach the phone. Keeping the fallback in a single auditable
 * spot is what stops it becoming the quiet default everywhere.
 */
export function coreHabitOn(db: Db, row: HabitRow, date: LocalDate): Habit {
  return coreHabitFrom(row, versionOn(db, row.id, date)?.plan ?? null);
}

/**
 * Mints a first version for every habit that has none.
 *
 * `backfilled`, because for these the plan is being inferred from the definition
 * as it stands rather than read from anything that recorded it. That is a claim
 * that the habit was always this way — the only claim available for a habit that
 * predates this table, and therefore one that has to be labelled rather than
 * assumed.
 *
 * Run at startup rather than as a deploy step, for the same reason the phone
 * runs its own after `migrate`: a habit that exists without a plan is a habit
 * whose past cannot be drawn honestly, and making that depend on somebody
 * remembering a script is making it depend on the wrong thing. It is one indexed
 * query when there is nothing to do.
 *
 * The guard is *having no versions at all*, not a conflict on the key, so a
 * habit that has since gained a real version is skipped and a rerun can never
 * mint a second first version.
 */
export function backfillVersions(db: Db, now: number): number {
  const versioned = db.selectDistinct({ habitId: habitVersions.habitId }).from(habitVersions).all();

  const rows =
    versioned.length === 0
      ? db.select().from(habits).all()
      : db
          .select()
          .from(habits)
          .where(
            notInArray(
              habits.id,
              versioned.map((row) => row.habitId),
            ),
          )
          .all();

  for (const habit of rows) {
    upsertVersion(db, {
      habitId: habit.id,
      effectiveFrom: FIRST_EFFECTIVE_FROM,
      plan: toHabitPlan(toDefinition(habit)),
      origin: 'backfilled',
      createdAt: now,
    });
  }

  return rows.length;
}
