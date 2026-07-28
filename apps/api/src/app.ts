import { Hono } from 'hono';
import type { Db } from './db/client.js';
import { authMiddleware } from './auth.js';
import { systemClock } from './clock.js';
import type { Clock } from './clock.js';
import { calendarRoute } from './routes/calendar.js';
import { eventsRoute } from './routes/events.js';
import { habitsRoute } from './routes/habits.js';
import { todayRoute } from './routes/today.js';

export interface AppOptions {
  clock?: Clock;
}

/**
 * Builds the app without binding a port, so tests drive it through
 * `app.request()` with no network involved and a frozen clock.
 */
export function createApp(db: Db, options: AppOptions = {}) {
  const clock = options.clock ?? systemClock;
  const app = new Hono();

  app.get('/health', (c) => c.json({ ok: true }));

  app.use('/v1/*', authMiddleware(db));
  app.route('/v1/calendar', calendarRoute(db, clock));
  app.route('/v1/events', eventsRoute(db, clock));
  app.route('/v1/habits', habitsRoute(db, clock));
  app.route('/v1/today', todayRoute(db, clock));

  return app;
}
