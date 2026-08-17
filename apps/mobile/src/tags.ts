/**
 * Stickers, owned by the phone.
 *
 * `bindings.ts` answers one question — what does this tag id mean — on the tap's
 * path, and stays as narrow as that path deserves. This file is the other half:
 * the list a person sees, the minting of a new id, and binding one to a habit.
 *
 * The ownership inversion is the point, and it is not a detail. `saveBindings`
 * used to replace the whole table from the server's answer, which is correct for
 * a cache and fatal for a writer: a sticker minted here would vanish on the next
 * successful sync, hours later, with a chip already stuck to a bottle. So a tag
 * created on this device carries `pending_push = 1`, the merge refuses to touch
 * anything still carrying it, and the sweep in `sync.ts` clears it once the
 * server has been told.
 *
 * The server is still told, for as long as it exists. A tap addressed by
 * `tag_id` that the server cannot resolve comes back `unbound`, which the queue
 * treats as permanent — so a sticker the server has never heard of would log
 * correctly on the phone and be refused forever on the way out.
 */

import { BINDINGS_TABLE, EVENTS_TABLE } from './migrations';
import type { SqlDatabase, SqlValue } from './sql';

/** A sticker as the screen needs it: what it means, and whether it has worked. */
export interface LocalTag {
  tagId: string;
  habitKey: string;
  label: string | null;
  valueOverride: number | null;
  active: boolean;
  createdAt: number;
  /** The server has not been told about this one yet. */
  pendingPush: boolean;
  /**
   * When this sticker last recorded something, from the local log.
   *
   * Derived rather than stored, and this is the whole argument for the Stickers
   * screen showing it: "written" as a checkbox is trusted the moment it is
   * ticked and starts lying immediately, while a tap is a fact about the chip.
   * A sticker that has never recorded anything is unwritten, mis-written or
   * unstuck, and all three want the same thing from you.
   */
  lastEventAt: number | null;
}

interface TagRow {
  tag_id: string;
  habit_key: string;
  label: string | null;
  value_override: number | null;
  active: number;
  created_at: number;
  pending_push: number;
  last_event_at: number | null;
}

/**
 * Every sticker this device knows about, newest binding last.
 *
 * Retired ones are included: the screen decides whether to show them, and a
 * function that silently drops rows makes "where did my sticker go" unanswerable
 * from the outside.
 */
export async function listTags(db: SqlDatabase): Promise<LocalTag[]> {
  const rows = await db.all<TagRow>(
    `SELECT b.tag_id, b.habit_key, b.label, b.value_override, b.active,
            b.created_at, b.pending_push,
            (SELECT MAX(e.occurred_at) FROM ${EVENTS_TABLE} e
              WHERE e.tag_id = b.tag_id) AS last_event_at
       FROM ${BINDINGS_TABLE} b
      ORDER BY b.created_at, b.tag_id`,
  );

  return rows.map(toLocalTag);
}

export async function readTag(db: SqlDatabase, tagId: string): Promise<LocalTag | null> {
  const rows = await db.all<TagRow>(
    `SELECT b.tag_id, b.habit_key, b.label, b.value_override, b.active,
            b.created_at, b.pending_push,
            (SELECT MAX(e.occurred_at) FROM ${EVENTS_TABLE} e
              WHERE e.tag_id = b.tag_id) AS last_event_at
       FROM ${BINDINGS_TABLE} b
      WHERE b.tag_id = ?`,
    [tagId],
  );

  const row = rows[0];
  return row === undefined ? null : toLocalTag(row);
}

function toLocalTag(row: TagRow): LocalTag {
  return {
    tagId: row.tag_id,
    habitKey: row.habit_key,
    label: row.label,
    valueOverride: row.value_override,
    active: row.active === 1,
    createdAt: row.created_at,
    pendingPush: row.pending_push === 1,
    lastEventAt: row.last_event_at,
  };
}

export interface BindInput {
  habitKey: string;
  /** What to call this sticker, when "Water" is not specific enough. */
  label?: string | null;
  /** What this one is worth, when it differs from the habit's step. */
  valueOverride?: number | null;
}

/**
 * Points a sticker at a habit — the same call for a new chip and for a rebind.
 *
 * One function rather than two because the difference is not one the caller
 * should have to know: a sticker outliving the habit it was bought for is the
 * normal case, and overwriting is all a rebind takes. Reactivating a retired
 * binding is folded in for the same reason — a sticker coming back out of a
 * drawer is not a different operation from one going onto a bottle.
 */
export async function bindTag(
  db: SqlDatabase,
  tagId: string,
  input: BindInput,
  now: number,
): Promise<void> {
  await db.run(
    `INSERT INTO ${BINDINGS_TABLE}
       (tag_id, habit_key, label, value_override, active, created_at, pending_push)
     VALUES (?, ?, ?, ?, 1, ?, 1)
     ON CONFLICT(tag_id) DO UPDATE SET
       habit_key      = excluded.habit_key,
       label          = excluded.label,
       value_override = excluded.value_override,
       active         = 1,
       pending_push   = 1`,
    [
      tagId,
      input.habitKey,
      input.label ?? null,
      input.valueOverride ?? null,
      now,
    ] satisfies SqlValue[],
  );
}

/**
 * Retires a binding rather than deleting it.
 *
 * Entries already recorded name the tag they came from, and a sticker going back
 * into a drawer should not take that provenance with it. `pending_push` is set
 * so the retirement replicates too — otherwise the server would go on resolving
 * a sticker this phone has stopped honouring.
 */
export async function unbindTag(db: SqlDatabase, tagId: string): Promise<void> {
  await db.run(`UPDATE ${BINDINGS_TABLE} SET active = 0, pending_push = 1 WHERE tag_id = ?`, [
    tagId,
  ]);
}

/**
 * The alphabet the server mints from, restated here.
 *
 * No look-alike characters, because the id is printed on a sticker and read out
 * loud by people. Kept identical to `apps/api/src/ids.ts` so an id minted on
 * either side is indistinguishable — which matters for exactly as long as both
 * sides exist, and costs one line to keep true.
 */
const TAG_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
const TAG_ID_LENGTH = 12;

/**
 * A fresh opaque id.
 *
 * `Math.random` rather than a CSPRNG, deliberately: research §2 settles that a
 * tag never carries a secret — it is printed on a sticker anyone can read, and
 * authority comes from the device token. What this needs is uniqueness across a
 * few dozen stickers in one drawer, and 32^12 is about 10^18. A crypto
 * dependency would buy nothing and land on the startup path the tap is measured
 * against.
 */
export function mintTagId(random: () => number = Math.random): string {
  let id = '';
  for (let index = 0; index < TAG_ID_LENGTH; index += 1) {
    id += TAG_ALPHABET[Math.floor(random() * TAG_ALPHABET.length)];
  }
  return id;
}

/**
 * Folds the server's tag list into the local one, without ever losing a row it
 * has not been told about.
 *
 * This replaces a wholesale `DELETE` + re-insert. The old shape was correct for
 * a cache and is now the single most dangerous statement in the app: it would
 * delete every sticker minted on this phone the first time a sync succeeded.
 *
 * Three rules, and each covers a case the others do not:
 *
 * 1. A row flagged `pending_push` is never touched. The server's answer predates
 *    the local write by definition, so it cannot be the newer fact.
 * 2. A row the server names is updated to what the server says. That keeps a
 *    rebinding done on another device, or through the API, arriving here.
 * 3. A row the server does *not* name is retired rather than deleted, so a
 *    sticker unbound elsewhere stops resolving here — which is the behaviour the
 *    wholesale replace existed for, kept.
 */
export interface ServerTagRow {
  tag_id: string;
  habit_key: string | null;
  label?: string | null;
  value_override: number | null;
  active: boolean;
}

export async function mergeServerTags(
  db: SqlDatabase,
  tags: readonly ServerTagRow[],
  now: number,
): Promise<number> {
  const pending = new Set(
    (
      await db.all<{ tag_id: string }>(
        `SELECT tag_id FROM ${BINDINGS_TABLE} WHERE pending_push = 1`,
      )
    ).map((row) => row.tag_id),
  );

  const named = new Set<string>();
  let merged = 0;

  for (const tag of tags) {
    named.add(tag.tag_id);
    if (pending.has(tag.tag_id)) continue;

    // A tag the server holds with no habit is skipped rather than stored as
    // unbound: a row that resolves to nothing and a missing row mean the same
    // thing to every caller, and one of them is fewer cases to handle.
    if (!tag.habit_key) continue;

    await db.run(
      `INSERT INTO ${BINDINGS_TABLE}
         (tag_id, habit_key, label, value_override, active, created_at, pending_push)
       VALUES (?, ?, ?, ?, ?, ?, 0)
       ON CONFLICT(tag_id) DO UPDATE SET
         habit_key      = excluded.habit_key,
         label          = excluded.label,
         value_override = excluded.value_override,
         active         = excluded.active`,
      [
        tag.tag_id,
        tag.habit_key,
        tag.label ?? null,
        tag.value_override,
        tag.active ? 1 : 0,
        now,
      ] satisfies SqlValue[],
    );
    merged += 1;
  }

  // Retiring what the server no longer lists, and only that. Anything pending is
  // excluded by the same rule as above: the server has not been asked yet, so
  // its silence says nothing.
  const stale = (
    await db.all<{ tag_id: string }>(
      `SELECT tag_id FROM ${BINDINGS_TABLE} WHERE pending_push = 0 AND active = 1`,
    )
  )
    .map((row) => row.tag_id)
    .filter((tagId) => !named.has(tagId));

  for (const tagId of stale) {
    await db.run(`UPDATE ${BINDINGS_TABLE} SET active = 0 WHERE tag_id = ?`, [tagId]);
  }

  return merged;
}

/** Stickers this device has written and the server has not been told about. */
export async function pendingTags(db: SqlDatabase): Promise<LocalTag[]> {
  const rows = await db.all<TagRow>(
    `SELECT tag_id, habit_key, label, value_override, active, created_at, pending_push,
            NULL AS last_event_at
       FROM ${BINDINGS_TABLE}
      WHERE pending_push = 1
      ORDER BY created_at`,
  );

  return rows.map(toLocalTag);
}

export async function clearPendingPush(db: SqlDatabase, tagId: string): Promise<void> {
  await db.run(`UPDATE ${BINDINGS_TABLE} SET pending_push = 0 WHERE tag_id = ?`, [tagId]);
}
