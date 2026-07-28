import { Hono } from 'hono';
import { and, eq, isNull } from 'drizzle-orm';
import { resolveLocalDate } from '@nfc-tags/core';
import { updateHabitRequestSchema } from '@nfc-tags/schemas';
import type { Db } from '../db/client.js';
import type { AuthEnv } from '../auth.js';
import type { Clock } from '../clock.js';
import { habits } from '../db/schema.js';
import { toProgressPayload } from '../domain/mappers.js';
import { describeHabit } from '../domain/state.js';
import { updateHabit } from '../services/habits.js';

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
      })),
    });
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

    const localDate = resolveLocalDate(now, user.timezone, user.dayStart);
    const state = describeHabit(db, outcome.habit, localDate, now);

    // Returning the rebuilt state means the client can show the effect of the
    // edit immediately, rather than guessing what happened to today's progress.
    return c.json({
      habit: {
        key: outcome.habit.key,
        name: outcome.habit.name,
        ...(outcome.habit.icon ? { icon: outcome.habit.icon } : {}),
        ...(outcome.habit.color ? { color: outcome.habit.color } : {}),
      },
      progress: toProgressPayload(state.progress),
      message: state.message,
      streak_days: state.streakDays,
    });
  });

  return route;
}
