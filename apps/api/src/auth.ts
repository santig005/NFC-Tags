/**
 * Bearer token authentication.
 *
 * Authority comes from the device, never from the tag. A cloned sticker yields
 * a `tag_id` that does nothing without a token, which is what makes it safe to
 * write a plain identifier onto a chip anyone can read.
 */

import { eq } from 'drizzle-orm';
import { createMiddleware } from 'hono/factory';
import type { Db } from './db/client.js';
import type { DeviceRow, UserRow } from './db/schema.js';
import { devices, users } from './db/schema.js';
import { hashToken } from './ids.js';

export interface AuthEnv {
  Variables: {
    auth: { user: UserRow; device: DeviceRow };
  };
}

export function authMiddleware(db: Db) {
  return createMiddleware<AuthEnv>(async (c, next) => {
    const header = c.req.header('authorization');
    if (!header?.startsWith('Bearer ')) {
      return c.json({ error: 'unauthorized' }, 401);
    }

    const device = db
      .select()
      .from(devices)
      .where(eq(devices.tokenHash, hashToken(header.slice('Bearer '.length))))
      .get();

    if (!device) {
      return c.json({ error: 'unauthorized' }, 401);
    }

    const user = db.select().from(users).where(eq(users.id, device.userId)).get();
    if (!user) {
      return c.json({ error: 'unauthorized' }, 401);
    }

    // Cheap enough to write on every request, and it is what tells you which
    // device has gone quiet when reminders stop arriving.
    db.update(devices).set({ lastSeenAt: Date.now() }).where(eq(devices.id, device.id)).run();

    c.set('auth', { user, device });
    await next();
    return;
  });
}
