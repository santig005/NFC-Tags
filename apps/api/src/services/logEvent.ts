/**
 * The one use case everything else exists to serve: a tap becomes state.
 *
 * The engine decides *what* the tap means; this module only resolves what was
 * tapped, feeds the engine, and persists the answer atomically.
 */

import { and, eq, gte, isNull, lte } from 'drizzle-orm';
import { applyEvent, resolveLocalDate, SPOOLED_SOURCES } from '@nfc-tags/core';
import type { EventSource, RecentEvent } from '@nfc-tags/core';
import type { AchievementPayload, LogEventRequest, LogEventResponse } from '@nfc-tags/schemas';
import type { Db } from '../db/client.js';
import { events, habits, reminders, tagBindings, windows } from '../db/schema.js';
import type { DeviceRow, HabitRow, UserRow } from '../db/schema.js';
import { toCoreWindow, toProgressPayload } from '../domain/mappers.js';
import { coreHabitOn } from './habitVersions.js';
import { describeHabit } from '../domain/state.js';
import { newId } from '../ids.js';
import { ensureWindows } from './windows.js';
import { unlockAchievements } from './achievements.js';

export interface LogEventContext {
  db: Db;
  user: UserRow;
  device?: DeviceRow | undefined;
  now: number;
}

interface ResolvedTarget {
  habit: HabitRow;
  tagId?: string | undefined;
  valueOverride?: number | undefined;
}

export function logEvent(ctx: LogEventContext, body: LogEventRequest): LogEventResponse {
  const { db, user, now } = ctx;

  const target = resolveTarget(db, user, body);
  if (!target) {
    return body.tag_id
      ? {
          status: 'unbound',
          message: 'This tag is not linked to a habit yet.',
          reason: 'tag_not_bound',
          unlocked: [],
        }
      : { status: 'rejected', message: 'Unknown habit.', reason: 'habit_not_found', unlocked: [] };
  }

  const { habit } = target;
  const source = body.source as EventSource;
  const occurredAt = body.occurred_at ? Date.parse(body.occurred_at) : now;
  const localDate = resolveLocalDate(occurredAt, user.timezone, user.dayStart);

  // Idempotency is checked before anything else so a retry is cheap and can
  // never partially apply.
  const alreadySeen = db
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.userId, user.id), eq(events.clientEventId, body.client_event_id)))
    .get();

  if (alreadySeen) {
    return respond(ctx, habit, localDate, 'duplicate', 'idempotent');
  }

  const refusal = body.correction && checkCorrection(ctx, habit, body.correction, localDate);
  if (refusal) return respond(ctx, habit, localDate, 'rejected', refusal);

  const windowRows = ensureWindows(db, user, habit, localDate);

  // Split, not swapped, and this is the one call site where that matters.
  //
  // `applyEvent` reads two kinds of thing off a habit and they resolve against
  // different dates. The plan — schedule, step, unit, target — belongs to the
  // day the entry is *for*, which on a correction or a drained spool is not
  // today. The policies — `dedupe_seconds`, `backfill_hours`, `active` — are
  // about now: whether this arriving request is a bounced read, how late an
  // ordinary entry may still be, whether the habit is paused. Reading the whole
  // habit as of the event's date would apply a backfill horizon that was in
  // force in July to a decision being made in August.
  //
  // `coreHabitOn` overlays only the plan fields, so the policies come off the
  // row untouched. Saying so here because the call looks like the others and is
  // the one that would break quietly.
  const coreHabit = coreHabitOn(db, habit, localDate);

  const result = applyEvent({
    habit: coreHabit,
    windows: windowRows.map(toCoreWindow),
    event: {
      client_event_id: body.client_event_id,
      source: body.source as EventSource,
      occurred_at: occurredAt,
      value: body.value ?? target.valueOverride,
    },
    now,
    recentEvents: findRecentEvents(db, habit, occurredAt),
    // The server stops vetoing what a device already accepted.
    //
    // Two ways in, and they are not the same thing. An explicit envelope is a
    // person saying "I mean this day". A spooled source is a tap the phone's
    // own engine counted when it happened, arriving late — refusing that is a
    // replica overruling its writer, which leaves the two permanently apart
    // with nothing on screen to say so. `api` and `shortcut` keep the horizon:
    // a browser or a replayed request has no engine behind it.
    correction: body.correction !== undefined || SPOOLED_SOURCES.includes(source),
  });

  if (result.status === 'rejected') {
    return respond(ctx, habit, localDate, 'rejected', result.reason);
  }
  if (result.status === 'duplicate') {
    return respond(ctx, habit, localDate, 'duplicate', result.reason);
  }

  const changed = result.windows.filter((window, position) => {
    const before = windowRows[position];
    return (
      before !== undefined &&
      (before.filledValue !== window.filled_value || before.status !== window.status)
    );
  });

  const totalValue =
    result.allocations.reduce((sum, allocation) => sum + allocation.value, 0) + result.bonus_value;

  db.transaction((tx) => {
    tx.insert(events)
      .values({
        id: newId(),
        userId: user.id,
        habitId: habit.id,
        windowId: changed[0]?.id ?? null,
        tagId: target.tagId ?? null,
        deviceId: ctx.device?.id ?? null,
        value: totalValue,
        occurredAt,
        receivedAt: now,
        source: body.source as EventSource,
        clientEventId: body.client_event_id,
        status: 'applied',
        // Permanent, and deliberately so. The record has to be able to say that
        // a day was reconstructed rather than observed; an edit that leaves no
        // trace is indistinguishable from a tap that never needed one.
        correctedFor: body.correction?.for_date ?? null,
        enteredAt: body.correction ? Date.parse(body.correction.entered_at) : null,
        allocations: result.allocations,
      })
      .run();

    for (const window of changed) {
      tx.update(windows)
        .set({
          filledValue: window.filled_value,
          status: window.status,
          satisfiedAt: window.satisfied_at ?? null,
        })
        .where(eq(windows.id, window.id))
        .run();
    }

    // The tap answers whatever reminder prompted it. Without this every
    // reminder would count as ignored and the habit would auto-mute itself.
    tx.update(reminders)
      .set({ acknowledgedAt: now })
      .where(and(eq(reminders.habitId, habit.id), isNull(reminders.acknowledgedAt)))
      .run();
  });

  // Evaluated after the event is durable, so recognition can never be reported
  // for something that failed to record.
  const state = describeHabit(db, user, habit, localDate, now, { overLimit: result.over_limit });
  const unlocked = unlockAchievements(db, {
    user,
    habit,
    localDate,
    progress: state.progress,
    quota: state.quota,
    occurredAt,
    now,
  });

  return respond(ctx, habit, localDate, 'applied', undefined, result.over_limit, unlocked);
}

/**
 * The three limits a deliberate edit still has, or undefined when it has none.
 *
 * The envelope waives the backfill horizon. These are what remains, and each is
 * here for a different reason:
 *
 *  - **The date cross-check.** `for_date` is the client's own reading of which
 *    day it is editing; this recomputes it and refuses a disagreement. The two
 *    sides disagreeing about timezone or day start is a live open question, and
 *    without this it lands an edit silently on the wrong day.
 *  - **Never the future.** A window that has not opened cannot have been filled.
 *    Checked explicitly rather than left to `future_timestamp`, so the refusal
 *    can be written as what it is instead of surfacing as a clock-skew error.
 *  - **Never before the habit existed.** The phone already refuses this. Without
 *    the same rule here, a pre-creation edit produces a day the server counts
 *    and the phone does not, which is divergence that never heals.
 *
 * There is deliberately no maximum age and no per-day cap — see
 * docs/editing-a-past-day.md §2 for why both were argued rather than defaulted.
 */
function checkCorrection(
  ctx: LogEventContext,
  habit: HabitRow,
  correction: NonNullable<LogEventRequest['correction']>,
  resolved: string,
): string | undefined {
  const { user, now } = ctx;

  if (correction.for_date !== resolved) return 'correction_date_mismatch';
  if (correction.for_date > resolveLocalDate(now, user.timezone, user.dayStart)) {
    return 'correction_future_date';
  }
  if (correction.for_date < resolveLocalDate(habit.createdAt, user.timezone, user.dayStart)) {
    return 'correction_before_habit';
  }

  return undefined;
}

function resolveTarget(db: Db, user: UserRow, body: LogEventRequest): ResolvedTarget | null {
  if (body.tag_id) {
    const row = db
      .select({ binding: tagBindings, habit: habits })
      .from(tagBindings)
      .innerJoin(habits, eq(habits.id, tagBindings.habitId))
      .where(
        and(
          eq(tagBindings.tagId, body.tag_id),
          eq(tagBindings.userId, user.id),
          eq(tagBindings.active, true),
        ),
      )
      .get();

    if (!row) return null;
    return {
      habit: row.habit,
      tagId: body.tag_id,
      valueOverride: row.binding.valueOverride ?? undefined,
    };
  }

  const habit = db
    .select()
    .from(habits)
    .where(and(eq(habits.userId, user.id), eq(habits.key, body.habit_key ?? '')))
    .get();

  return habit ? { habit } : null;
}

/**
 * Only events close enough in time to be a bounced read of the same tap. The
 * engine decides whether that matters — deliberate entries are never debounced.
 */
function findRecentEvents(db: Db, habit: HabitRow, occurredAt: number): RecentEvent[] {
  const span = (habit.dedupeSeconds ?? 60) * 1000;
  if (span <= 0) return [];

  return db
    .select({
      client_event_id: events.clientEventId,
      source: events.source,
      occurred_at: events.occurredAt,
    })
    .from(events)
    .where(
      and(
        eq(events.habitId, habit.id),
        eq(events.status, 'applied'),
        gte(events.occurredAt, occurredAt - span),
        lte(events.occurredAt, occurredAt + span),
      ),
    )
    .all();
}

function respond(
  ctx: LogEventContext,
  habit: HabitRow,
  localDate: string,
  status: LogEventResponse['status'],
  reason?: string,
  overLimit = false,
  unlocked: AchievementPayload[] = [],
): LogEventResponse {
  const state = describeHabit(ctx.db, ctx.user, habit, localDate, ctx.now, { overLimit });

  return {
    status,
    unlocked,
    habit: {
      key: habit.key,
      name: habit.name,
      ...(habit.icon ? { icon: habit.icon } : {}),
      ...(habit.color ? { color: habit.color } : {}),
    },
    progress: toProgressPayload(state.progress),
    message: state.message,
    streak_days: state.streakDays,
    ...(reason ? { reason } : {}),
  };
}
