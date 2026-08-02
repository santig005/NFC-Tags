import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { resolveLocalDate } from '@nfc-tags/core';
import type { Db } from '../db/client.js';
import type { AuthEnv } from '../auth.js';
import type { Clock } from '../clock.js';
import { habits, windows } from '../db/schema.js';
import { toProgressPayload } from '../domain/mappers.js';
import { describeHabit } from '../domain/state.js';

export function windowsRoute(db: Db, clock: Clock) {
  const route = new Hono<AuthEnv>();

  /**
   * "Not today."
   *
   * `skipped` is the escape hatch the streak rules already respect (design
   * §2.7): travel, illness, a day the habit genuinely does not apply. Without
   * somewhere to press it, the only way to survive one of those days was to
   * break a streak that was honestly earned — which is where people quit.
   */
  route.post('/:id/skip', (c) => {
    const { user } = c.get('auth');
    const now = clock();

    const row = db
      .select({ window: windows, habit: habits })
      .from(windows)
      .innerJoin(habits, eq(habits.id, windows.habitId))
      .where(and(eq(windows.id, c.req.param('id')), eq(windows.userId, user.id)))
      .get();

    if (!row) return c.json({ error: 'window_not_found' }, 404);

    // Skipping something already satisfied would quietly erase work that was
    // done. Refusing is not pedantry: the client's own state is stale, and
    // saying so is more useful than silently discarding the result.
    if (row.window.status === 'satisfied') {
      return c.json({ error: 'already_satisfied' }, 422);
    }

    if (row.window.status !== 'skipped') {
      db.update(windows).set({ status: 'skipped' }).where(eq(windows.id, row.window.id)).run();
    }

    const localDate = resolveLocalDate(now, user.timezone, user.dayStart);
    const state = describeHabit(db, user, row.habit, localDate, now);

    return c.json({
      window_id: row.window.id,
      status: 'skipped',
      habit: {
        key: row.habit.key,
        name: row.habit.name,
        ...(row.habit.icon ? { icon: row.habit.icon } : {}),
      },
      progress: toProgressPayload(state.progress),
      message: state.message,
      streak_days: state.streakDays,
    });
  });

  return route;
}
