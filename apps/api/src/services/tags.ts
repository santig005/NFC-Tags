/**
 * Tags and what they mean to a person.
 *
 * The sticker itself is inert — an opaque id and nothing else — so everything
 * that makes a tap meaningful lives in a binding. Splitting the two is what
 * gives one sticker three lives (design §1.9):
 *
 *  - **Personal:** one binding. Tap, and it logs to my account.
 *  - **Shared:** several bindings on the same tag with different users, so a
 *    sticker in a shared space logs to whoever tapped it.
 *  - **Reassignable:** point the binding at another habit and the sticker means
 *    something else. Nothing is rewritten to the chip.
 *
 * That last one is why binding an already-bound tag reassigns rather than
 * failing. A sticker outliving the habit it was bought for is the normal case,
 * not an error.
 */

import { and, eq, isNotNull, max } from 'drizzle-orm';
import { events, habits, tagBindings, tags } from '../db/schema.js';
import type { Db } from '../db/client.js';
import type { UserRow } from '../db/schema.js';
import { newId, newTagId } from '../ids.js';

export interface TagView {
  tag_id: string;
  habit_key: string | null;
  label: string | null;
  value_override: number | null;
  active: boolean;
  /** ISO instant of the last entry this sticker produced, or `null` if none. */
  last_event_at: string | null;
}

export interface BindTagInput {
  habit_key: string;
  label?: string | undefined;
  value_override?: number | undefined;
}

export type TagOutcome =
  | { ok: true; tag: TagView }
  | { ok: false; error: 'unknown_habit' | 'unknown_tag' };

export function listTags(db: Db, user: UserRow): TagView[] {
  const lastSeen = lastEventPerTag(db, user);

  return db
    .select({ binding: tagBindings, tag: tags, habitKey: habits.key })
    .from(tagBindings)
    .innerJoin(tags, eq(tags.id, tagBindings.tagId))
    .innerJoin(habits, eq(habits.id, tagBindings.habitId))
    .where(eq(tagBindings.userId, user.id))
    .orderBy(tagBindings.createdAt)
    .all()
    .map((row) => {
      const seen = lastSeen.get(row.binding.tagId);
      return {
        tag_id: row.binding.tagId,
        habit_key: row.habitKey,
        label: row.tag.label,
        value_override: row.binding.valueOverride,
        active: row.binding.active,
        last_event_at: seen === undefined ? null : new Date(seen).toISOString(),
      };
    });
}

/**
 * When each sticker last recorded something.
 *
 * Derived rather than stored, which is the point: "has this one been written
 * yet?" is a question a checkbox answers by being trusted and a tap answers by
 * being true. Voided entries still count — an accidental tap proves the sticker
 * works just as well as a deliberate one, and this is a question about the
 * hardware, not about the day.
 */
function lastEventPerTag(db: Db, user: UserRow): Map<string, number> {
  const rows = db
    .select({ tagId: events.tagId, lastAt: max(events.occurredAt) })
    .from(events)
    .where(and(eq(events.userId, user.id), isNotNull(events.tagId)))
    .groupBy(events.tagId)
    .all();

  const seen = new Map<string, number>();
  for (const row of rows) {
    if (row.tagId !== null && row.lastAt !== null) seen.set(row.tagId, row.lastAt);
  }
  return seen;
}

/** The same answer for one sticker, for the replies that describe a single tag. */
function lastEventFor(db: Db, user: UserRow, tagId: string): string | null {
  const row = db
    .select({ lastAt: max(events.occurredAt) })
    .from(events)
    .where(and(eq(events.userId, user.id), eq(events.tagId, tagId)))
    .get();

  return row?.lastAt == null ? null : new Date(row.lastAt).toISOString();
}

/** Mints a fresh opaque id and binds it in one step, ready to write. */
export function mintTag(db: Db, user: UserRow, input: BindTagInput, now: number): TagOutcome {
  return bindTag(db, user, newTagId(), input, now);
}

export function bindTag(
  db: Db,
  user: UserRow,
  tagId: string,
  input: BindTagInput,
  now: number,
): TagOutcome {
  const habit = db
    .select()
    .from(habits)
    .where(and(eq(habits.userId, user.id), eq(habits.key, input.habit_key)))
    .get();

  if (!habit) return { ok: false, error: 'unknown_habit' };

  db.transaction((tx) => {
    // The tag row may not exist yet: an id can arrive from a sticker written by
    // hand, or from another person's tag being adopted. Either is legitimate —
    // a tag carries no authority, so inventing one costs nothing.
    tx.insert(tags)
      .values({ id: tagId, label: input.label ?? null, createdAt: now })
      .onConflictDoNothing()
      .run();

    const existing = tx
      .select()
      .from(tagBindings)
      .where(and(eq(tagBindings.tagId, tagId), eq(tagBindings.userId, user.id)))
      .get();

    if (existing) {
      // Reassignment, and reactivation of a binding that was retired. The row
      // is reused so its id stays stable for anything referencing it.
      tx.update(tagBindings)
        .set({
          habitId: habit.id,
          valueOverride: input.value_override ?? null,
          active: true,
        })
        .where(eq(tagBindings.id, existing.id))
        .run();
    } else {
      tx.insert(tagBindings)
        .values({
          id: newId(),
          tagId,
          userId: user.id,
          habitId: habit.id,
          valueOverride: input.value_override ?? null,
          active: true,
          createdAt: now,
        })
        .run();
    }

    if (input.label !== undefined) {
      tx.update(tags).set({ label: input.label }).where(eq(tags.id, tagId)).run();
    }
  });

  return {
    ok: true,
    tag: {
      tag_id: tagId,
      habit_key: habit.key,
      label: input.label ?? null,
      value_override: input.value_override ?? null,
      active: true,
      // A reassigned sticker keeps the taps it has already produced: the
      // question is whether the chip works, not what it currently means.
      last_event_at: lastEventFor(db, user, tagId),
    },
  };
}

/**
 * Retires a binding rather than deleting it. Events already recorded name the
 * tag they came from, and a sticker that goes back into a drawer should not
 * take that provenance with it.
 */
export function unbindTag(db: Db, user: UserRow, tagId: string): TagOutcome {
  const existing = db
    .select({ binding: tagBindings, habitKey: habits.key, label: tags.label })
    .from(tagBindings)
    .innerJoin(habits, eq(habits.id, tagBindings.habitId))
    .innerJoin(tags, eq(tags.id, tagBindings.tagId))
    .where(and(eq(tagBindings.tagId, tagId), eq(tagBindings.userId, user.id)))
    .get();

  if (!existing) return { ok: false, error: 'unknown_tag' };

  db.update(tagBindings)
    .set({ active: false })
    .where(eq(tagBindings.id, existing.binding.id))
    .run();

  return {
    ok: true,
    tag: {
      tag_id: tagId,
      habit_key: existing.habitKey,
      label: existing.label,
      value_override: existing.binding.valueOverride,
      active: false,
      last_event_at: lastEventFor(db, user, tagId),
    },
  };
}
