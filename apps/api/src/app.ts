import { Hono } from 'hono';
import { authMiddleware } from './auth.js';
import type { Clock } from './clock.js';
import { systemClock } from './clock.js';
import type { Db } from './db/client.js';
import { calendarRoute } from './routes/calendar.js';
import { devicesRoute } from './routes/devices.js';
import { eventsRoute } from './routes/events.js';
import { exportRoute } from './routes/export.js';
import { habitsRoute } from './routes/habits.js';
import { landingRoute } from './routes/landing.js';
import { summaryRoute } from './routes/summary.js';
import { tagsRoute } from './routes/tags.js';
import { todayRoute } from './routes/today.js';
import { windowsRoute } from './routes/windows.js';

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
  app.route('/v1/devices', devicesRoute(db, clock));
  app.route('/v1/events', eventsRoute(db, clock));
  app.route('/v1/export', exportRoute(db, clock));
  app.route('/v1/habits', habitsRoute(db, clock));
  app.route('/v1/summary', summaryRoute(db, clock));
  app.route('/v1/tags', tagsRoute(db, clock));
  app.route('/v1/today', todayRoute(db, clock));
  app.route('/v1/windows', windowsRoute(db, clock));

  // Outside `/v1`: these are pages for a browser, authenticated by cookie
  // rather than by bearer token, and their URLs are what gets written to a
  // sticker — so they stay short and unversioned.
  app.route('/', landingRoute(db, clock));

  return app;
}
