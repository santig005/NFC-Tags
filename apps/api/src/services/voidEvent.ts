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

import type { LocalDate } from '@nfc-tags/core';
import { applyEvent, resolveLocalDate } from '@nfc-tags/core';
import type { VoidEventResponse } from '@nfc-tags/schemas';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import type { HabitRow, UserRow } from '../db/schema.js';
import { events, habits, windows } from '../db/schema.js';
import { toCoreWindow, toProgressPayload } from '../domain/mappers.js';
import { describeHabit } from '../domain/state.js';
import { newId } from '../ids.js';
import { coreHabitOn } from './habitVersions.js';
import { localDayRange, loggedTotal, rangeOf } from './logged.js';
import { closeExpiredWindows } from './scheduler.js';
import { findWindows } from './windows.js';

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
    return {
      status: 'already_voided',
      response: describe(ctx, habit, localDate, 'already_voided'),
    };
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

  // What the window set still holds once the voided entry is excluded — the
  // same total the dashboard reports, so the re-spread and the number on screen
  // are answering with one source rather than two.
  const remaining = loggedTotal(
    db,
    ctx.user,
    habit,
    localDate,
    rangeOf(existing, localDayRange(ctx.user, localDate)),
  );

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

  // The instant the re-spread is dated to, which becomes `satisfied_at` on
  // anything it refills.
  //
  // It used to be `now`, and that was wrong the moment a past day could be
  // edited at all: correcting a day in July and then undoing something on it in
  // August would stamp July's windows as satisfied in August — a timestamp
  // outside the day it belongs to, in the column the calendar and the streak
  // read. The end of the window set is the honest answer: the value is known to
  // have landed within the day, and nothing here can say where inside it.
  //
  // Capped at `now`, because a day still in progress ends in the future and
  // `future_timestamp` is the one rejection `correction` does not waive.
  // Uncapped, undoing one tap this morning would zero the rest of today.
  const settledAt = Math.min(now, Math.max(...existing.map((window) => window.dueAt)));

  const result = applyEvent({
    // The guards belong on a real tap, not on a replay of values the engine has
    // already accepted: an inactive habit, a stale timestamp or a debounce would
    // reject the re-spread and silently zero a day that has genuine entries in
    // it. `correction` is the same waiver for the same reason — these values
    // were accepted when they arrived, and re-spreading them is not a new claim.
    habit: { ...coreHabitOn(db, habit, localDate), active: true },
    windows: findWindows(db, habit, localDate).map(toCoreWindow),
    event: {
      client_event_id: `void-respread-${newId()}`,
      source: 'api',
      occurred_at: settledAt,
      value: remaining,
    },
    now,
    correction: true,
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

function describe(
  ctx: VoidEventContext,
  habit: HabitRow,
  localDate: LocalDate,
  status: VoidEventResponse['status'],
): VoidEventResponse {
  const state = describeHabit(ctx.db, ctx.user, habit, localDate, ctx.now);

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
