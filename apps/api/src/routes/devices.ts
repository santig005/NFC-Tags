import { registerDeviceRequestSchema, updateDeviceRequestSchema } from '@nfc-tags/schemas';
import { Hono } from 'hono';
import type { AuthEnv } from '../auth.js';
import type { Clock } from '../clock.js';
import type { Db } from '../db/client.js';
import { listDevices, registerDevice, toDeviceView, updateDevice } from '../services/devices.js';

export function devicesRoute(db: Db, clock: Clock) {
  const route = new Hono<AuthEnv>();

  route.get('/', (c) => {
    const { user } = c.get('auth');
    return c.json({ devices: listDevices(db, user).map(toDeviceView) });
  });

  /**
   * Adds another device to this account, authenticated by one that already
   * exists — a second phone, or a browser session. The token comes back once.
   */
  route.post('/', async (c) => {
    const raw: unknown = await c.req.json().catch(() => null);
    const parsed = registerDeviceRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400);
    }

    const { user } = c.get('auth');
    const { device, token } = registerDevice(db, user, parsed.data, clock());

    return c.json(
      {
        device_id: device.id,
        platform: device.platform,
        label: device.label,
        device_token: token,
      },
      201,
    );
  });

  /**
   * The warm path: a push token arrives from the OS after the app first asks
   * for permission, and changes on reinstall. Scoped to the calling device
   * because that is the only one whose token the caller can actually know.
   */
  route.patch('/me', async (c) => {
    const raw: unknown = await c.req.json().catch(() => null);
    const parsed = updateDeviceRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: 'invalid_request', issues: parsed.error.issues }, 400);
    }

    const { device } = c.get('auth');
    return c.json({ device: toDeviceView(updateDevice(db, device, parsed.data)) });
  });

  return route;
}
