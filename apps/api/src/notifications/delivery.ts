/**
 * Delivery transport.
 *
 * The decision of *whether* to interrupt someone is fully implemented and
 * tested; actually pushing the notification is a seam. Swapping the console
 * transport for Expo Push (which wraps FCM and APNs) touches only this file.
 */

import type { DeviceRow } from '../db/schema.js';
import type { ReminderPayload } from './payload.js';

export interface DeliveryResult {
  delivered: boolean;
  detail?: string;
}

export interface ReminderTransport {
  send(payload: ReminderPayload, devices: DeviceRow[]): Promise<DeliveryResult>;
}

/** Records what would have been sent. The default until push is configured. */
export const consoleTransport: ReminderTransport = {
  async send(payload, devices) {
    const targets = devices.filter((device) => device.pushToken).length;
    console.log(
      `[reminder] ${payload.title} — ${payload.body} (${targets} device${targets === 1 ? '' : 's'})`,
    );
    return {
      delivered: targets > 0,
      detail: targets === 0 ? 'no push tokens registered' : undefined,
    };
  },
};

/** Discards everything. Used by tests that only assert scheduling decisions. */
export const nullTransport: ReminderTransport = {
  async send() {
    return { delivered: true };
  },
};
