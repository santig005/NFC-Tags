import type { DeviceView, RegisterDeviceResponse } from '@nfc-tags/schemas';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { devices } from '../src/db/schema.js';
import { at, createHarness } from './helpers.js';

type Harness = ReturnType<typeof createHarness>;

const harness = (): Harness => createHarness({ now: at('08:00') });

describe('POST /v1/devices', () => {
  it('issues a token for a second phone, once', async () => {
    const h = harness();
    const response = await h.post('/v1/devices', { platform: 'ios', label: 'Tablet' });

    expect(response.status).toBe(201);
    const body = (await response.json()) as RegisterDeviceResponse;
    expect(body.device_token).toBeTruthy();
    expect(body.label).toBe('Tablet');

    // The new token authenticates on its own.
    const asNewDevice = await h.app.request('/v1/today', {
      headers: { authorization: `Bearer ${body.device_token}` },
    });
    expect(asNewDevice.status).toBe(200);
  });

  it('stores only the hash of what it handed out', async () => {
    const h = harness();
    const body = (await (
      await h.post('/v1/devices', { platform: 'android', label: 'Spare' })
    ).json()) as RegisterDeviceResponse;

    const row = h.db.select().from(devices).where(eq(devices.id, body.device_id)).get();
    expect(row?.tokenHash).not.toBe(body.device_token);
    expect(row?.tokenHash).toHaveLength(64);
  });

  it('refuses to register without a token of its own', async () => {
    const h = harness();
    const response = await h.app.request('/v1/devices', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ platform: 'android', label: 'Intruder' }),
    });

    expect(response.status).toBe(401);
  });

  it('rejects a platform it cannot push to', async () => {
    expect((await harness().post('/v1/devices', { platform: 'toaster', label: 'x' })).status).toBe(
      400,
    );
  });
});

describe('PATCH /v1/devices/me', () => {
  it('accepts the push token the OS hands over after permission', async () => {
    // The reason registration does not demand one: it does not exist yet at
    // that point, and it changes on every reinstall.
    const h = harness();
    const response = await h.request('/v1/devices/me', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ push_token: 'ExponentPushToken[abc123]' }),
    });

    expect(response.status).toBe(200);
    expect(((await response.json()) as { device: DeviceView }).device.pushable).toBe(true);
  });

  it('lets a device say it cannot be pushed to any more', async () => {
    const h = harness();
    const patch = (body: unknown) =>
      h.request('/v1/devices/me', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    await patch({ push_token: 'ExponentPushToken[abc123]' });
    const cleared = await patch({ push_token: null });

    expect(((await cleared.json()) as { device: DeviceView }).device.pushable).toBe(false);
  });

  it('never echoes the token back', async () => {
    const h = harness();
    const response = await h.request('/v1/devices/me', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ push_token: 'ExponentPushToken[secret]' }),
    });

    expect(await response.text()).not.toContain('secret');
  });

  it('rejects an empty patch', async () => {
    const h = harness();
    const response = await h.request('/v1/devices/me', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });

    expect(response.status).toBe(400);
  });
});

describe('GET /v1/devices', () => {
  it('says which devices a reminder could actually reach', async () => {
    const h = harness();
    await h.post('/v1/devices', { platform: 'ios', label: 'Tablet', push_token: 'tok' });

    const body = (await (await h.request('/v1/devices')).json()) as { devices: DeviceView[] };

    expect(body.devices).toHaveLength(2);
    const byLabel = new Map(body.devices.map((device) => [device.label, device.pushable]));
    expect(byLabel.get('Tablet')).toBe(true);
    expect(byLabel.get('Seeded device')).toBe(false);
  });
});
