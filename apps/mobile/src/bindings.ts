/**
 * Resolving a sticker to a habit, here rather than on the server.
 *
 * A chip carries an opaque id and nothing else, by design — that is what lets a
 * sticker be reassigned without rewriting it, and what keeps a lost tag from
 * leaking anything. The cost is that a tap, at the instant it happens, names a
 * sticker and not a habit.
 *
 * The server resolved that for us, and while the server also computed the day it
 * did not matter that the phone could not. Now it does: an NFC tap that cannot
 * be attributed locally is a tap that does not count until a round trip
 * attributes it, which on a phone whose laptop is asleep means it does not count
 * at all. Every other input — a manual entry, an undo — already lands
 * immediately, so the tap was left as the slowest path in an app whose entire
 * premise is that tapping is the fast one.
 *
 * **Staleness here is not cosmetic**, which is the difference from `labels.ts`.
 * A stale label names a notification wrongly; a stale binding files a serving of
 * water under the wrong habit. So an unknown tag resolves to nothing and waits
 * for the server rather than guessing, and a rebinding that has not reached this
 * phone yet is corrected when the snapshot arrives — the event keeps its
 * `client_event_id`, so the correction collapses onto the same row.
 */

import { BINDINGS_TABLE } from './migrations';
import type { SqlDatabase } from './sql';

export interface Binding {
  tagId: string;
  habitKey: string;
  /** What this sticker is worth. Null means "whatever the habit's step is". */
  valueOverride: number | null;
}

/**
 * Reading only. Writing lives in `tags.ts`, and the split is the ownership
 * inversion rather than tidiness: this file is on the tap's critical path and
 * answers one question, while the table behind it stopped being a copy of the
 * server's list the day an id could be minted here.
 */

/** What this sticker means, or null when this phone has not been told yet. */
export async function resolveBinding(db: SqlDatabase, tagId: string): Promise<Binding | null> {
  const rows = await db.all<{ tag_id: string; habit_key: string; value_override: number | null }>(
    `SELECT tag_id, habit_key, value_override FROM ${BINDINGS_TABLE}
      WHERE tag_id = ? AND active = 1`,
    [tagId],
  );

  const row = rows[0];
  if (!row) return null;

  return { tagId: row.tag_id, habitKey: row.habit_key, valueOverride: row.value_override };
}
