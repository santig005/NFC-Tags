import { calendarQuerySchema } from '@nfc-tags/schemas';
import { Hono } from 'hono';
import type { AuthEnv } from '../auth.js';
import type { Clock } from '../clock.js';
import type { Db } from '../db/client.js';
import { getCalendar } from '../services/calendar.js';

export function calendarRoute(db: Db, clock: Clock) {
  const route = new Hono<AuthEnv>();

  route.get('/', (c) => {
    const parsed = calendarQuerySchema.safeParse(c.req.query());
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400);
    }

    const { user } = c.get('auth');
    const result = getCalendar(db, user, clock(), parsed.data);
    if (!result.ok) {
      // A range the caller could fix is a 400; a habit that does not exist is a
      // 404, so a client can tell "try again differently" from "gone".
      const status = result.error === 'unknown_habit' ? 404 : 400;
      return c.json({ error: result.error, message: result.message }, status);
    }

    return c.json(result.calendar);
  });

  return route;
}
