/**
 * Undoing a record.
 *
 * A phone brushing a sticker in a pocket produces a single, perfectly
 * legitimate event. `dedupe_seconds` cannot help — it only absorbs a bounced
 * read of the *same* tap — and `skip` marks a window rather than removing a
 * value. So there has to be a way out, and it matters more than it sounds: a
 * phantom serving inflates the day's total and, through the cascade, can satisfy
 * windows and suppress the very reminders that were the point.
 *
 * Undoing is a **reversal, not a deletion.** The row stays and gains
 * `voided_at`, because destroying it would make this the only operation in the
 * system that erases evidence.
 *
 * The reversal itself recomputes rather than subtracts. Arithmetic on the
 * window a value landed in looks cheaper, but it drifts: the cascade may have
 * split one event across several windows, a later event may have filled the
 * remainder, and a goal edit may have regenerated the whole set since. Resetting
 * the window set and re-spreading what remains through the same cascade a real
 * tap uses is the approach §2.6 already takes for a goal edit, and it gives the
 * one guarantee worth having — the day reads exactly as if the voided tap had
 * never happened.
 */

import { and, eq, gte, isNull, lte } from 'drizzle-orm';
import { applyEvent, resolveLocalDate, windowDateFor } from '@nfc-tags/core';
import type { LocalDate } from '@nfc-tags/core';
import type { VoidEventResponse } from '@nfc-tags/schemas';
import type { Db } from '../db/client.js';
import { events, habits, windows } from '../db/schema.js';
import type { EventRow, HabitRow, UserRow } from '../db/schema.js';
import { toCoreHabit, toCoreWindow, toProgressPayload } from '../domain/mappers.js';
import { describeHabit } from '../domain/state.js';
import { newId } from '../ids.js';
import { closeExpiredWindows } from './scheduler.js';
import { findWindows } from './windows.js';

/**
 * How far either side of a window set to look for the events belonging to it.
 *
 * An event's window set is decided by the local date its `occurred_at` falls in,
 * which is a timezone computation SQL cannot express. So the query is bounded
 * generously and the exact match is made in memory; the slack only has to
 * outlast a day-start offset and a DST shift.
 */
const EVENT_SEARCH_SLACK_MS = 48 * 60 * 60 * 1000;

export interface VoidEventContext {
  db: Db;
  user: UserRow;
  now: number;
}

export type VoidEventOutcome =
  | { status: 'voided' | 'already_voided'; response: VoidEventResponse }
  | { status: 'not_found' };

/**
 * Undoes an entry, addressed by the key the *client* generated.
 *
 * Not by the server's row id, which the client may never have seen: a tap
 * recorded with no connectivity has a `client_event_id` and nothing else, and
 * undoing it must not require first learning what the server called it. It is
 * also what lets an undo be queued behind the entry it undoes.
 */
export function voidEvent(ctx: VoidEventContext, clientEventId: string): VoidEventOutcome {
  const { db, user, now } = ctx;

  const event = db
    .select()
    .from(events)
    .where(and(eq(events.clientEventId, clientEventId), eq(events.userId, user.id)))
    .get();

  // Scoped to the user, so another account's entry is indistinguishable from one
  // that does not exist.
  if (!event) return { status: 'not_found' };

  const habit = db.select().from(habits).where(eq(habits.id, event.habitId)).get();
  if (!habit) return { status: 'not_found' };

  const localDate = resolveLocalDate(event.occurredAt, user.timezone, user.dayStart);

  // Already undone: report the current state rather than an error. A retried
  // request or a double-pressed button wants the same answer twice.
  if (event.voidedAt !== null) {
    return { status: 'already_voided', response: describe(ctx, habit, localDate, 'already_voided') };
  }

  db.transaction((tx) => {
    tx.update(events).set({ voidedAt: now }).where(eq(events.id, event.id)).run();
  });

  respreadWindows(ctx, habit, localDate);

  // A window reset by the re-spread may be long past its deadline, and leaving
  // it `pending` would quietly repair a broken day. This is the same idempotent
  // pass the scheduler runs, so "expired" keeps one definition.
  closeExpiredWindows(db, now);

  return { status: 'voided', response: describe(ctx, habit, localDate, 'voided') };
}

/**
 * Rebuilds one window set from the events that still count.
 *
 * Windows are reset and refilled rather than regenerated: unlike a goal edit,
 * an undo does not change the plan, and regenerating would revive `skipped`
 * windows that a previous edit deliberately retired.
 */
function respreadWindows(ctx: VoidEventContext, habit: HabitRow, localDate: LocalDate): void {
  const { db, now } = ctx;

  const existing = findWindows(db, habit, localDate);
  if (existing.length === 0) return;

  const remaining = remainingValue(ctx, habit, localDate, existing);

  db.transaction((tx) => {
    for (const window of existing) {
      // `skipped` is a deliberate retirement — by the user for "not today", or
      // by a shrunk goal. Refilling it would resurrect a window nobody wants.
      if (window.status === 'skipped') continue;

      tx.update(windows)
        .set({ filledValue: 0, status: 'pending', satisfiedAt: null })
        .where(eq(windows.id, window.id))
        .run();
    }
  });

  if (remaining <= 0) return;

  const result = applyEvent({
    // The guards belong on a real tap, not on a replay of values the engine has
    // already accepted: an inactive habit, a stale timestamp or a debounce would
    // reject the re-spread and silently zero a day that has genuine entries in
    // it. `now` as the instant keeps the backfill horizon out of the way for a
    // quota, whose period spans a week.
    habit: { ...toCoreHabit(habit), active: true },
    windows: findWindows(db, habit, localDate).map(toCoreWindow),
    event: {
      client_event_id: `void-respread-${newId()}`,
      source: 'api',
      occurred_at: now,
      value: remaining,
    },
    now,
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

/** What this window set still holds once the voided events are excluded. */
function remainingValue(
  ctx: VoidEventContext,
  habit: HabitRow,
  localDate: LocalDate,
  existing: { opensAt: number; dueAt: number }[],
): number {
  const { db } = ctx;

  const from = Math.min(...existing.map((window) => window.opensAt)) - EVENT_SEARCH_SLACK_MS;
  const to = Math.max(...existing.map((window) => window.dueAt)) + EVENT_SEARCH_SLACK_MS;

  const candidates = db
    .select()
    .from(events)
    .where(
      and(
        eq(events.habitId, habit.id),
        eq(events.status, 'applied'),
        isNull(events.voidedAt),
        gte(events.occurredAt, from),
        lte(events.occurredAt, to),
      ),
    )
    .all();

  const coreHabit = toCoreHabit(habit);
  const key = windowDateFor(coreHabit, localDate);

  return candidates
    .filter((candidate) => belongsTo(ctx, coreHabit, candidate) === key)
    .reduce((sum, candidate) => sum + candidate.value, 0);
}

/**
 * Which window set an event belongs to — the local date it happened on, resolved
 * to a period start for a quota.
 */
function belongsTo(
  ctx: VoidEventContext,
  coreHabit: ReturnType<typeof toCoreHabit>,
  event: EventRow,
): LocalDate {
  const { user } = ctx;
  return windowDateFor(
    coreHabit,
    resolveLocalDate(event.occurredAt, user.timezone, user.dayStart),
  );
}

function describe(
  ctx: VoidEventContext,
  habit: HabitRow,
  localDate: LocalDate,
  status: VoidEventResponse['status'],
): VoidEventResponse {
  const state = describeHabit(ctx.db, habit, localDate, ctx.now);

  return {
    status,
    habit: {
      key: habit.key,
      name: habit.name,
      ...(habit.icon ? { icon: habit.icon } : {}),
      ...(habit.color ? { color: habit.color } : {}),
    },
    progress: toProgressPayload(state.progress),
    message: state.message,
    streak_days: state.streakDays,
  };
}
