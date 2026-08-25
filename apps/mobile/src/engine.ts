/**
 * The day, computed here.
 *
 * This is the inversion. Until now every number on the dashboard came from
 * `getToday()` on the server, which is why a sleeping laptop produced eighteen
 * hours of Sunday's totals under Monday's date. The same answer is built here,
 * from the tables `snapshot.ts` fills, and returned in the **same
 * `TodayResponse` shape** — so no screen changes and the two can be compared
 * against each other while the switch is being trusted.
 *
 * ---
 *
 * One decision separates this from the server's version, and it is the reason
 * the rest of the plan gets cheap.
 *
 * **The server mutates windows as taps arrive. This rebuilds them from the log.**
 *
 * On the server a tap runs `applyEvent` and writes the resulting window state;
 * the row is the accumulated history of every tap that touched it. Here a day is
 * derived: generate the windows from the schedule, replay that day's events
 * through the same `applyEvent`, close what has expired. Deterministic, and the
 * same code path whether the day is today or last Tuesday.
 *
 * What that buys:
 *
 *  - **Editing history is free.** Adding or undoing an entry on a past day is
 *    just a different log; rebuilding that day is the whole of the update. No
 *    incremental correction, no drift between what was stored and what the
 *    events say.
 *  - **There is no ingest path to keep in step.** A tap appends to the log and
 *    rebuilds the day. One way in, one way to be right.
 *  - **A bug in the engine is repaired by rebuilding**, not by migrating rows
 *    that were computed wrongly.
 *
 * What it costs: replaying a day, which is a handful of events through pure
 * functions. Nothing measurable.
 */

import type { Habit, HabitWindow, LocalDate, WindowPlan, WindowStatus } from '@nfc-tags/core';
import {
  addDays,
  appliesOnDate,
  applyEvent,
  buildProgressMessage,
  buildQuotaMessage,
  computeProgress,
  computeQuotaPace,
  generateWindows,
  isCurrentPeriod,
  previousWindowDate,
  resolveLocalDate,
  toInstant,
  windowDateFor,
} from '@nfc-tags/core';
import type {
  EventEntry,
  HabitPlan,
  TodayHabit,
  TodayResponse,
  TodayWindow,
} from '@nfc-tags/schemas';
import { WINDOWS_TABLE } from './migrations';
import type { Profile, StoredHabit } from './snapshot';
import { readEvents, readHabits, readProfile } from './snapshot';
import type { SqlDatabase } from './sql';
import type { StoredVersion } from './versions';
import { planAt, readVersions } from './versions';

/**
 * How long a window stays open past its deadline before it counts as missed.
 *
 * The same three hours the server uses, and for the same reason: a reminder only
 * fires for a `pending` window, so closing one the instant it expired would kill
 * its own "shortly after" nudge. Kept identical so the two answers match while
 * both exist.
 */
const CLOSE_GRACE_MS = 3 * 60 * 60 * 1000;

/** How far past a day's own bounds to look for events belonging to it. */
const EVENT_SEARCH_SLACK_MS = 48 * 60 * 60 * 1000;

/** Streaks look no further back than this, as on the server. */
const LOOKBACK_DAYS = 400;

/**
 * The day, or null when there is nothing to compute it from.
 *
 * Null means no snapshot has ever been imported — a fresh install that has not
 * reached the server yet. It is not an error and not an empty day; the caller
 * has to be able to tell "you have no habits" from "I do not know yet".
 */
export async function computeToday(db: SqlDatabase, now: number): Promise<TodayResponse | null> {
  const profile = await readProfile(db);
  if (profile === null) return null;

  return computeDay(db, resolveLocalDate(now, profile.timezone, profile.dayStart), now);
}

/**
 * Any day, in the same shape as today.
 *
 * Today is not a special case — it is the day whose windows are still open. That
 * makes history nearly free: the same generate-replay-close pass, pointed at a
 * different date, and every screen that can draw today can draw last Tuesday.
 */
export async function computeDay(
  db: SqlDatabase,
  localDate: LocalDate,
  now: number,
): Promise<TodayResponse | null> {
  const profile = await readProfile(db);
  if (profile === null) return null;

  const stored = (await readHabits(db)).filter(
    (habit) => habit.archivedAt === null && habit.definition.active !== false,
  );

  const habits: TodayHabit[] = [];
  for (const entry of stored) {
    habits.push(await describeHabit(db, profile, entry, localDate, now));
  }

  return {
    local_date: localDate,
    timezone: profile.timezone,
    day_start: profile.dayStart,
    habits,
  };
}

async function describeHabit(
  db: SqlDatabase,
  profile: Profile,
  stored: StoredHabit,
  localDate: LocalDate,
  now: number,
): Promise<TodayHabit> {
  // Read once and threaded through everything below. A habit has a handful of
  // versions and this function fans out into a streak walk of up to four hundred
  // days; a lookup per date would be hundreds of queries, and the cost is what
  // would tempt the next person to hoist the resolution back out of the loop.
  const versions = await readVersions(db, stored.key);
  const habit = toCoreHabit(stored, planAt(versions, localDate));

  // No plan covering this date. Nothing can be said about the day that would not
  // be invented, so nothing is said.
  if (habit === null) return unplanned(stored, localDate);

  const windows = await rebuildDay(db, profile, stored, localDate, now, versions);

  const progress = computeProgress({
    habit,
    windows,
    now,
    // What was recorded, not what the plan could absorb: a sixth serving against
    // a five-serving goal has nowhere to land in the windows but still happened.
    loggedTotal: await loggedTotal(db, profile, stored, localDate, windows, versions),
  });

  const current = windows.find((window) => isCurrentPeriod(habit, window, localDate));
  const pace =
    habit.schedule.kind === 'quota' && current
      ? computeQuotaPace({ habit, window: current, today: localDate })
      : null;

  const message =
    pace && habit.schedule.kind === 'quota'
      ? buildQuotaMessage({ pace, period: habit.schedule.period })
      : buildProgressMessage({ progress });

  // The window to act on: the one open now, else the earliest still owed.
  const actionable =
    windows.find((window) => window.status === 'pending' && window.due_at > now) ??
    windows.find((window) => window.status === 'pending');

  return {
    habit: {
      key: stored.key,
      name: stored.definition.name,
      type: stored.definition.type,
      ...(stored.definition.icon ? { icon: stored.definition.icon } : {}),
      ...(stored.definition.color ? { color: stored.definition.color } : {}),
    },
    progress: {
      done: progress.done,
      target: progress.target,
      unit: progress.unit,
      behind_by: progress.behind_by,
      remaining: progress.remaining,
      next_due_at:
        progress.next_due_at === null ? null : new Date(progress.next_due_at).toISOString(),
      windows_satisfied: progress.windows_satisfied,
      windows_total: progress.windows_total,
    },
    message,
    current_window_id: actionable?.id ?? null,
    streak_days: await computeStreak(db, profile, stored, localDate, now, versions),
    windows: windows.map(toPayload),
  };
}

/**
 * A habit with no plan covering the date being asked about.
 *
 * Should be unreachable — every habit is given a first version on a sentinel
 * date that no real date can precede. It is here rather than as a throw because
 * one unreadable version must not take the whole dashboard down with it, and
 * because an empty day is legible on screen in a way an exception is not.
 */
function unplanned(stored: StoredHabit, localDate: LocalDate): TodayHabit {
  return {
    habit: {
      key: stored.key,
      name: stored.definition.name,
      type: stored.definition.type,
      ...(stored.definition.icon ? { icon: stored.definition.icon } : {}),
      ...(stored.definition.color ? { color: stored.definition.color } : {}),
    },
    progress: {
      done: 0,
      target: null,
      unit: null,
      behind_by: 0,
      remaining: null,
      next_due_at: null,
      windows_satisfied: 0,
      windows_total: 0,
    },
    message: `No plan on record for ${localDate}.`,
    current_window_id: null,
    streak_days: 0,
    windows: [],
  };
}

/**
 * The day's entries for one habit, as things that can be taken back.
 *
 * Read from the local log, not from the server, and that is the whole point.
 * `/v1/events` was the source until now, which was right while the server was
 * the truth — but a tap counts here the instant it is captured, so a tap that
 * has not drained yet was appearing in the totals and *missing from the list you
 * undo it from*. It could be seen and not removed, which is the worst pairing
 * available: the escape hatch closes exactly when the entry is newest and most
 * likely to be the mistake.
 */
export async function listEntries(
  db: SqlDatabase,
  habitKey: string,
  now: number,
  /** The day to list. Defaults to the one happening now. */
  on?: LocalDate,
): Promise<EventEntry[] | null> {
  const profile = await readProfile(db);
  if (profile === null) return null;

  const stored = (await readHabits(db)).find((habit) => habit.key === habitKey);
  if (!stored) return [];

  const localDate = on ?? resolveLocalDate(now, profile.timezone, profile.dayStart);
  const from = toInstant(localDate, profile.dayStart, profile.timezone);
  const to = toInstant(addDays(localDate, 1), profile.dayStart, profile.timezone);

  const events = await readEvents(db, habitKey, from, to);
  // The unit of the day being listed, not the current one. It looks like
  // presentation and is not: 2500 recorded under `ml` and rendered under a later
  // `L` reads as "2500 L". Right by accident today, because this screen only
  // answers for today — and wrong the moment it answers for a past day, which is
  // what phase D opens.
  const versions = await readVersions(db, habitKey);
  const unit = planAt(versions, localDate)?.unit ?? null;

  return (
    events
      .map((event) => ({
        client_event_id: event.clientEventId,
        habit_key: habitKey,
        habit_name: stored.definition.name,
        value: event.value,
        unit,
        occurred_at: new Date(event.occurredAt).toISOString(),
        source: event.source as EventEntry['source'],
        // Not kept locally: the spool carries a tag id but the log stores what
        // the tap *meant*, and nothing on this screen distinguishes two stickers
        // of the same habit. Worth adding the day something does.
        tag_id: null,
        // Voided entries stay on the list, struck through. Hiding them would
        // make this the only place in the app that erases evidence.
        voided: event.voidedAt !== null,
        corrected_for: null,
        entered_at: null,
      }))
      // Most recent first: the entry most likely to be a mistake is the last one.
      .sort((a, b) => Date.parse(b.occurred_at) - Date.parse(a.occurred_at))
  );
}

/**
 * Generate, replay, close — and persist the result.
 *
 * Persisted rather than kept in memory because the streak walk and, later, the
 * calendar both read whole ranges of days, and re-deriving a year of them on
 * every read is the one thing in this model that would actually cost something.
 */
export async function rebuildDay(
  db: SqlDatabase,
  profile: Profile,
  stored: StoredHabit,
  localDate: LocalDate,
  now: number,
  supplied?: StoredVersion[],
): Promise<HabitWindow[]> {
  const windows = await projectDay(db, profile, stored, localDate, now, supplied);
  await persist(db, stored.key, windows);
  return windows;
}

/**
 * The same day, worked out and handed back without being written down.
 *
 * The split exists for readers that must not author what they report. A grid
 * over a range asks about days nobody has opened, and `closeIfExpired` settles
 * an expired window as `missed` — so a read that persisted would record a
 * failure for every day the phone was merely asleep, at the moment somebody
 * scrolled past it. `grid.ts` states the case at length.
 *
 * It is one function rather than two implementations because the alternative is
 * two opinions about what a day was, which is the failure this whole project is
 * unwinding. Everything about how a day is decided lives here; `rebuildDay`
 * adds only the write.
 *
 * The one thing a caller gives up by coming through here is the cache: nothing
 * it computes is kept, so a screen that asks repeatedly pays repeatedly. That is
 * the right trade for a reader and the wrong one for the app's own hot path,
 * which is why `computeDay` still goes through `rebuildDay`.
 */
export async function projectDay(
  db: SqlDatabase,
  profile: Profile,
  stored: StoredHabit,
  localDate: LocalDate,
  now: number,
  supplied?: StoredVersion[],
): Promise<HabitWindow[]> {
  const versions = supplied ?? (await readVersions(db, stored.key));

  // Resolved on `localDate`, not on the window date, and that order is forced:
  // `windowDateFor` needs a schedule to know which date owns the plan, and
  // picking a schedule needs a date. The day being asked about is the only one
  // available before the question is answered.
  //
  // The case this leaves rough is a version boundary that also moves a quota's
  // period — then the day and the period could disagree about which version
  // owns them. Resolving by the day is the choice, because the day is what the
  // caller asked about and what a screen is titled with.
  const habit = toCoreHabit(stored, planAt(versions, localDate));
  if (habit === null) return [];

  const windowDate = windowDateFor(habit, localDate);

  // The plan for a day is frozen the first time that day is materialised.
  //
  // This is the answer to a hazard that arrives with editing. Windows are
  // generated from the habit's *current* configuration, and rebuilding is how
  // every edit is applied — so raising hydration from 2.5 L to 3 L and then
  // fixing a typo in last Tuesday would silently rebuild last Tuesday as a 3 L
  // day that was failed. The edit would rewrite how well you did.
  //
  // The obvious fix is versioned habit config with an `effective_from`, and it
  // is a large piece of machinery: a versions table, a lookup on every
  // generation, migrations on both sides. This gets the same guarantee from
  // something already present — **the stored window row is the version record.**
  // What the plan was on a past day is a historical fact, and it was written
  // down when the day happened.
  //
  // So a rebuild reuses the shape it finds and recomputes only the fill. Editing
  // an entry changes what happened; it cannot change what was being asked. The
  // day the goal itself needs to be editable *retroactively*, this becomes
  // insufficient and the versions table is the answer — but that is a feature
  // nobody has asked for, and this closes the hole today.
  const frozen = await storedWindows(db, stored, windowDate);

  // A habit has no history before it existed.
  //
  // This only bites once history is browsable, and then it bites hard: asking
  // for a day from before the habit was created would *generate* windows for it
  // — from today's configuration — and close every one as missed. Opening the
  // calendar would manufacture a past of failures that never happened, and
  // write it down.
  //
  // Only when there is nothing stored. A day that really was materialised keeps
  // whatever it holds, whatever the creation date says.
  if (frozen.length === 0 && windowDate < createdOn(stored, profile)) return [];

  const plans =
    frozen.length > 0
      ? frozen
      : generateWindows({
          habit,
          localDate,
          timezone: profile.timezone,
          dayStart: profile.dayStart,
          // Bounded by the window date, which is the day being generated — the
          // anchor has to precede what it is anchoring.
          ...(await lastCompletedDate(db, stored.key, windowDate)),
        });

  // An empty plan is a real answer: the habit does not apply on this date.
  if (plans.length === 0) return [];

  let windows: HabitWindow[] = plans.map((plan) => ({
    ...plan,
    // Deterministic rather than random. Rebuilding a day has to produce the same
    // identity for the same window, or every rebuild would churn the ids a
    // screen is keyed by and orphan the rows already stored for that date.
    id: `${stored.key}:${plan.local_date}:${plan.index}`,
    habit_id: stored.id,
    // Reset before the replay, always. The fill is derived from the log; keeping
    // the stored value here would double-count every event on every rebuild.
    filled_value: 0,
    status: 'pending',
  }));

  const range = instantRange(windows, profile, windowDate);
  const events = await readEvents(
    db,
    stored.key,
    range.from - EVENT_SEARCH_SLACK_MS,
    range.to + EVENT_SEARCH_SLACK_MS,
  );

  for (const event of events) {
    // A voided entry has been taken back; it stays in the log so the day can
    // show that it happened, and contributes nothing to the day's state.
    if (event.voidedAt !== null) continue;
    // Only what belongs to this window set. The query is deliberately generous
    // — an instant's local date depends on a timezone and a day boundary, which
    // SQL cannot express — so the exact match is made here.
    if (
      windowDateFor(
        habit,
        resolveLocalDate(event.occurredAt, profile.timezone, profile.dayStart),
      ) !== windowDate
    ) {
      continue;
    }

    const result = applyEvent({
      habit,
      windows,
      event: {
        client_event_id: event.clientEventId,
        source: event.source as never,
        occurred_at: event.occurredAt,
        value: event.value,
      },
      // Replaying is not logging: `now` here is the moment the event happened,
      // so a past day is rebuilt under the rules that applied to it rather than
      // being rejected as a stale backfill.
      now: event.occurredAt,
    });

    if (result.status === 'applied') windows = result.windows;
  }

  return windows.map((window) => closeIfExpired(window, habit, now));
}

/** A window whose moment has fully passed is settled, one way or the other. */
function closeIfExpired(window: HabitWindow, habit: Habit, now: number): HabitWindow {
  const status = settleStatus(window, habit, now);
  if (status === window.status) return window;

  return status === 'satisfied'
    ? { ...window, status, satisfied_at: window.due_at }
    : { ...window, status };
}

/**
 * What a window's status *is*, as opposed to what was last written down.
 *
 * The two differ, and the gap is a bug a screenshot found. A day materialised
 * before its windows closed is stored `pending`, and nothing re-closes it until
 * something asks about that day again — so a stored `pending` on a day long past
 * is not a promise, it is a stale row. Every path through the engine re-closes
 * as a matter of course; a reader that trusts the column does not, and drew a
 * month of a ceiling habit as a wall of misses.
 *
 * Exported so that reader can apply the same rule rather than its own. There is
 * one answer to "was this kept", and this is it.
 */
export function settleStatus(
  window: Pick<HabitWindow, 'status' | 'due_at' | 'expected_value' | 'filled_value'>,
  habit: Pick<Habit, 'type'>,
  now: number,
): WindowStatus {
  if (window.status !== 'pending') return window.status;
  if (window.due_at >= now - CLOSE_GRACE_MS) return 'pending';

  // A ceiling inverts the meaning of an unfilled window: ending the day under
  // the limit is the success. Closing it as missed would destroy the streak of
  // every habit someone is trying to reduce.
  const stayedUnderLimit =
    habit.type === 'limit' &&
    (window.expected_value === null || window.filled_value <= window.expected_value);

  return stayedUnderLimit ? 'satisfied' : 'missed';
}

async function persist(db: SqlDatabase, habitKey: string, windows: HabitWindow[]): Promise<void> {
  for (const window of windows) {
    await db.run(
      `INSERT INTO ${WINDOWS_TABLE}
         (id, habit_key, local_date, idx, opens_at, due_at, expected_value,
          filled_value, status, satisfied_at, reminders_sent)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
       ON CONFLICT(habit_key, local_date, idx) DO UPDATE SET
         opens_at       = excluded.opens_at,
         due_at         = excluded.due_at,
         expected_value = excluded.expected_value,
         filled_value   = excluded.filled_value,
         status         = excluded.status,
         satisfied_at   = excluded.satisfied_at`,
      [
        window.id,
        habitKey,
        window.local_date,
        window.index,
        window.opens_at,
        window.due_at,
        window.expected_value,
        window.filled_value,
        window.status,
        window.satisfied_at ?? null,
      ],
    );
  }
}

/**
 * Consecutive complete units ending with the one in progress.
 *
 * Derived on every read rather than stored — see docs/moving-the-engine.md §3.2.
 * The unit in progress never counts as a break: at 08:00 nothing is done yet,
 * and a counter that reads zero every morning teaches people to ignore it.
 */
async function computeStreak(
  db: SqlDatabase,
  profile: Profile,
  stored: StoredHabit,
  today: LocalDate,
  now: number,
  versions: StoredVersion[],
): Promise<number> {
  const earliest = addDays(today, -LOOKBACK_DAYS);

  const rows = await db.all<{ local_date: string; status: string }>(
    `SELECT local_date, status FROM ${WINDOWS_TABLE}
      WHERE habit_key = ? AND local_date >= ?`,
    [stored.key, earliest],
  );

  const recorded = new Map<LocalDate, string[]>();
  for (const row of rows) {
    const statuses = recorded.get(row.local_date);
    if (statuses) statuses.push(row.status);
    else recorded.set(row.local_date, [row.status]);
  }

  /**
   * What the stored rows can say about a date on their own, and `null` when they
   * cannot say anything.
   *
   * A date is finished only when every one of its windows is done, and `skipped`
   * counts as done: the escape hatch for travel and illness must not paint the
   * day red. `missed` is the other settled answer. What is left is a day with a
   * `pending` window and no rows at all, and neither is a verdict — it is a
   * question nobody has asked yet.
   */
  const onRecord = (date: LocalDate): boolean | null => {
    const statuses = recorded.get(date);
    if (statuses === undefined) return null;
    if (statuses.every((status) => status === 'satisfied' || status === 'skipped')) return true;
    if (statuses.includes('missed')) return false;
    return null;
  };

  /**
   * Whether the habit finished a date, materialising the day when the rows cannot
   * say.
   *
   * This is what stops a streak from being a function of which screens were
   * opened. Rows are written by computing a day and closed by the same pass, and
   * only today is ever computed — so yesterday keeps whatever it held when the app
   * was last open, which for a habit whose window closes in the evening is
   * `pending`. A fresh install has no rows at all. Both read as "not finished",
   * and the run broke at the first of them.
   *
   * A rebuild is the whole repair: it generates the day from the version that was
   * in effect, replays the log into it, and closes what expired — which is what
   * the server's sweep did on a tick, except demand-driven and bounded by the run
   * itself. It costs one pass per ambiguous date, once, because the rows it leaves
   * behind are settled and the next walk reads them straight off.
   */
  const finished = async (date: LocalDate): Promise<boolean> => {
    const known = onRecord(date);
    if (known !== null) return known;

    const windows = await rebuildDay(db, profile, stored, date, now, versions);

    // No windows at all is not a day that was finished. It means the habit had
    // nothing to do then and the walk has run past the beginning of its history,
    // so the run ends rather than being extended over dates nobody asked for.
    return (
      windows.length > 0 &&
      windows.every((window) => window.status === 'satisfied' || window.status === 'skipped')
    );
  };

  // Resolved per date, never hoisted, and this is the site that most looks like
  // it can be. The walk covers up to four hundred days, and one habit lifted out
  // of the loop would re-read the whole past under today's schedule: narrowing a
  // habit to Mondays and Wednesdays would silently delete every other day from
  // the streak it already earned. The version is what each of those days was
  // actually asked for.
  const habitOn = (date: LocalDate): Habit | null => toCoreHabit(stored, planAt(versions, date));

  const applies = (habit: Habit, date: LocalDate): boolean =>
    habit.schedule.kind === 'quota' || appliesOnDate(habit, date);

  const todayHabit = habitOn(today);
  if (todayHabit === null) return 0;

  // Today is read off the record and never rebuilt for this: it has just been
  // built by the pass that asked for the streak, and a `pending` window today is
  // pending rather than stale. The day in progress never counts as a break —
  // at 08:00 nothing is done yet, and a counter that reads zero every morning
  // teaches people to ignore it.
  const todayWindow = windowDateFor(todayHabit, today);
  let running = applies(todayHabit, todayWindow) && onRecord(todayWindow) === true ? 1 : 0;
  let cursor = previousWindowDate(todayHabit, today);

  // A unit the habit does not run on is neither a success nor a break, so it is
  // stepped over without ending the run.
  while (cursor >= earliest) {
    const habit = habitOn(cursor);
    // Below the earliest plan there is nothing to judge the day against, so the
    // run ends rather than being extended over dates nobody ever asked for.
    if (habit === null) break;

    if (applies(habit, cursor)) {
      if (!(await finished(cursor))) break;
      running += 1;
    }

    cursor = previousWindowDate(habit, cursor);
  }

  return running;
}

async function loggedTotal(
  db: SqlDatabase,
  profile: Profile,
  stored: StoredHabit,
  localDate: LocalDate,
  windows: HabitWindow[],
  versions: StoredVersion[],
): Promise<number> {
  const habit = toCoreHabit(stored, planAt(versions, localDate));
  if (habit === null) return 0;

  const windowDate = windowDateFor(habit, localDate);
  const range = instantRange(windows, profile, windowDate);

  const events = await readEvents(
    db,
    stored.key,
    range.from - EVENT_SEARCH_SLACK_MS,
    range.to + EVENT_SEARCH_SLACK_MS,
  );

  let total = 0;
  for (const event of events) {
    if (event.voidedAt !== null) continue;

    // Bucketed under the version of the *event's* own date, not of the day being
    // asked about. The query is deliberately generous — it reaches two days past
    // either end — so it can return entries governed by a different plan, and a
    // quota whose period moved between versions files them under a different
    // date than today's schedule would.
    const eventDate = resolveLocalDate(event.occurredAt, profile.timezone, profile.dayStart);
    const eventHabit = toCoreHabit(stored, planAt(versions, eventDate));
    if (eventHabit === null) continue;

    if (windowDateFor(eventHabit, eventDate) === windowDate) total += event.value;
  }

  return Math.round(total * 1e6) / 1e6;
}

/**
 * The instants a window set covers, or the local day when there are none — a
 * habit that does not apply, a date before it existed.
 */
function instantRange(
  windows: HabitWindow[],
  profile: Profile,
  windowDate: LocalDate,
): { from: number; to: number } {
  if (windows.length === 0) {
    return {
      from: toInstant(windowDate, profile.dayStart, profile.timezone),
      to: toInstant(addDays(windowDate, 1), profile.dayStart, profile.timezone),
    };
  }

  return {
    from: Math.min(...windows.map((window) => window.opens_at)),
    to: Math.max(...windows.map((window) => window.due_at)),
  };
}

/**
 * The plan already written down for a date, in the shape the generator produces.
 *
 * Only the *shape* — when each window opens, when it closes, and what it asked
 * for. The fill and the status are not read back: they are derived from the log
 * on every rebuild, and trusting the stored ones would make a rebuild
 * accumulate instead of recompute.
 */
async function storedWindows(
  db: SqlDatabase,
  stored: StoredHabit,
  windowDate: LocalDate,
): Promise<WindowPlan[]> {
  const rows = await db.all<{
    idx: number;
    local_date: string;
    opens_at: number;
    due_at: number;
    expected_value: number | null;
  }>(
    `SELECT idx, local_date, opens_at, due_at, expected_value
       FROM ${WINDOWS_TABLE}
      WHERE habit_key = ? AND local_date = ?
      ORDER BY idx`,
    [stored.key, windowDate],
  );

  return rows.map((row) => ({
    index: row.idx,
    local_date: row.local_date,
    opens_at: row.opens_at,
    due_at: row.due_at,
    expected_value: row.expected_value,
  }));
}

/** The logical date a habit came into existence, in the user's own day. */
function createdOn(stored: StoredHabit, profile: Profile): LocalDate {
  return resolveLocalDate(stored.createdAt, profile.timezone, profile.dayStart);
}

/**
 * Every day in `[from, to]`, as a rollup — enough to draw a calendar.
 *
 * Computed rather than fetched, like everything else now. It also settles a
 * distinction the server's `/v1/calendar` gets wrong: a day with no windows is
 * reported there as `none`, the same code it uses for "the habit does not run
 * today". Those are different facts. A daily hydration habit reported as *not
 * applicable* on a Thursday because the laptop was asleep is a lie in the data,
 * and the streak walk consumes it as a break.
 */
export interface DayRollup {
  localDate: LocalDate;
  /** Habits that ran that day. Zero means none applied, not none exist. */
  applicable: number;
  /** Of those, how many ended the day satisfied or deliberately skipped. */
  done: number;
  /** True when at least one habit had something recorded against it. */
  anyLogged: boolean;
}

export async function computeHistory(
  db: SqlDatabase,
  from: LocalDate,
  to: LocalDate,
  now: number,
): Promise<DayRollup[]> {
  const rollups: DayRollup[] = [];

  for (let date = from; date <= to; date = addDays(date, 1)) {
    const day = await computeDay(db, date, now);
    if (day === null) return [];

    const applicable = day.habits.filter((habit) => habit.windows.length > 0);

    rollups.push({
      localDate: date,
      applicable: applicable.length,
      done: applicable.filter((habit) =>
        habit.windows.every(
          (window) => window.status === 'satisfied' || window.status === 'skipped',
        ),
      ).length,
      anyLogged: applicable.some((habit) => habit.progress.done > 0),
    });
  }

  return rollups;
}

/**
 * The anchor a `periodic` schedule counts its interval from: the last
 * completion *before* the day being generated.
 *
 * The bound is the whole of it. Without `local_date < ?` this returned the
 * globally latest satisfied date, which for every day but the most recent is a
 * date in the future — so generating a past day anchored its interval on a
 * completion that had not happened yet. `generateWindows` now refuses a future
 * anchor outright, but refusing it only turns the day into "never completed";
 * the *right* answer needs the completion that actually precedes it, and only
 * the query knows which one that is.
 *
 * Strictly before, never on. A day that was itself completed must still generate
 * the window that completion lives in, or materialising it would erase it.
 */
async function lastCompletedDate(
  db: SqlDatabase,
  habitKey: string,
  before: LocalDate,
): Promise<{ lastCompletedDate?: LocalDate }> {
  const rows = await db.all<{ local_date: string }>(
    `SELECT local_date FROM ${WINDOWS_TABLE}
      WHERE habit_key = ? AND status = 'satisfied' AND local_date < ?
      ORDER BY local_date DESC LIMIT 1`,
    [habitKey, before],
  );

  const found = rows[0]?.local_date;
  return found === undefined ? {} : { lastCompletedDate: found };
}

/**
 * The habit as of a date, which is the definition with that date's plan laid
 * over it.
 *
 * An overlay rather than a replacement, because the two halves answer different
 * questions. What the habit *asked for* belongs to a date — asking for 2 L from
 * Tuesday is a statement about Tuesday onward. What the habit *is* does not: a
 * rename applies retroactively, because it is the same habit, and a history that
 * shows "Water" until July and "Hydration" after it is asserting there were two.
 * Same for `dedupe_seconds` and `backfill_hours`, which are policies about now
 * rather than facts about a day, and for `type`, which cannot change at all.
 *
 * A null plan means the habit has no version covering that date, which
 * `ensureBackfilled` exists to make impossible. Falling back to the definition
 * would be applying today's goal to the past — the exact fiction versioning
 * removes — so it is a bug rather than a state to absorb, and it fails visibly:
 * the day comes back empty rather than confidently wrong.
 */
export function toCoreHabit(stored: StoredHabit, plan: HabitPlan | null): Habit | null {
  if (plan === null) return null;

  const definition = stored.definition;
  return {
    id: stored.id,
    key: stored.key,
    type: definition.type,
    schedule: plan.schedule,
    unit: plan.unit ?? null,
    target_value: plan.target_value ?? null,
    step_value: plan.step_value ?? null,
    ...(definition.reminders ? { reminders: definition.reminders } : {}),
    dedupe_seconds: definition.dedupe_seconds,
    backfill_hours: definition.backfill_hours,
    ...(plan.days_of_week ? { days_of_week: plan.days_of_week } : {}),
    active: definition.active,
  };
}

function toPayload(window: HabitWindow): TodayWindow {
  return {
    id: window.id,
    index: window.index,
    opens_at: new Date(window.opens_at).toISOString(),
    due_at: new Date(window.due_at).toISOString(),
    expected_value: window.expected_value,
    filled_value: window.filled_value,
    status: window.status,
  };
}

/**
 * Windows a reminder may attach to. Empty for any day but the one happening now.
 *
 * The function editing-a-past-day §5 requires this module to export, and it is
 * here *before* the hazard it prevents rather than after. The hazard: `rebuildDay`
 * is where the windows are, so phase 3 would naturally put the scheduling call
 * inside it — and then correcting an entry on a day in July would schedule
 * July's reminders, every one of them already in the past, all firing at once.
 *
 * So `rebuildDay` never gains a scheduler argument, `persist` stays private, and
 * anything that wants to schedule has to come through here and be told which day
 * it is allowed to care about.
 *
 * Keyed on the date rather than on "was this a rebuild", which also gets the
 * legitimate case right for free: voiding a duplicate logged this morning
 * re-opens a window whose reminder *should* fire again.
 */
export function schedulableWindows(day: TodayResponse, today: LocalDate): TodayWindow[] {
  if (day.local_date !== today) return [];

  return day.habits.flatMap((entry) =>
    entry.windows.filter((window) => window.status === 'pending'),
  );
}
