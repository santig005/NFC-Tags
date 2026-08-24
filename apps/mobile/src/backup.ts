/**
 * Everything this phone knows, in one blob it can be handed back later.
 *
 * The reason this exists on the phone rather than on the server: under
 * [retiring-the-server.md](../../../docs/retiring-the-server.md) the phone is the
 * only writer, so the server cannot produce a snapshot of a database it no
 * longer has. Its remaining job is to hold blobs it does not read — decision 2,
 * "a server that cannot read a snapshot is a server that can never be the reason
 * a restore fails".
 *
 * What it carries beyond `GET /v1/export`, and why it matters, is
 * `tag_bindings`. Without it a restore onto a wiped phone brings back the log
 * and the goals and leaves every chip already stuck to a bottle resolving to
 * nothing: a tap that queues, is attributed to nobody, and does not even appear
 * in the sticker list to be repaired.
 *
 * What §2.2 asks for and this cannot yet carry:
 *
 *  - **Skips.** `skipped` is written only by `POST /v1/windows/:id/skip`, on the
 *    server. The phone has no way to make one, so there is nothing here to lose
 *    yet — it is a missing feature before it is an export defect, and it belongs
 *    in the log as `source: 'skip'` when it arrives, keyed to a habit and a day
 *    rather than to a window id, because a window id is derived and moves when a
 *    goal changes.
 *  - **Achievements.** There is no table for them on this device either;
 *    `achievements` is one of the two engine pieces whose only caller is the
 *    server.
 *
 * Both are recorded rather than worked around. A backup that silently claims to
 * carry something it does not is worse than one that says what it holds.
 */

import type { BackupSnapshot, ExportedHabit } from '@nfc-tags/schemas';
import { BACKUP_SCHEMA_VERSION, backupSnapshotSchema } from '@nfc-tags/schemas';
import { BINDINGS_TABLE, EVENTS_TABLE } from './migrations';
import type { Profile } from './snapshot';
import { importSnapshot, readHabits, readProfile } from './snapshot';
import type { SqlDatabase, SqlValue } from './sql';
import { readVersions } from './versions';

interface EventRow {
  client_event_id: string;
  habit_key: string;
  source: string;
  occurred_at: number;
  value: number;
  voided_at: number | null;
  tag_id: string | null;
}

interface BindingRow {
  tag_id: string;
  habit_key: string;
  label: string | null;
  value_override: number | null;
  active: number;
  created_at: number;
}

/** Raised when there is nothing worth backing up, rather than writing an empty one. */
export class NothingToBackUp extends Error {
  constructor() {
    super('This phone has no profile yet, so there is nothing to back up.');
    this.name = 'NothingToBackUp';
  }
}

/**
 * Builds the blob.
 *
 * Validated through the schema on the way out rather than trusted, for the same
 * reason the import validates on the way in: this is the one artefact whose
 * correctness cannot be checked by looking at the screen, and a restore is the
 * worst possible place to discover a shape mistake.
 */
export async function buildBackup(db: SqlDatabase, now: number): Promise<BackupSnapshot> {
  const profile = await readProfile(db);
  if (profile === null) throw new NothingToBackUp();

  const habits: ExportedHabit[] = [];
  for (const stored of await readHabits(db)) {
    const versions = await readVersions(db, stored.key);
    habits.push({
      id: stored.id,
      archived_at: stored.archivedAt === null ? null : new Date(stored.archivedAt).toISOString(),
      created_at: new Date(stored.createdAt).toISOString(),
      definition: stored.definition,
      // Never an empty array for a habit that has none: `importSnapshot` reads
      // `undefined` as "leave what you hold alone" and `[]` as a licence to
      // erase, and a restore is exactly where that distinction bites.
      ...(versions.length === 0
        ? {}
        : {
            versions: versions.map((version) => ({
              effective_from: version.effectiveFrom,
              plan: version.plan,
              origin: version.origin,
              created_at: new Date(version.createdAt).toISOString(),
            })),
          }),
    });
  }

  return backupSnapshotSchema.parse({
    schema_version: BACKUP_SCHEMA_VERSION,
    exported_at: new Date(now).toISOString(),
    profile: profileOut(profile),
    habits,
    events: await events(db),
    tag_bindings: await bindings(db),
  });
}

function profileOut(profile: Profile) {
  return {
    timezone: profile.timezone,
    day_start: profile.dayStart,
    quiet_from: profile.quietFrom,
    quiet_to: profile.quietTo,
  };
}

/**
 * The whole log, oldest first, voided entries included.
 *
 * A void is a fact with a time — `voidLocalEvent` records when, and the quota
 * cadence replays the log as it stood on each past day — so dropping voided
 * rows would restore a phone that remembers the undo happening but not what was
 * undone, and change what past days were nudged about.
 *
 * **`corrected_for` and `entered_at` are always null here, and that is a real
 * loss rather than a shape detail.** They are the correction envelope —
 * `editing-a-past-day.md` §1's audit mark, saying an entry was placed on a past
 * day by hand and when the claim was made. The export schema carries them
 * because the *server* stores them on the event row. This phone does not: its
 * `events` table has no such columns, and the envelope lives only on the queue
 * entry that carried the edit outward, which is pruned once sent.
 *
 * So a backup taken here is lossier than the server's export in exactly the
 * place that document cares about, and it will stay that way until the columns
 * exist locally. Emitted as null rather than omitted so the shape is honest and
 * a later reader can tell "this phone never knew" from "this entry was not a
 * correction" — which it currently cannot, and which is the second half of the
 * fix.
 */
async function events(db: SqlDatabase) {
  const rows = await db.all<EventRow>(
    `SELECT client_event_id, habit_key, source, occurred_at, value, voided_at, tag_id
       FROM ${EVENTS_TABLE}
      ORDER BY occurred_at, client_event_id`,
  );

  return rows.map((row) => ({
    client_event_id: row.client_event_id,
    habit_key: row.habit_key,
    source: row.source,
    occurred_at: new Date(row.occurred_at).toISOString(),
    value: row.value,
    voided_at: row.voided_at === null ? null : new Date(row.voided_at).toISOString(),
    tag_id: row.tag_id,
    corrected_for: null,
    entered_at: null,
  }));
}

/** Every sticker, retired ones included — their taps are in the log above. */
async function bindings(db: SqlDatabase) {
  const rows = await db.all<BindingRow>(
    `SELECT tag_id, habit_key, label, value_override, active, created_at
       FROM ${BINDINGS_TABLE}
      ORDER BY created_at, tag_id`,
  );

  return rows.map((row) => ({
    tag_id: row.tag_id,
    habit_key: row.habit_key,
    label: row.label,
    value_override: row.value_override,
    active: row.active === 1,
    bound_at: new Date(row.created_at).toISOString(),
  }));
}

/**
 * Puts a blob back onto a device, which is the half that is not optional.
 *
 * Deliberately built on `importSnapshot` rather than beside it. That function
 * already carries the rules a restore has to get right — habits keyed by `key`
 * so a re-seeded account still matches, versions written before `ensureBackfilled`
 * so the phone does not mint a first version from a definition it has just
 * overwritten, `occurred_at` and `value` never updated on conflict because they
 * are facts about a tap. A second implementation of that is a second place for
 * those rules to be wrong.
 *
 * The bindings are the part it does not know about, and they are written after
 * the habits: a binding names a habit key, and a sticker restored ahead of its
 * habit would resolve to nothing for as long as the gap lasted.
 *
 * `pending_push` is set to 0 on every restored binding. They came from a backup
 * this device uploaded, so claiming they are unsent would make the next sync
 * re-announce every sticker the phone has ever had.
 */
export async function restoreBackup(
  db: SqlDatabase,
  snapshot: BackupSnapshot,
  now: number,
): Promise<{ habits: number; events: number; bindings: number }> {
  const parsed = backupSnapshotSchema.parse(snapshot);
  const imported = await importSnapshot(db, parsed, now);

  for (const binding of parsed.tag_bindings) {
    await db.run(
      `INSERT INTO ${BINDINGS_TABLE}
         (tag_id, habit_key, label, value_override, active, created_at, pending_push)
       VALUES (?, ?, ?, ?, ?, ?, 0)
       ON CONFLICT(tag_id) DO UPDATE SET
         habit_key      = excluded.habit_key,
         label          = excluded.label,
         value_override = excluded.value_override,
         active         = excluded.active,
         created_at     = excluded.created_at`,
      [
        binding.tag_id,
        binding.habit_key,
        binding.label,
        binding.value_override,
        binding.active ? 1 : 0,
        Date.parse(binding.bound_at),
      ] satisfies SqlValue[],
    );
  }

  return {
    habits: imported.habits,
    events: imported.events,
    bindings: parsed.tag_bindings.length,
  };
}
