/**
 * What a habit was asking for, and from when.
 *
 * A habit keeps one identity forever; what it asked for is a series of versions,
 * each owning a contiguous run of dates. The version in effect on a date is
 * `max(effective_from) <= date` — one indexed lookup, and the whole of the
 * mechanism. See docs/goals-that-evolve.md §1.
 *
 * ---
 *
 * **Every habit must have a version, for every date, forever.** That is the one
 * invariant this file exists to keep, and it is why the backfill is here rather
 * than in `migrations.ts`. A missing version has no safe answer: generating
 * nothing makes a lived day read as "the habit does not apply", and falling back
 * to the current definition applies today's goal to the past — which is the
 * fiction the whole design exists to stop.
 */

import type { HabitDefinition, HabitPlan, HabitVersion } from '@nfc-tags/schemas';
import { toHabitPlan } from '@nfc-tags/schemas';
import { HABITS_TABLE, VERSIONS_TABLE, WINDOWS_TABLE } from './migrations';
import type { SqlDatabase } from './sql';

/**
 * The effective date every backfilled first version carries.
 *
 * A constant rather than the habit's creation date, and the reasons compound:
 *
 *  - **It makes `versionOn` total.** Nothing can ever be asked about a date
 *    below it, so there is no date with no version — including dates that
 *    arrive later, which they do: a correction can file an entry against a day
 *    earlier than anything currently in the log.
 *  - **`created_at` is not a fixed datum.** `importSnapshot` rewrites it on
 *    every import and the seed stamps it with seed time, so a re-import could
 *    move it *later* than days that already have events, opening a gap
 *    underneath a version that has already shipped. Closing that gap would mean
 *    lowering an existing `effective_from`, which is a change of primary key —
 *    deleting and reinserting the record of a plan.
 *  - **It makes the phone's mint and the server's mint the same row.** Both
 *    sides backfill independently; on a constant they collide on
 *    `(habit_key, effective_from)` and the upsert converges them. On a derived
 *    date they would land apart, and the phone would hold two first versions
 *    with the later shadowing the earlier.
 *  - **It keeps the backfilled set identifiable forever.** Every row this pass
 *    ever wrote is `origin = 'backfilled' AND effective_from = SENTINEL`, so a
 *    future migration can correct the lot without touching a single asserted
 *    version. That is what makes an unattended write on a device nobody can
 *    inspect recoverable.
 *
 * `1900-01-01` specifically: `0001-01-01` is a landmine, because `Date.UTC`
 * remaps years 0-99 and `toInstant('0001-01-01', …)` silently comes back in
 * 1901. `1970-01-01` is what a zero timestamp resolves to, so it would be
 * indistinguishable from a parse failure. This one sorts below every real date
 * under the string comparison the rest of the system already uses, and survives
 * the date arithmetic unchanged.
 */
export const BACKFILL_EFFECTIVE_FROM = '1900-01-01';

export interface StoredVersion {
  habitKey: string;
  effectiveFrom: string;
  plan: HabitPlan;
  origin: 'asserted' | 'backfilled';
  createdAt: number;
}

/**
 * Writes a version, replacing whatever held that effective date.
 *
 * `DO UPDATE`, never `DO NOTHING`, and that clause is what makes the whole
 * arrangement recoverable: a version minted locally can always be corrected by
 * an authoritative one arriving later. With `DO NOTHING` an ordering slip — a
 * local mint landing before the snapshot's own version — would be permanent,
 * and the two databases would disagree about which days are reconstructed with
 * nothing anywhere to say so.
 */
export async function upsertVersion(db: SqlDatabase, version: StoredVersion): Promise<void> {
  const before = await readVersionAt(db, version.habitKey, version.effectiveFrom);
  const plan = JSON.stringify(version.plan);

  await db.run(
    `INSERT INTO ${VERSIONS_TABLE} (habit_key, effective_from, plan, origin, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(habit_key, effective_from) DO UPDATE SET
       plan       = excluded.plan,
       origin     = excluded.origin,
       created_at = excluded.created_at`,
    [version.habitKey, version.effectiveFrom, plan, version.origin, version.createdAt],
  );

  // A plan that actually changed invalidates the days it governs.
  //
  // Decision 4, and *deleting* rather than rewriting is the point: the version
  // becomes the single record of the plan, and a cached row that survived would
  // be a second one. Dates before the effective date are untouched, which is the
  // whole of "consistency towards the past".
  //
  // Guarded three ways, and each guard is load-bearing:
  //
  //  - **Only when the plan changed.** An import replays every version on every
  //    sync; deleting unconditionally would drop and regenerate the whole cache
  //    several times an hour for no reason.
  //  - **Never for a `backfilled` version.** Its effective date is the sentinel,
  //    so "from there forward" is *everything* — and on a phone upgrading from
  //    the frozen-window model those rows are the only surviving record of what
  //    past days actually asked for. A backfilled version is a claim, not a
  //    record; deleting real evidence in favour of a claim inverts the standing
  //    of the two.
  //  - **Only what the habit owns.** Another habit's days are none of this
  //    version's business.
  const changed = before === null || canonical(before.plan) !== canonical(plan);
  if (changed && version.origin === 'asserted') {
    await db.run(`DELETE FROM ${WINDOWS_TABLE} WHERE habit_key = ? AND local_date >= ?`, [
      version.habitKey,
      version.effectiveFrom,
    ]);
  }
}

/** The row filed under exactly this effective date, with its plan unparsed. */
async function readVersionAt(
  db: SqlDatabase,
  habitKey: string,
  effectiveFrom: string,
): Promise<{ plan: string } | null> {
  const rows = await db.all<{ plan: string }>(
    `SELECT plan FROM ${VERSIONS_TABLE} WHERE habit_key = ? AND effective_from = ?`,
    [habitKey, effectiveFrom],
  );
  return rows[0] ?? null;
}

/** Every version of one habit, oldest first. */
export async function readVersions(db: SqlDatabase, habitKey: string): Promise<StoredVersion[]> {
  const rows = await db.all<{
    habit_key: string;
    effective_from: string;
    plan: string;
    origin: string;
    created_at: number;
  }>(
    `SELECT habit_key, effective_from, plan, origin, created_at
       FROM ${VERSIONS_TABLE} WHERE habit_key = ? ORDER BY effective_from ASC`,
    [habitKey],
  );

  return rows.flatMap((row) => {
    const plan = parsePlan(row.plan);
    if (plan === null) return [];
    return [
      {
        habitKey: row.habit_key,
        effectiveFrom: row.effective_from,
        plan,
        origin: row.origin === 'backfilled' ? ('backfilled' as const) : ('asserted' as const),
        createdAt: row.created_at,
      },
    ];
  });
}

/**
 * The version governing a date: the latest one effective at or before it.
 *
 * Null only when a habit has no versions at all, which `ensureBackfilled` exists
 * to make impossible. Callers should treat it as a bug rather than a state to
 * handle gracefully — quietly substituting the current definition is exactly the
 * failure this table was built to remove.
 */
export async function versionOn(
  db: SqlDatabase,
  habitKey: string,
  date: string,
): Promise<StoredVersion | null> {
  const rows = await db.all<{
    habit_key: string;
    effective_from: string;
    plan: string;
    origin: string;
    created_at: number;
  }>(
    `SELECT habit_key, effective_from, plan, origin, created_at
       FROM ${VERSIONS_TABLE}
      WHERE habit_key = ? AND effective_from <= ?
      ORDER BY effective_from DESC LIMIT 1`,
    [habitKey, date],
  );

  const row = rows[0];
  if (!row) return null;

  const plan = parsePlan(row.plan);
  if (plan === null) return null;

  return {
    habitKey: row.habit_key,
    effectiveFrom: row.effective_from,
    plan,
    origin: row.origin === 'backfilled' ? 'backfilled' : 'asserted',
    createdAt: row.created_at,
  };
}

/**
 * Mints a first version for every habit that has none.
 *
 * Called after `migrate`, and again after every import — anywhere a habit can
 * come into existence. The guard is *the habit having no versions at all*,
 * rather than a conflict on the key: a habit that has since gained an asserted
 * version is skipped, so a rerun can never produce a second first version.
 *
 * One statement per habit, because `SqlDatabase` models no transaction. An
 * interruption leaves some minted and the rest minted on the next call, which
 * the existence guard already handles.
 *
 * `now` is the instant this claim is being made, and it is deliberately not the
 * habit's own creation time: stamping it with the habit's birth would assert
 * that the plan was recorded when the habit was made, which is false, and would
 * leave nothing at all labelled reconstructed.
 */
export async function ensureBackfilled(db: SqlDatabase, now: number): Promise<number> {
  // Queried here rather than through `readHabits`, which lives in `snapshot.ts`
  // and imports this module. The cycle would resolve at runtime, but a module
  // graph that only works because nothing is used at import time is a trap for
  // whoever adds the first top-level call.
  const rows = await db.all<{ key: string; definition: string }>(
    `SELECT h.key, h.definition FROM ${HABITS_TABLE} h
      WHERE NOT EXISTS (
        SELECT 1 FROM ${VERSIONS_TABLE} v WHERE v.habit_key = h.key
      )`,
  );

  let minted = 0;
  for (const row of rows) {
    const definition = parseDefinition(row.definition);
    // A definition this build cannot read cannot produce a plan either. Skipped
    // rather than guessed, the same way `readHabits` skips it.
    if (definition === null) continue;

    await upsertVersion(db, {
      habitKey: row.key,
      effectiveFrom: BACKFILL_EFFECTIVE_FROM,
      plan: toHabitPlan(definition),
      origin: 'backfilled',
      createdAt: now,
    });
    minted += 1;
  }

  return minted;
}

/**
 * The plan governing a date, chosen from versions already in hand.
 *
 * The pure twin of `versionOn`, and it exists for the loops. The streak walk
 * looks back four hundred days and the calendar draws a month; asking the
 * database once per date would turn one indexed lookup into hundreds, and — far
 * worse — it makes "resolve the version per date" expensive enough that the next
 * person to touch those loops hoists it back out, which is the bug this whole
 * change is closing.
 *
 * Versions must be sorted by `effective_from` ascending, which `readVersions`
 * guarantees.
 */
export function planAt(versions: StoredVersion[], date: string): HabitPlan | null {
  let found: HabitPlan | null = null;
  for (const version of versions) {
    if (version.effectiveFrom > date) break;
    found = version.plan;
  }
  return found;
}

/** A version as the wire carries it, in the shape this database stores. */
export function fromWire(habitKey: string, version: HabitVersion): StoredVersion {
  return {
    habitKey,
    effectiveFrom: version.effective_from,
    plan: version.plan,
    origin: version.origin,
    createdAt: Date.parse(version.created_at),
  };
}

/**
 * Unparseable is treated as no version rather than thrown.
 *
 * The same rule `readHabits` follows for a definition it cannot read: one bad
 * row must not take down a rebuild that has nothing else wrong with it.
 */
function parsePlan(value: string): HabitPlan | null {
  try {
    return JSON.parse(value) as HabitPlan;
  } catch {
    return null;
  }
}

/**
 * A plan as a string that depends only on its content, not on key order.
 *
 * Two plans that mean the same thing must compare equal, because the comparison
 * decides whether to drop the cache. The wire's key order comes from whatever
 * serialised it and `toHabitPlan`'s comes from this codebase; a raw string
 * compare would call them different and regenerate every window on every sync.
 *
 * Unparseable sorts to itself, which makes it differ from anything — the safe
 * direction, since a plan this build cannot read is one whose cached days it
 * cannot vouch for either.
 */
function canonical(value: string): string {
  try {
    return stableStringify(JSON.parse(value));
  } catch {
    return value;
  }
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;

  const entries = Object.entries(value as Record<string, unknown>)
    // `undefined` and a missing key mean the same thing here, and JSON has only
    // the second — so a plan that omits `days_of_week` and one that carries it
    // as undefined have to canonicalise the same.
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(',')}}`;
}

function parseDefinition(value: string): HabitDefinition | null {
  try {
    return JSON.parse(value) as HabitDefinition;
  } catch {
    return null;
  }
}
