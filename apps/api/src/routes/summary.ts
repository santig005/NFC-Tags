import { summaryQuerySchema } from '@nfc-tags/schemas';
import { Hono } from 'hono';
import type { AuthEnv } from '../auth.js';
import type { Clock } from '../clock.js';
import type { Db } from '../db/client.js';
import { getWeeklySummary } from '../services/summary.js';

export function summaryRoute(db: Db, clock: Clock) {
  const route = new Hono<AuthEnv>();

  route.get('/', (c) => {
    const parsed = summaryQuerySchema.safeParse(c.req.query());
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400);
    }

    const { user } = c.get('auth');
    const result = getWeeklySummary(db, user, clock(), parsed.data);
    if (!result.ok) {
      return c.json({ error: result.error, message: result.message }, 400);
    }

    return c.json(result.summary);
  });

  return route;
}
