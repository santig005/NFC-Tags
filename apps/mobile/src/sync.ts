/**
 * Everything that has to be true for a tap to reach the server, assembled once.
 *
 * The interesting decisions are all upstream of here — `packages/client` owns
 * retries, backoff and idempotency, `ingest.ts` owns the file-to-row handover,
 * `queueStorage.ts` owns durability. This module is the wiring, and it is worth
 * keeping boring.
 *
 * One thing it does decide: **ingest before draining, always.** A tap captured
 * thirty seconds ago is still a file on disk, and a drain that ran first would
 * report "nothing to send" while a tap sat next to it unnoticed.
 */

import type { FetchLike } from '@nfc-tags/client';
import { ApiClient, EventQueue } from '@nfc-tags/client';
import { isBouncedRead, resolveLocalDate } from '@nfc-tags/core';
import type { CreateHabitRequestInput } from '@nfc-tags/schemas';
import * as SQLite from 'expo-sqlite';
import { resolveBinding } from './bindings';
import { mirrorRecent } from './healthSync';
import type { IngestResult, LocalRecorder, SpoolEntry } from './ingest';
import { ingestSpool } from './ingest';
import { fetchTags, writeLocalLabels } from './labels';
import { HABITS_TABLE, migrate } from './migrations';
import { SqliteQueueStorage } from './queueStorage';
import type { ReminderRefresh } from './reminders';
import { couldChangeToday, refreshReminders } from './reminders';
import type { Settings } from './settings';
import { readSettings } from './settings';
import type { ImportResult } from './snapshot';
import {
  importSnapshot,
  readHabits,
  readProfile,
  recentEventsFor,
  recordLocalEvent,
  repairBouncedReads,
} from './snapshot';
import { labelSink, spoolSource } from './spool';
import type { SqlDatabase } from './sql';
import { fromExpoSqlite } from './sql';
import { clearPendingPush, listTags, mergeServerTags, pendingTags } from './tags';
import { traced } from './trace';
import { ensureBackfilled, versionOn } from './versions';

const DATABASE = 'nfc-tags.db';

/** Sent entries older than this are dropped; rejected ones are kept forever. */
const PRUNE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

let handle: SqlDatabase | null = null;
let opening: Promise<SqlDatabase> | null = null;

/**
 * Opens the database once and migrates it.
 *
 * Cached because every screen wants it and opening SQLite twice in one process
 * is how you get two connections disagreeing about a write. If multiple callers
 * arrive before the first completes, they all await the same in-flight promise
 * instead of each starting its own open — preventing a race that could split
 * writes across two connections.
 */
export async function database(): Promise<SqlDatabase> {
  if (handle) return handle;
  if (opening) return opening;

  opening = (async () => {
    const opened = await traced('db: open', () => SQLite.openDatabaseAsync(DATABASE));
    // WAL is what lets a read for the pending count happen while a drain is
    // writing, instead of one of them getting SQLITE_BUSY.
    await opened.execAsync('PRAGMA journal_mode = WAL');

    const db = fromExpoSqlite(opened);
    await traced('db: migrate', () => migrate(db));
    // Immediately after the schema, and outside it on purpose: the migration
    // that creates `habit_versions` runs before any habit exists on a fresh
    // install, so the first version cannot be minted there. This covers the
    // phone that upgrades holding habits; `importSnapshot` covers the rest.
    await traced('db: backfill versions', () => ensureBackfilled(db, Date.now()));
    // Bounced reads recorded before the ingest path knew to refuse them. Safe to
    // run always: an already-voided row is skipped and no new ones can appear.
    await traced('db: repair bounced reads', () => repairBouncedReads(db, Date.now()));

    handle = db;
    return db;
  })();

  try {
    return await opening;
  } finally {
    opening = null;
  }
}

export interface SyncOutcome {
  ingest: IngestResult;
  sent: number;
  rejected: number;
  /** Still queued after this run — offline, or waiting out a backoff. */
  remaining: number;
  /** The server's own sentences, ready to display verbatim. */
  messages: string[];
  /** How many stickers the tap can now name. Absent when the refresh failed. */
  labelled?: number;
  /** Habit writes this run delivered. Absent when there were none to send. */
  habitsPushed?: number;
  /** Sticker bindings this run delivered. Absent when there were none. */
  tagsPushed?: number;
  /** Entries this run put back after the device had stopped retrying them. */
  resumed?: number;
  /**
   * Entries this device stopped retrying and has not managed to send.
   *
   * Surfaced rather than counted silently: these are real taps that the server
   * has never heard, and the whole reason they used to be lost is that nothing
   * said they existed.
   */
  stalled: number;
  /**
   * What the local copy of the engine's inputs took on this run. Absent when the
   * server could not be asked, which is not yet a failure — nothing on screen
   * reads these tables until the day is computed from them.
   */
  snapshot?: ImportResult;
  /**
   * Alarms registered with the system for the rest of today.
   *
   * Present on every run, including one with no server configured — a local
   * reminder is the one thing here that never needed anybody else.
   */
  reminders: ReminderRefresh;
  /** Set when the run could not even start. Never thrown: offline is normal. */
  error?: string;
  /** Retries a person's button brought forward past their backoff. */
  hurried?: number;
  /** Entries offered to Health Connect this run, of the last two days. */
  mirrored?: number;
  /**
   * When the queue will try again on its own, when that is still ahead.
   *
   * Its absence is what makes `stalledBecause` a report on *this* run. Present,
   * it says the entries were not attempted at all and the error beside it is
   * history.
   */
  retryAt?: number;
  /**
   * Why the queue is not moving, taken from the entry itself.
   *
   * Without this a failed drain renders as "1 tap waiting" and nothing else,
   * which is indistinguishable from a tap that simply has not been tried yet —
   * and that is exactly how a release build unable to speak cleartext looks.
   */
  stalledBecause?: string;
}

/** Why a sync is running, which decides whether a backoff is honoured. */
export interface SyncRequest {
  /** True only when a person pressed something. Never for a timer or a resume. */
  asked?: boolean;
}

/**
 * Ingests the spool and sends what is due.
 *
 * Safe to call on any signal — app foregrounded, a button, later a `WorkManager`
 * job — because both halves are idempotent and self-limiting.
 */
export async function syncNow(options: SyncRequest = {}): Promise<SyncOutcome> {
  const db = await database();
  const storage = new SqliteQueueStorage(db);

  // Ingestion first, and it runs even with no settings: capturing a tap into
  // durable storage must never depend on knowing where the server is. The same
  // is true of counting it — the recorder reads bindings this phone already
  // holds and needs no network at all.
  const ingest = await traced('sync: ingest spool', () =>
    ingestSpool(spoolSource(), storage, localRecorder(db)),
  );

  const settings = await readSettings(db);
  if (!settings) {
    return {
      ingest,
      sent: 0,
      rejected: 0,
      remaining: await storage.pendingCount(),
      messages: [],
      stalled: 0,
      // Both before the early return, deliberately. Reminders and tap names are
      // computed from what this phone already holds, so an unconfigured server
      // is no reason to stop nudging or to start saying "Tap recorded" — and
      // this is the state the app is heading towards permanently.
      ...(await labelCount(db)),
      reminders: await planAlarms(db),
      error: 'Not set up yet — enter the server address and a device token.',
    };
  }

  const api = buildApi(settings);
  const queue = buildQueue(api, storage);

  // Habits first, always, and the drain holds back whatever did not land.
  //
  // Decision 7. An event referring to a habit the server has never heard of
  // comes back 422, and the queue treats a 422 as permanent — so a habit created
  // offline would lose every entry logged against it before the habit itself
  // arrived, silently and for good. Ordering the two is the whole fix; holding
  // back is what covers the case where the sweep itself could not reach the
  // server.
  //
  // The alternative — only allowing habit edits while online — was rejected in
  // the design: it makes the phone stop being the writer exactly when the laptop
  // is asleep, which is this system's normal state.
  // A sync is somebody or something saying "try now", which is exactly the
  // reason to think a stalled entry's outage is over. Cheap when there are none,
  // and the only thing that ever moves them.
  const resumed = await traced('sync: resume stalled', () => queue.resume());

  // And, when a person asked for this, every retry a backoff is still holding.
  // The ladder is a guess about a server that was not answering; a finger on a
  // button is better information than the guess. An automatic run leaves it
  // alone — see `retryNow`.
  const hurried = options.asked
    ? await traced('sync: bring retries forward', () => queue.retryNow())
    : 0;

  const habits = await traced('sync: push habits', () => pushHabits(db, api));
  // Stickers next, and for the same reason in the same order. An event addressed
  // by `tag_id` the server cannot resolve comes back `unbound`, which this queue
  // treats as permanent — so a sticker minted on this phone would log correctly
  // here and be refused forever on the way out, silently. Binding needs the
  // habit to exist first, which is why it follows the habit sweep rather than
  // running beside it.
  const tags = await traced('sync: push tags', () => pushTags(db, api, habits.holding));
  const result = await traced('sync: drain queue', () =>
    queue.drain({ hold: habits.holding, holdTags: tags.holding }),
  );
  await traced('sync: prune queue', () => queue.prune(PRUNE_AFTER_MS));

  // After the drain, not before: delivering taps is what this is for, and a tag
  // list is never worth delaying one for. It cannot throw, so it cannot cost the
  // drain anything either.
  // One request, two consumers: names for the tap's toast, bindings so the
  // engine can attribute the tap it just captured. Both are guarded — neither is
  // worth turning a successful drain into a failed sync.
  const fetched = await fetchTags(api);
  if (fetched !== null) {
    try {
      // A merge rather than a replace. This used to delete every row and write
      // the server's answer back over it, which is right for a cache and would
      // delete a sticker minted on this phone the first time a sync succeeded —
      // hours after the chip went onto a bottle. See `tags.ts`.
      await mergeServerTags(db, fetched, Date.now());
    } catch {
      // Nothing to recover: the local rows are the ones that matter, and the
      // names below are written from them either way.
    }
  }

  // After the merge and regardless of it. The names come from this device now,
  // so a sleeping laptop is no reason for a tap to say "Tap recorded" — which is
  // exactly what it said for every sticker written on the phone, because this
  // used to be fed from the server's tag list.
  const labelled = await refreshTapLabels(db);

  // Re-offers the last two days to Health Connect. Not a retry queue: the same
  // entries, deduplicated by the key that wrote them, so a permission granted
  // this morning back-fills yesterday and nothing is ever written twice.
  const mirrored = await traced('sync: mirror to health', () =>
    mirrorRecent(db, Date.now()).catch(() => ({ written: 0, unconvertible: 0, blocked: null })),
  );

  const snapshot = await traced('sync: import snapshot', () => pullSnapshot(db, api));

  // Last, because the plan is computed from the day and the day just changed:
  // an import that filled a window has to be able to retire the nudge about it.
  const reminders = await planAlarms(db);

  return {
    ingest,
    reminders,
    sent: result.sent,
    rejected: result.rejected,
    remaining: result.remaining,
    messages: result.responses.map((response) => response.message),
    ...(habits.pushed === 0 ? {} : { habitsPushed: habits.pushed }),
    ...(tags.pushed === 0 ? {} : { tagsPushed: tags.pushed }),
    ...(resumed === 0 ? {} : { resumed }),
    ...(hurried === 0 ? {} : { hurried }),
    ...(mirrored.written === 0 ? {} : { mirrored: mirrored.written }),
    stalled: await queue.stalledCount(),
    ...(labelled === null ? {} : { labelled }),
    ...(snapshot === undefined ? {} : { snapshot }),
    ...(await stallReason(storage, result.sent, Date.now())),
  };
}

/**
 * Registers today's alarms, and never lets that cost a sync.
 *
 * Notifications are a permission that can be refused and a platform that can
 * fail, and neither is a reason for a tap not to reach the server. A refresh
 * that throws is reported as having done nothing and tried again on the next
 * run, which happens on every foreground.
 *
 * The adapter is reached through a dynamic import, and that is deliberate.
 * `notifications.ts` pulls in `react-native`, which reads Metro-only globals at
 * module scope — importing it at the top of this file would mean every test
 * that so much as loads `sync.ts` needs a bundler to exist. Nothing else here
 * touches the platform, so nothing else here should have to.
 */
/**
 * Re-registers today's alarms after a write, which is the other half of §2.1.
 *
 * A plan is only true of the day it was computed from. Refreshing on sync alone
 * leaves the hours between: drink the water at 15:00, leave the app alone, and
 * the 16:00 nudge still fires — which is the failure the whole product exists to
 * avoid, arriving from the feature meant to prevent it.
 *
 * `touchedAt` is what keeps this from firing pointlessly. A change to a day that
 * has already ended cannot move a nudge about today — not because it is cheap or
 * expensive, but because it is logically impossible. It is the same rule
 * `schedulableWindows` already enforces, read one step earlier.
 *
 * An instant rather than a local date, because both callers that need the guard
 * already hold one, and resolving it here keeps the day boundary in the single
 * place that owns it.
 */
export async function replanReminders(
  db: SqlDatabase,
  touchedAt?: number,
): Promise<ReminderRefresh> {
  const idle = { scheduled: 0, cancelled: 0, unchanged: 0 };

  if (touchedAt !== undefined) {
    const profile = await readProfile(db);
    // No profile means no day boundary to resolve against, and therefore no
    // plan to make either — planAlarms would answer empty anyway.
    if (profile === null) return idle;
    if (!couldChangeToday(profile, touchedAt, Date.now())) return idle;
  }

  return planAlarms(db);
}

async function planAlarms(db: SqlDatabase): Promise<ReminderRefresh> {
  try {
    const { expoScheduler } = await import('./notifications');
    return await traced('sync: plan reminders', () =>
      refreshReminders(db, expoScheduler(), Date.now()),
    );
  } catch {
    return { scheduled: 0, cancelled: 0, unchanged: 0 };
  }
}

export interface HabitPushResult {
  /** Habits the server now has that it did not before. */
  pushed: number;
  /** Keys whose write did not land, so their entries must wait. */
  holding: ReadonlySet<string>;
}

/**
 * Sends every habit this device has written and the server has not seen.
 *
 * `PATCH` rather than `POST` when the server already knows the key, and the
 * distinction is made by asking rather than by remembering: a phone cannot know
 * whether a habit it holds was created here or arrived in a snapshot, and
 * guessing wrong turns a rename into a 409.
 *
 * Failure is not an error. Being offline is this system's normal state, so a
 * habit that cannot be pushed keeps its flag, keeps its entries queued behind
 * it, and goes again on the next sync.
 */
async function pushHabits(db: SqlDatabase, api: ApiClient): Promise<HabitPushResult> {
  const rows = await db.all<{ key: string; definition: string; archived_at: number | null }>(
    `SELECT key, definition, archived_at FROM ${HABITS_TABLE} WHERE pending_push = 1`,
  );
  if (rows.length === 0) return { pushed: 0, holding: new Set() };

  let known: Set<string>;
  try {
    known = new Set((await api.habits()).habits.map((habit) => habit.key));
  } catch {
    // The server could not even be asked, so nothing can be pushed and
    // everything waits. Holding every pending key is the point: their entries
    // must not go out ahead of them.
    return { pushed: 0, holding: new Set(rows.map((row) => row.key)) };
  }

  const holding = new Set<string>();
  let pushed = 0;

  for (const row of rows) {
    try {
      const definition = JSON.parse(row.definition) as CreateHabitRequestInput;

      if (known.has(row.key)) await api.updateHabit(row.key, definition);
      else await api.createHabit(definition);

      if (row.archived_at !== null) await api.archiveHabit(row.key);

      await db.run(`UPDATE ${HABITS_TABLE} SET pending_push = 0 WHERE key = ?`, [row.key]);
      pushed += 1;
    } catch {
      holding.add(row.key);
    }
  }

  return { pushed, holding };
}

/**
 * Refreshes the `tag id → name` file the tap's confirmation reads.
 *
 * Cheap — a handful of rows and one small write — and called from every point a
 * sticker can change meaning, because the alternative is a notification naming
 * the habit a chip used to log.
 */
export async function refreshTapLabels(db: SqlDatabase): Promise<number | null> {
  try {
    const habits = await readHabits(db);
    return await writeLocalLabels(
      await listTags(db),
      habits.map((habit) => ({ key: habit.key, name: habit.definition.name })),
      labelSink(),
    );
  } catch {
    return null;
  }
}

/** The same refresh, shaped for spreading into a `SyncOutcome`. */
async function labelCount(db: SqlDatabase): Promise<{ labelled?: number }> {
  const labelled = await refreshTapLabels(db);
  return labelled === null ? {} : { labelled };
}

export interface TagPushResult {
  pushed: number;
  /** Tag ids whose binding did not land, so their taps must wait. */
  holding: ReadonlySet<string>;
}

/**
 * Sends every sticker this device has bound and the server has not seen.
 *
 * The mirror of `pushHabits`, and it exists for exactly one reason: the server
 * answers `unbound` for a tag it does not know, and `unbound` is permanent. A
 * sticker minted here, written to a chip and tapped before the laptop next woke
 * would produce a tap that counts on the phone and is refused forever on the
 * way out — with nothing on any screen saying so.
 *
 * `POST /v1/tags/:id/bind` rather than `POST /v1/tags`, because the id is minted
 * here now: the chip already carries it, so a server-minted id would be a
 * different sticker. The endpoint creates the tag row when it has never seen the
 * id, which is the case it was already written for — an id can arrive from a
 * sticker written by hand.
 *
 * A habit that did not land holds its stickers back too. Binding names a habit
 * key, so a binding sent ahead of its habit is a 404 that would clear no flag
 * and simply be retried; holding is cheaper and says why.
 */
async function pushTags(
  db: SqlDatabase,
  api: ApiClient,
  heldHabits: ReadonlySet<string>,
): Promise<TagPushResult> {
  const pending = await pendingTags(db);
  if (pending.length === 0) return { pushed: 0, holding: new Set() };

  const holding = new Set<string>();
  let pushed = 0;

  for (const tag of pending) {
    if (heldHabits.has(tag.habitKey)) {
      holding.add(tag.tagId);
      continue;
    }

    try {
      if (tag.active) {
        await api.bindTag(tag.tagId, {
          habit_key: tag.habitKey,
          ...(tag.label === null ? {} : { label: tag.label }),
          ...(tag.valueOverride === null ? {} : { value_override: tag.valueOverride }),
        });
      } else {
        await api.unbindTag(tag.tagId);
      }

      await clearPendingPush(db, tag.tagId);
      pushed += 1;
    } catch {
      holding.add(tag.tagId);
    }
  }

  return { pushed, holding };
}

/**
 * Takes a copy of the profile, the habits and the log.
 *
 * Last in the run, and swallowing its own failures, because it is the only part
 * of a sync that nothing on screen depends on *yet*. Once the day is computed
 * from these tables it stops being optional — but until then a server that
 * cannot answer this must not turn a successful drain into a failed sync.
 *
 * Ordered after the drain deliberately: a snapshot pulled first would not
 * contain the taps this run is about to deliver, and the import would report
 * every one of them as local-only for no reason.
 */
async function pullSnapshot(db: SqlDatabase, api: ApiClient): Promise<ImportResult | undefined> {
  try {
    return await importSnapshot(db, await api.exportSnapshot(), Date.now());
  } catch {
    return undefined;
  }
}

/**
 * Puts a captured tap into the local log, resolved to its habit.
 *
 * Returns false for a sticker this phone has never been told about. That is not
 * an error: the tap is queued and the server will attribute it. It just does not
 * move a number on screen until then, and the caller counts those so the
 * difference is visible rather than mysterious.
 */
function localRecorder(db: SqlDatabase): LocalRecorder {
  return {
    async record(entry: SpoolEntry): Promise<boolean> {
      const binding = await resolveBinding(db, entry.tag_id);
      if (binding === null) return false;

      const habit = (await readHabits(db)).find((row) => row.key === binding.habitKey);

      // A physically repeated read of the same sticker, decided here rather than
      // at replay — which is where the server decides it, and the reason the two
      // used to disagree. The server never records a bounced tap at all, so a
      // phone that recorded one counted 500 ml the server did not have, on that
      // day, permanently: neither side ever revisits the decision.
      //
      // Skipping the local row is the whole fix. The tap still goes to the server
      // through the queue, which answers `duplicate` — success, as far as the
      // queue is concerned, because the server is in the state it wanted.
      const dedupeSeconds = habit?.definition.dedupe_seconds ?? 60;
      if (
        isBouncedRead(
          { dedupe_seconds: dedupeSeconds },
          { source: 'nfc', occurred_at: entry.occurred_at },
          await recentEventsFor(db, binding.habitKey, entry.occurred_at, dedupeSeconds * 1000),
        )
      ) {
        return true;
      }

      // The step in force on the day the tap *happened*, not on today.
      //
      // A tap is captured into the spool the instant it lands and can sit there
      // for days — a phone in a drawer, a spool ingested after a reinstall. This
      // is the one versioned read that is nowhere near the engine, and taking
      // today's step for a tap from last Tuesday would record it as worth
      // something it never was.
      const profile = await readProfile(db);
      const plan = profile
        ? await versionOn(
            db,
            binding.habitKey,
            resolveLocalDate(entry.occurred_at, profile.timezone, profile.dayStart),
          )
        : null;

      await recordLocalEvent(db, {
        clientEventId: entry.client_event_id,
        habitKey: binding.habitKey,
        // Always `nfc`: the engine's debounce depends on being told the truth
        // about where an entry came from.
        source: 'nfc',
        occurredAt: entry.occurred_at,
        // Which sticker, kept. It is what makes "has this chip ever recorded
        // anything" answerable without a server — the only honest test that a
        // sticker was written correctly.
        tagId: entry.tag_id,
        // The sticker's own amount wins over the habit's step — a small glass by
        // the desk and a bottle in the kitchen are one habit at two amounts.
        value: binding.valueOverride ?? plan?.plan.step_value ?? habit?.definition.step_value ?? 1,
      });

      return true;
    },
  };
}

/** The most recent failure still holding something up, if anything is. */
async function stallReason(
  storage: SqliteQueueStorage,
  sent: number,
  now: number,
): Promise<{ stalledBecause?: string; retryAt?: number }> {
  if (sent > 0) return {};

  const pending = (await storage.all()).filter((entry) => entry.status === 'pending');
  if (pending.length === 0) return {};

  const stuck = pending
    .filter((entry) => entry.last_error)
    .sort((a, b) => b.occurred_at - a.occurred_at)[0];

  // When the soonest retry is still ahead, nothing was attempted this run — so
  // the stored error describes a past attempt and must not be read as a report
  // on this one. Saying when the next try is turns "the button did nothing"
  // into a number.
  const soonest = Math.min(...pending.map((entry) => entry.next_attempt_at));

  return {
    ...(stuck?.last_error ? { stalledBecause: stuck.last_error } : {}),
    ...(soonest > now ? { retryAt: soonest } : {}),
  };
}

export function buildApi(settings: Settings): ApiClient {
  return new ApiClient({
    baseUrl: settings.baseUrl,
    token: settings.token,
    fetch: reactNativeFetch,
    // The destination is a laptop on the same Wi-Fi, so ten seconds of waiting
    // never turns into an answer — it only decides how long something on screen
    // is allowed to sit still before admitting the server is asleep.
    timeoutMs: 2500,
  });
}

export function buildQueue(api: ApiClient, storage: SqliteQueueStorage): EventQueue {
  return new EventQueue({ api, storage, now: () => Date.now(), newId });
}

/**
 * React Native's `fetch` behind the port's shape.
 *
 * Narrowed rather than passed straight through, so a platform that decides to
 * return something slightly different breaks here, once, instead of inside the
 * queue's error handling where it would look like a network fault.
 */
const reactNativeFetch: FetchLike = async (input, init) => {
  // Traced here rather than per call site: this is the one funnel every request
  // passes through, and the path is what identifies it on the Diagnostics
  // screen. The query string is dropped — it is noise, and a device token has no
  // business in a buffer that gets read out loud.
  const response = await traced(`GET ${pathOf(input)}`, () => fetch(input, init));
  return {
    status: response.status,
    ok: response.ok,
    text: () => response.text(),
  };
};

/** Just the path, so `/v1/today` and `/v1/today?x=1` read as one thing. */
function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

/**
 * Idempotency keys for entries this app originates — a manual entry, an undo.
 *
 * Taps do not come through here: their id is generated in Kotlin at the moment
 * of the tap, which is what makes delivery retryable. `crypto.randomUUID` is not
 * reliably present on Hermes, and a dependency for this would be initialised in
 * `Application.onCreate`, which is the thing being measured.
 */
function newId(): string {
  return `app-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
