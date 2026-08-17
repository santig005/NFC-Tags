import { Hono } from 'hono';
import type { AuthEnv } from '../auth.js';
import type { Clock } from '../clock.js';
import type { Db } from '../db/client.js';
import { exportSnapshot } from '../services/exportSnapshot.js';

export function exportRoute(db: Db, clock: Clock) {
  const route = new Hono<AuthEnv>();

  route.get('/', (c) => {
    const { user } = c.get('auth');
    return c.json(exportSnapshot(db, user, clock()));
  });

  return route;
}
