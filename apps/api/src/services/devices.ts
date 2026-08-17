/**
 * Devices.
 *
 * A device is the unit of authority in this system — the tag proves nothing, so
 * the token a device holds is what says a tap belongs to someone. It is also
 * the only thing a push can be addressed to, which is why registering one
 * without a push token is normal rather than incomplete: the token arrives from
 * the OS after the app first asks for permission, and it changes on reinstall.
 *
 * Hence the split. Creating a device issues a bearer token exactly once;
 * updating one is the warm path that keeps its push token current.
 */

import type { DeviceView } from '@nfc-tags/schemas';
import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import type { DeviceRow, UserRow } from '../db/schema.js';
import { devices } from '../db/schema.js';
import { hashToken, newDeviceToken, newId } from '../ids.js';

export interface RegisterDeviceInput {
  platform: 'android' | 'ios' | 'web';
  label: string;
  push_token?: string | undefined;
}

export interface UpdateDeviceInput {
  label?: string | undefined;
  push_token?: string | null | undefined;
}

export function registerDevice(
  db: Db,
  user: UserRow,
  input: RegisterDeviceInput,
  now: number,
): { device: DeviceRow; token: string } {
  const token = newDeviceToken();
  const id = newId();

  db.insert(devices)
    .values({
      id,
      userId: user.id,
      platform: input.platform,
      label: input.label,
      pushToken: input.push_token ?? null,
      // Only the hash is kept, so a database dump cannot be replayed as a
      // logged-in phone.
      tokenHash: hashToken(token),
      lastSeenAt: null,
      createdAt: now,
    })
    .run();

  const device = db.select().from(devices).where(eq(devices.id, id)).get();
  if (!device) throw new Error('device vanished immediately after insert');

  return { device, token };
}

export function updateDevice(db: Db, device: DeviceRow, patch: UpdateDeviceInput): DeviceRow {
  db.update(devices)
    .set({
      ...(patch.label === undefined ? {} : { label: patch.label }),
      // `null` is meaningful and distinct from absent: it means "stop pushing to
      // me" rather than "leave it alone".
      ...(patch.push_token === undefined ? {} : { pushToken: patch.push_token }),
    })
    .where(eq(devices.id, device.id))
    .run();

  const updated = db.select().from(devices).where(eq(devices.id, device.id)).get();
  if (!updated) throw new Error('device vanished during update');
  return updated;
}

export function listDevices(db: Db, user: UserRow): DeviceRow[] {
  return (
    db
      .select()
      .from(devices)
      .where(eq(devices.userId, user.id))
      // `id` breaks the tie: two devices registered in the same millisecond are
      // ordinary once a client registers one programmatically.
      .orderBy(devices.createdAt, devices.id)
      .all()
  );
}

/** Never echoes the push token — only whether one is there to push to. */
export function toDeviceView(device: DeviceRow): DeviceView {
  return {
    device_id: device.id,
    platform: device.platform,
    label: device.label,
    pushable: device.pushToken !== null,
    last_seen_at: device.lastSeenAt === null ? null : new Date(device.lastSeenAt).toISOString(),
  };
}
