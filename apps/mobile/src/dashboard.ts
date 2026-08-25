/**
 * What the screens ask for, and everything that has to be true to answer.
 *
 * One rule runs through all of it: **a screen never fails because the server is
 * unreachable.** It shows the last thing the server said, stamped with when it
 * said it, and logging keeps working the whole time because logging goes through
 * the queue rather than through the network.
 */

import { resolveLocalDate, toInstant } from '@nfc-tags/core';
import type { EventEntry, HabitDefinition, TagView, TodayResponse } from '@nfc-tags/schemas';
import type { Cached } from './cache';
import { readCache, writeCache } from './cache';
import type { BackfillPolicy } from './day';
import type { DayRollup } from './engine';
import { computeDay, computeHistory, computeToday, listEntries } from './engine';
import type { Grid } from './grid';
import { readGrid } from './grid';
import { mirrorOne, unmirrorOne } from './healthSync';
import { rangeFor } from './month';
import { SqliteQueueStorage } from './queueStorage';
import type { Settings } from './settings';
import { readSettings, readTagOrigin } from './settings';
import type { StoredHabit } from './snapshot';
import {
  firstRecordedAt,
  occurredAtOf,
  readHabits,
  readProfile,
  recordLocalEvent,
  setLocalArchived,
  voidLocalEvent,
  writeLocalHabit,
} from './snapshot';
import type { SqlDatabase } from './sql';
import { buildApi, buildQueue, database, refreshTapLabels, replanReminders, syncNow } from './sync';
import type { LocalTag } from './tags';
import { bindTag, listTags, unbindTag } from './tags';
import { traced } from './trace';
import { versionOn } from './versions';

const TODAY_KEY = 'today';
const TAGS_KEY = 'tags';

/**
 * A payload plus how much to trust it.
 *
 * `fetchedAt` is null only before the first successful fetch; `stale` says the
 * value on screen came from the cache because this attempt did not land.
 */
export interface Fetched<T> {
  value: T | null;
  fetchedAt: number | null;
  stale: boolean;
  /** Why the attempt failed, when it did. Shown, never thrown. */
  error?: string;
}

/**
 * The day, computed here.
 *
 * This is the inversion arriving at the screen. It used to be
 * `load(TODAY_KEY, api => api.today())` — the server's answer, cached so a
 * sleeping laptop showed something rather than nothing. What it showed was
 * yesterday, confidently, for as long as the laptop stayed asleep.
 *
 * Now the answer is built from the local tables, which makes it *today's* by
 * construction: there is no staleness to report because nothing was fetched.
 *
 * The server is still the fallback, for exactly one case — a phone that has
 * never synced and so has no snapshot to compute from. That path keeps its cache
 * and its "showing another day" warning, because on that path they are still the
 * honest thing to say.
 */
export async function loadToday(): Promise<Fetched<TodayResponse>> {
  try {
    const db = await database();
    const now = Date.now();
    const local = await traced('engine: compute today', () => computeToday(db, now));
    if (local !== null) return { value: local, fetchedAt: now, stale: false };
  } catch (cause) {
    // Falling through rather than returning: a phone that can still reach the
    // server should show the server's day rather than an error, and the error
    // surfaces anyway if that fails too.
    return load<TodayResponse>(TODAY_KEY, (api) => api.today(), describe(cause));
  }

  return load<TodayResponse>(TODAY_KEY, (api) => api.today());
}

/**
 * A window of past days, rolled up.
 *
 * Local, like the day itself. `GET /v1/calendar` exists and is not used, partly
 * because it needs a server and partly because it reports a day with no record
 * as `none` — the same code it uses for "the habit does not run that day". This
 * keeps the two apart.
 */
export async function loadHistory(days: number): Promise<Fetched<DayRollup[]>> {
  try {
    const db = await database();
    const now = Date.now();
    const today = await computeToday(db, now);
    if (today === null) {
      return { value: null, fetchedAt: null, stale: false, error: NOT_SYNCED };
    }

    const from = shiftDate(today.local_date, -(days - 1));
    return {
      value: await computeHistory(db, from, today.local_date, now),
      fetchedAt: now,
      stale: false,
    };
  } catch (cause) {
    return { value: null, fetchedAt: null, stale: false, error: describe(cause) };
  }
}

/** One past day in full, for the screen that lets it be corrected. */
export async function loadDay(localDate: string): Promise<Fetched<TodayResponse>> {
  try {
    const db = await database();
    const now = Date.now();
    const day = await computeDay(db, localDate, now);
    if (day === null) {
      return { value: null, fetchedAt: null, stale: false, error: NOT_SYNCED };
    }
    return { value: day, fetchedAt: now, stale: false };
  } catch (cause) {
    return { value: null, fetchedAt: null, stale: false, error: describe(cause) };
  }
}

/**
 * The per-habit backfill policy, keyed by habit.
 *
 * Separate from `loadDay` rather than folded into it: `TodayResponse` is the
 * shared wire shape, and `backfill_hours` has no business on it — it is a policy
 * about *now* rather than a fact about the day being described, which is exactly
 * why goals-that-evolve §1 leaves it out of what gets versioned. Reading it from
 * the local `habits` table costs one already-open database.
 *
 * Empty is a real answer: a phone with no snapshot yet. Callers fall back to the
 * engine's own default, which is the same number the engine would apply.
 */
export async function loadBackfillPolicies(): Promise<Record<string, BackfillPolicy>> {
  try {
    const habits = await readHabits(await database());
    return Object.fromEntries(
      habits.map((habit) => [habit.key, { backfill_hours: habit.definition.backfill_hours }]),
    );
  } catch {
    return {};
  }
}

/** Calendar arithmetic on the date itself, so no DST shift can move it. */
function shiftDate(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number);
  const shifted = new Date(Date.UTC(year ?? 1970, (month ?? 1) - 1, (day ?? 1) + days));
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`;
}

/**
 * Every sticker, from this device.
 *
 * It used to be `load(TAGS_KEY, api => api.tags())` — the server's list, cached.
 * That inverted the day an id could be minted here: a sticker written from this
 * app exists nowhere else until a sync succeeds, so asking the server would have
 * meant writing a chip and then not being able to see it.
 *
 * The habits come along because a sticker is only meaningful as the thing it
 * logs, and reading them here keeps the screen from opening a second database
 * handle to answer half a question.
 */
export interface StickerBoard {
  tags: LocalTag[];
  habits: StoredHabit[];
  /** The origin new stickers will be written with. */
  origin: string;
}

export async function loadStickers(): Promise<Fetched<StickerBoard>> {
  try {
    const db = await database();
    return {
      value: {
        tags: await listTags(db),
        habits: (await readHabits(db)).filter((habit) => habit.archivedAt === null),
        origin: await readTagOrigin(db),
      },
      fetchedAt: Date.now(),
      stale: false,
    };
  } catch (cause) {
    return { value: null, fetchedAt: null, stale: false, error: describe(cause) };
  }
}

/**
 * Binds a sticker to a habit, here and then outwards.
 *
 * Local first, like every other write since the phone became the writer: the
 * chip is in someone's hand and the laptop is asleep, which is this system's
 * normal state rather than its failure mode. `sync.ts` replicates it.
 */
export async function bindSticker(
  tagId: string,
  habitKey: string,
  options: { label?: string | null; valueOverride?: number | null } = {},
): Promise<LogOutcome> {
  try {
    const db = await database();
    await bindTag(db, tagId, { habitKey, ...options }, Date.now());
    // Immediately, not on the next sync. The chip is in somebody's hand and the
    // very next thing they do is tap it — a confirmation that says "Tap
    // recorded" because the name file is a sync behind is the one moment this
    // whole screen was built to make convincing.
    await refreshTapLabels(db);
    return { synced: false };
  } catch (cause) {
    return { synced: false, error: describe(cause) };
  }
}

/** Retires a sticker. Its entries keep naming it; it stops resolving. */
export async function retireSticker(tagId: string): Promise<LogOutcome> {
  try {
    const db = await database();
    await unbindTag(db, tagId);
    // A retired sticker stops resolving, so it must stop being named too.
    await refreshTapLabels(db);
    return { synced: false };
  } catch (cause) {
    return { synced: false, error: describe(cause) };
  }
}

/** The server's own view, kept for the Diagnostics screen and nothing else. */
export async function loadTags(): Promise<Fetched<{ tags: TagView[] }>> {
  return load<{ tags: TagView[] }>(TAGS_KEY, (api) => api.tags());
}

/**
 * A habit's entries for the day, from the local log.
 *
 * This used to ask the server, on the reasoning that a list of things to delete
 * has to be the real list. That reasoning inverted the moment a tap started
 * counting locally: the newest entry — the one most likely to be the mistake
 * someone wants gone — is precisely the one the server has not heard of yet. It
 * showed up in the totals and not in the list, so it could be seen and not
 * removed.
 *
 * The local log is now the real list. It is a superset of the server's: it holds
 * everything the server has, plus whatever is still queued.
 */
export async function loadEntries(
  habitKey: string,
  /** The day to list. Defaults to today. */
  on?: string,
): Promise<Fetched<EventEntry[]>> {
  try {
    const db = await database();
    const now = Date.now();
    const entries = await traced('engine: list entries', () => listEntries(db, habitKey, now, on));
    if (entries !== null) return { value: entries, fetchedAt: now, stale: false };
  } catch (cause) {
    return { value: null, fetchedAt: null, stale: false, error: describe(cause) };
  }

  // No snapshot yet — a phone that has never synced. The server is the only
  // place these can come from.
  const settings = await readSettings(await database());
  if (!settings) return { value: null, fetchedAt: null, stale: false, error: NOT_SET_UP };

  try {
    const response = await buildApi(settings).events({ habit: habitKey });
    return { value: response.entries, fetchedAt: Date.now(), stale: false };
  } catch (cause) {
    return { value: null, fetchedAt: null, stale: false, error: describe(cause) };
  }
}

export interface LogOutcome {
  /** True when the server has it. False means queued, which is not a failure. */
  synced: boolean;
  /** The server's own sentence, when there is one. */
  message?: string;
  error?: string;
}

/**
 * Logs by hand — the tag is on a wall in one room, and the day happens
 * everywhere else.
 *
 * Goes through the same queue a tap does, so it survives having no connectivity
 * and collapses on retry the same way. `manual` rather than `nfc` is not a
 * detail: the debounce that absorbs a bounced NFC read must never swallow two
 * servings somebody logged on purpose.
 *
 * **Stored, counted, and only then sent** — and the order is the whole of
 * what-the-app-looks-like §1.2. This used to `await queue.tap()`, which stores
 * durably and then waits for the network, so with the server unreachable — the
 * declared normal state of this system — the primary action on the primary
 * screen sat showing `…` for the whole client timeout while the number it was
 * about had already been decided locally. Nothing was at risk; it simply looked
 * broken, which on a path with no press feedback is indistinguishable from an
 * ignored tap, so people tapped again.
 *
 * Delivery is left to `syncNow`, kicked off and not awaited. It is the only
 * thing that pushes habits and stickers before draining, and a bare drain from
 * here would send an entry ahead of the habit or the sticker it names — which
 * comes back permanent.
 *
 * A phone with no server configured logs perfectly well now. It is the writer;
 * a destination it has not been given yet is not its problem.
 */
export async function logManual(habitKey: string, value?: number): Promise<LogOutcome> {
  const db = await database();
  const settings = await readSettings(db);

  const queue = buildQueue(buildApi(settings ?? OFFLINE), new SqliteQueueStorage(db));
  const stored = await queue.store({
    habit_key: habitKey,
    source: 'manual',
    ...(value === undefined ? {} : { value }),
  });

  // Into the local log as well as the queue, so the number moves now rather than
  // when a sync comes back. The instant comes from what the queue stamped rather
  // than being taken again here, so the local row carries the same one the
  // server will eventually be told about — and so the step is resolved against
  // the plan in force on *that* day.
  await recordLocalEvent(db, {
    clientEventId: stored.client_event_id,
    habitKey,
    source: 'manual',
    occurredAt: stored.occurred_at,
    value: value ?? (await stepValueOf(db, habitKey, stored.occurred_at)),
  });

  // After the local write and never before it: Health Connect is a mirror, and
  // a mirror is not allowed to fail a log. Guarded again here because the entry
  // is already stored, so there is nothing a caller could usefully do about it —
  // and every sync re-offers the last two days, so a failure here repairs itself.
  await mirrorOne(db, stored.client_event_id).catch(() => undefined);

  // The day just changed, so the nudges about it may have stopped being
  // deserved. Unguarded: a manual log is stamped now, so it is always today.
  await replanReminders(db);

  if (settings) void syncNow().catch(() => undefined);

  return { synced: false };
}

/**
 * A destination that is never reached, for a phone that has not been given one.
 *
 * `EventQueue` needs a client to be constructed, and `store` never touches it.
 * Nothing drains with this in place — `syncNow` returns early without settings —
 * so it exists only to keep the durable half from depending on the network half.
 */
const OFFLINE: Settings = { baseUrl: '', token: '' };

/**
 * Takes an entry back.
 *
 * The queue owns the interesting half: an entry it still holds is dropped
 * rather than sent and reversed, and a reversal of one the server already has is
 * queued so it survives being offline. What it cannot answer for is an entry it
 * never saw — pruned after a week, logged from the browser landing, or arrived
 * in a snapshot after a reinstall. Those are precisely the entries on any day
 * old enough to want correcting.
 *
 * That case used to fall through to a direct call, which needed connectivity —
 * so the escape hatch closed exactly on the days it exists for, and on a phone
 * whose server is a sleeping laptop that is most days. `reverse` queues it
 * instead: same drain, same idempotency, and a reversal the server cannot match
 * comes back a permanent 404 rather than being retried forever.
 */
export async function undoEntry(clientEventId: string): Promise<LogOutcome> {
  const db = await database();
  const settings = await readSettings(db);
  if (!settings) return { synced: false, error: NOT_SET_UP };

  const queue = buildQueue(buildApi(settings), new SqliteQueueStorage(db));
  const held = await queue.undo(clientEventId);
  const result = held.status === 'not_found' ? await queue.reverse(clientEventId) : held;

  // Locally first, and for every outcome that means "this no longer counts" —
  // including the queued one, where the server has not been told yet. The day on
  // screen has to stop counting it now, which is the whole point of the engine
  // being here.
  if (result.status !== 'rejected') {
    // Read before the void, because voiding does not change when the entry
    // happened and the row is what says which day this touched.
    const occurredAt = await occurredAtOf(db, clientEventId);
    await voidLocalEvent(db, clientEventId, Date.now());

    // And out of Health Connect, by the same key that put it there. An entry
    // that was never mirrored — made before this existed, or while the
    // permission was refused — has nothing to remove and has still succeeded.
    await unmirrorOne(clientEventId).catch(() => undefined);

    // Taking back today's water re-opens the window it filled, so the nudge it
    // retired has to come back. Guarded: undoing something from March cannot.
    // An entry this phone has no row for replans anyway — a wasted computation
    // is cheaper than a nudge left standing for something that no longer counts.
    await replanReminders(db, occurredAt ?? undefined);
  }

  if (result.status === 'undone') return { synced: true, message: result.response.message };
  if (result.status === 'cancelled') return { synced: true };
  if (result.status === 'rejected') return { synced: false, error: result.reason };
  return { synced: false };
}

const NOT_SYNCED = 'Nothing to show yet — this phone has not taken a copy from the server.';

const NOT_SET_UP = 'Not set up yet — add the server address and a device token in Settings.';

async function load<T>(
  key: string,
  fetch: (api: ReturnType<typeof buildApi>) => Promise<T>,
  /** Why the caller could not answer locally. Shown if the server cannot either. */
  localFailure?: string,
): Promise<Fetched<T>> {
  // Opening the database is inside the guard, not before it.
  //
  // It used to sit outside: `database()` runs the migrations, and a migration
  // that throws made this function *reject* rather than return. The caller does
  // `setState(await loadToday())`, so nothing was ever set — the screen kept its
  // initial `{ value: null, error: undefined }` and rendered the "No habits yet"
  // placeholder, which is the message for an account with no habits rather than
  // for a database that would not open. A failure that presents as an empty
  // dashboard is worse than a crash, because there is nothing to search for.
  let db: SqlDatabase;
  let cached: Cached<T> | null;
  let settings: Settings | null;

  try {
    db = await database();
    cached = await readCache<T>(db, key);
    settings = await readSettings(db);
  } catch (cause) {
    return { value: null, fetchedAt: null, stale: false, error: localFailure ?? describe(cause) };
  }

  if (!settings) {
    return {
      value: cached?.value ?? null,
      fetchedAt: cached?.fetchedAt ?? null,
      stale: cached !== null,
      error: NOT_SET_UP,
    };
  }

  try {
    const value = await fetch(buildApi(settings));
    const fetchedAt = Date.now();
    await writeCache(db, key, value, fetchedAt);
    return { value, fetchedAt, stale: false };
  } catch (cause) {
    // The cache is the answer here, not a consolation: the laptop being asleep
    // is the normal state of this system.
    return {
      value: cached?.value ?? null,
      fetchedAt: cached?.fetchedAt ?? null,
      stale: cached !== null,
      error: localFailure ?? describe(cause),
    };
  }
}

/**
 * What one entry of this habit is worth when no amount was given.
 *
 * From the plan in force on the day being logged, because the step is versioned.
 * The local row and the engine's replay of it have to agree about what the tap
 * was worth, and the engine reads the version — so reading the definition here
 * would make the two disagree the first time a step changes.
 */
async function stepValueOf(db: SqlDatabase, habitKey: string, at: number): Promise<number> {
  const profile = await readProfile(db);
  const localDate = profile
    ? resolveLocalDate(at, profile.timezone, profile.dayStart)
    : new Date(at).toISOString().slice(0, 10);

  const plan = await versionOn(db, habitKey, localDate);
  if (plan) return plan.plan.step_value ?? 1;

  // The engine's own default for a habit with no step: one of whatever it counts.
  const habit = (await readHabits(db)).find((candidate) => candidate.key === habitKey);
  return habit?.definition.step_value ?? 1;
}

/**
 * Never empty. An `Error` with a blank message would render as nothing at all,
 * which is the same silence this function exists to prevent.
 */
function describe(cause: unknown): string {
  const described = cause instanceof Error ? cause.message : String(cause);
  return described.trim() === '' ? `Unexpected ${typeof cause} with no message` : described;
}

/** Every habit this device holds, archived ones included, for a settings list. */
export async function loadHabits(): Promise<Fetched<StoredHabit[]>> {
  try {
    const habits = await readHabits(await database());
    return { value: habits, fetchedAt: Date.now(), stale: false };
  } catch (cause) {
    return { value: null, fetchedAt: null, stale: false, error: describe(cause) };
  }
}

/**
 * Saves a habit, here first and to the server afterwards.
 *
 * The phone is the writer, so the local write is the one that has to succeed;
 * replication is the sweep's job on the next sync. Nothing here waits for a
 * network, which is what makes editing a habit work with the laptop asleep —
 * the case the whole inversion exists for.
 *
 * `effectiveFrom` is the date the new plan starts owning. Today for the ordinary
 * edit; a past date is an assertion about the past and the caller has to choose
 * it deliberately.
 */
export async function saveHabit(
  definition: HabitDefinition,
  effectiveFrom: string,
): Promise<LogOutcome> {
  try {
    const db = await database();
    const now = Date.now();
    const existing = (await readHabits(db)).find((habit) => habit.key === definition.key);

    await writeLocalHabit(
      db,
      {
        id: existing?.id ?? `local-${definition.key}-${now.toString(36)}`,
        key: definition.key,
        definition,
        createdAt: existing?.createdAt ?? now,
      },
      effectiveFrom,
      now,
    );

    // Unguarded, and not for convenience. A version owns every date from its
    // `effective_from` onward, and one is never dated into the future — so even
    // a retroactive edit governs today, and today's windows are what the day's
    // nudges are computed from. Lowering a goal can settle a window that was
    // about to be nudged about; raising one can re-open it.
    await replanReminders(db);

    return { synced: false };
  } catch (cause) {
    return { synced: false, error: describe(cause) };
  }
}

/** Archives or brings back. Never a delete: its history is days that happened. */
export async function setArchived(habitKey: string, archived: boolean): Promise<LogOutcome> {
  try {
    const db = await database();
    await setLocalArchived(db, habitKey, archived ? Date.now() : null);

    // `planToday` skips an archived habit entirely, so archiving has to retire
    // whatever it had already registered. Otherwise the one habit somebody
    // explicitly stepped away from is the one that keeps nudging them.
    await replanReminders(db);

    return { synced: false };
  } catch (cause) {
    return { synced: false, error: describe(cause) };
  }
}

/**
 * Where the calendar's left edge sits, in local dates.
 *
 * Shared by both month views so they cannot drift: a grid that could be walked
 * further back than the calendar would be two answers to one question.
 */
async function recordedFromOf(db: SqlDatabase): Promise<string | null> {
  const profile = await readProfile(db);
  const firstAt = await firstRecordedAt(db);
  if (firstAt === null || profile === null) return null;
  return resolveLocalDate(firstAt, profile.timezone, profile.dayStart);
}

/** A month of rollups, plus how far the grid may be walked from here. */
export interface MonthView {
  days: DayRollup[];
  today: string;
  /** Where the log begins, for the grid's bounds. Null until anything is logged. */
  recordedFrom: string | null;
}

/**
 * One month, rolled up per day.
 *
 * The month replaces the fourteen-day list only because a window row is now a
 * cache of a pure function of (log, versions): materialising a day on read used
 * to mint a plan that was never the plan, so a grid would have manufactured a
 * month of them. With a version behind every date that is no longer true, which
 * is what goals-that-evolve §0 means by the three features being one change.
 */
export async function loadMonth(month: string): Promise<Fetched<MonthView>> {
  try {
    const db = await database();
    const now = Date.now();
    const today = await computeToday(db, now);
    if (today === null) {
      return { value: null, fetchedAt: null, stale: false, error: NOT_SYNCED };
    }

    const range = rangeFor(month, today.local_date);

    // A month entirely ahead of today has nothing to roll up, and asking for it
    // would run the range backwards.
    const days = range.from > range.to ? [] : await computeHistory(db, range.from, range.to, now);

    return {
      value: {
        days,
        today: today.local_date,
        recordedFrom: await recordedFromOf(db),
      },
      fetchedAt: now,
      stale: false,
    };
  } catch (cause) {
    return { value: null, fetchedAt: null, stale: false, error: describe(cause) };
  }
}

/** A month as a habit-by-date grid, plus the same bounds the calendar uses. */
export interface GridView {
  /** Null for a month entirely ahead of today, which has nothing in it. */
  grid: Grid | null;
  today: string;
  recordedFrom: string | null;
}

/**
 * The same month the calendar draws, as a grid.
 *
 * A second loader rather than a flag on `loadMonth`, because the two want
 * genuinely different shapes: the calendar wants one rollup per day across every
 * habit, and the grid wants every habit kept apart. Folding them together would
 * mean one call that computes both and every caller throwing half of it away.
 *
 * What they do share is the bounds, through `recordedFromOf` — see there.
 */
export async function loadGrid(month: string): Promise<Fetched<GridView>> {
  try {
    const db = await database();
    const now = Date.now();
    const today = await computeToday(db, now);
    if (today === null) {
      return { value: null, fetchedAt: null, stale: false, error: NOT_SYNCED };
    }

    const range = rangeFor(month, today.local_date);

    return {
      value: {
        grid: range.from > range.to ? null : await readGrid(db, range.from, range.to, now),
        today: today.local_date,
        recordedFrom: await recordedFromOf(db),
      },
      fetchedAt: now,
      stale: false,
    };
  } catch (cause) {
    return { value: null, fetchedAt: null, stale: false, error: describe(cause) };
  }
}

/**
 * Adds an entry to a day that has closed.
 *
 * A separate function from `logManual` on purpose, and the separation is the
 * whole safety argument. `logManual` cannot build a correction envelope and must
 * never learn how: editing-a-past-day §1 rests on no automatic path being able
 * to emit one, so the ability lives in exactly one function that only a screen
 * calls.
 *
 * There is a second half to that argument which the design does not state, and
 * it turned out to matter more. Since the server stopped vetoing what a device
 * accepted, `manual` already waives the backfill horizon on its own — so an
 * entry sent *without* the envelope is the permissive path, not the blocked one.
 * Omitting it would quietly lose the audit mark and skip the `for_date`
 * cross-check that exists to catch the two sides disagreeing about a timezone.
 * So this function always builds one; it is not an option a caller can forget.
 *
 * The entry is dated to midday of the day being corrected. Nothing here knows
 * what hour it happened, and pretending to would be inventing a fact — midday is
 * visibly a placeholder and lands inside the day under every day-start setting.
 */
export async function logCorrection(
  habitKey: string,
  forDate: string,
  value?: number,
): Promise<LogOutcome> {
  const db = await database();
  const settings = await readSettings(db);
  if (!settings) return { synced: false, error: NOT_SET_UP };

  const profile = await readProfile(db);
  if (!profile) return { synced: false, error: NOT_SYNCED };

  const now = Date.now();
  const occurredAt = toInstant(forDate, '12:00', profile.timezone);

  // A day that has not happened cannot have been filled, and this is the one
  // limit the envelope does not waive.
  if (occurredAt > now) {
    return { synced: false, error: 'That day has not happened yet.' };
  }

  const queue = buildQueue(buildApi(settings), new SqliteQueueStorage(db));
  const result = await queue.tap({
    habit_key: habitKey,
    source: 'manual',
    ...(value === undefined ? {} : { value }),
    occurred_at: occurredAt,
    correction: { for_date: forDate, entered_at: new Date(now).toISOString() },
  });

  if (result.status !== 'rejected') {
    await recordLocalEvent(db, {
      clientEventId: result.client_event_id,
      habitKey,
      source: 'manual',
      occurredAt,
      value: value ?? (await stepValueOf(db, habitKey, occurredAt)),
    });

    // Guarded, and this is the case the guard was written for: correcting a
    // past day drags a whole rebuild behind it and cannot move a nudge about
    // today. Correcting *today* from the day screen can, and does.
    await replanReminders(db, occurredAt);
  }

  if (result.status === 'synced') return { synced: true, message: result.response.message };
  if (result.status === 'rejected') return { synced: false, error: result.reason };
  return { synced: false };
}
