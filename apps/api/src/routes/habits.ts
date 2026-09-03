import { resolveLocalDate } from '@nfc-tags/core';
import { createHabitRequestSchema, updateHabitRequestSchema } from '@nfc-tags/schemas';
import { and, eq, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import type { AuthEnv } from '../auth.js';
import type { Clock } from '../clock.js';
import type { Db } from '../db/client.js';
import type { HabitRow, UserRow } from '../db/schema.js';
import { habits } from '../db/schema.js';
import { toProgressPayload } from '../domain/mappers.js';
import { describeHabit } from '../domain/state.js';
import { archiveHabit, createHabit, restoreHabit, updateHabit } from '../services/habits.js';

/**
 * The habit plus what it means today.
 *
 * Every write returns this rather than a bare row, so a client can show the
 * effect immediately instead of guessing what happened to today's progress and
 * re-fetching to find out.
 */
function stateOf(db: Db, habit: HabitRow, user: UserRow, now: number) {
  const localDate = resolveLocalDate(now, user.timezone, user.dayStart);
  const state = describeHabit(db, user, habit, localDate, now);

  return {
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

export function habitsRoute(db: Db, clock: Clock) {
  const route = new Hono<AuthEnv>();

  route.get('/', (c) => {
    const { user } = c.get('auth');
    const rows = db
      .select()
      .from(habits)
      .where(and(eq(habits.userId, user.id), isNull(habits.archivedAt)))
      .orderBy(habits.key)
      .all();

    return c.json({
      habits: rows.map((habit) => ({
        key: habit.key,
        name: habit.name,
        icon: habit.icon,
        color: habit.color,
        type: habit.type,
        unit: habit.unit,
        target_value: habit.targetValue,
        step_value: habit.stepValue,
        schedule: habit.schedule,
        reminders: habit.reminders,
        days_of_week: habit.daysOfWeek,
        active: habit.active,
        health_record: habit.healthRecord,
      })),
    });
  });

  /**
   * Adds a habit. Until this existed the only way in was the profile seed, which
   * always mints a new user — so growing an account meant orphaning its history.
   */
  route.post('/', async (c) => {
    const raw: unknown = await c.req.json().catch(() => null);
    const parsed = createHabitRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400);
    }

    const { user } = c.get('auth');
    const now = clock();
    const outcome = createHabit(db, user, parsed.data, now);

    if (outcome.status === 'conflict') {
      return c.json({ error: 'key_taken', reason: outcome.reason }, 409);
    }

    return c.json(stateOf(db, outcome.habit, user, now), 201);
  });

  /**
   * Archives rather than deletes. The habit's events and windows are days that
   * genuinely happened, and erasing them would destroy a streak somebody earned.
   */
  route.delete('/:key', (c) => {
    const { user } = c.get('auth');
    const now = clock();
    const outcome = archiveHabit(db, user, c.req.param('key'), now);

    if (outcome.status === 'not_found') {
      return c.json({ error: 'habit_not_found' }, 404);
    }

    return c.json({ status: outcome.status, key: outcome.habit.key }, 200);
  });

  /** What stops archiving being a one-way door. */
  route.post('/:key/restore', (c) => {
    const { user } = c.get('auth');
    const now = clock();
    const outcome = restoreHabit(db, user, c.req.param('key'));

    if (outcome.status === 'not_found') {
      return c.json({ error: 'habit_not_found' }, 404);
    }

    return c.json(stateOf(db, outcome.habit, user, now), 200);
  });

  route.patch('/:key', async (c) => {
    const raw: unknown = await c.req.json().catch(() => null);
    const parsed = updateHabitRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400);
    }

    const { user } = c.get('auth');
    const now = clock();
    const outcome = updateHabit(db, user, c.req.param('key'), parsed.data, now);

    if (outcome.status === 'not_found') {
      return c.json({ error: 'habit_not_found' }, 404);
    }
    if (outcome.status === 'rejected') {
      return c.json({ error: 'invalid_change', reason: outcome.reason }, 422);
    }

    return c.json(stateOf(db, outcome.habit, user, now));
  });

  return route;
}
