/**
 * Expo Push transport.
 *
 * One integration covering both FCM and APNs, which is the reason the design
 * picked Expo Push over talking to each vendor: this file is the only place
 * that knows a push service exists. The decision of *whether* to interrupt
 * someone was already complete and tested — this only carries it out.
 *
 * Two things here are not optional dressing.
 *
 * **Dead tokens are cleared.** A ticket answering `DeviceNotRegistered` means
 * the app was uninstalled or the token revoked. Left alone, the row keeps being
 * pushed to forever, and every reminder for that habit reports itself delivered
 * when nobody received anything. Clearing it also makes `pushable` honest.
 *
 * **Reminders expire.** A hydration nudge that surfaces three hours late is
 * noise, and noise is what makes people uninstall this class of app. A TTL
 * means the push service drops it rather than delivering it at a moment when
 * acting on it is meaningless.
 */

import { eq } from 'drizzle-orm';
import { devices } from '../db/schema.js';
import type { Db } from '../db/client.js';
import type { DeviceRow } from '../db/schema.js';
import type { ReminderPayload } from './payload.js';
import type { DeliveryResult, ReminderTransport } from './delivery.js';

const EXPO_SEND_URL = 'https://exp.host/--/api/v2/push/send';

/** Expo's documented ceiling for one request. */
const MAX_MESSAGES_PER_REQUEST = 100;

/**
 * How long a reminder stays worth delivering. An hour is generous for "you are
 * a serving behind" and short enough that a phone switched on at midnight does
 * not get yesterday evening's nudges.
 */
const DEFAULT_TTL_SECONDS = 60 * 60;

/**
 * The Android channel these land on. The app must create a channel with this id
 * or Android drops the notification silently on O and above.
 */
const ANDROID_CHANNEL_ID = 'habit-reminders';

export interface ExpoTransportOptions {
  db: Db;
  /** Injected so tests never touch the network. */
  fetch?: typeof globalThis.fetch;
  /** Required only when the project has Enhanced Security enabled. */
  accessToken?: string | undefined;
  ttlSeconds?: number;
}

interface ExpoTicket {
  status: 'ok' | 'error';
  id?: string;
  message?: string;
  details?: { error?: string };
}

export function createExpoTransport(options: ExpoTransportOptions): ReminderTransport {
  const { db, accessToken, ttlSeconds = DEFAULT_TTL_SECONDS } = options;
  const doFetch = options.fetch ?? globalThis.fetch;

  return {
    async send(payload: ReminderPayload, targets: DeviceRow[]): Promise<DeliveryResult> {
      const pushable = targets.filter((device) => device.pushToken !== null);
      if (pushable.length === 0) {
        return { delivered: false, detail: 'no push tokens registered' };
      }

      let accepted = 0;
      const problems: string[] = [];

      for (const batch of chunk(pushable, MAX_MESSAGES_PER_REQUEST)) {
        const messages = batch.map((device) => toExpoMessage(payload, device, ttlSeconds));

        let tickets: ExpoTicket[];
        try {
          tickets = await post(doFetch, messages, accessToken);
        } catch (cause) {
          // The push service being unreachable is not the user's problem and
          // not worth retrying here: the scheduler has already advanced this
          // window's cursor, and a stale nudge redelivered later is worse than
          // a missed one.
          problems.push(cause instanceof Error ? cause.message : String(cause));
          continue;
        }

        for (const [index, ticket] of tickets.entries()) {
          const device = batch[index];
          if (!device) continue;

          if (ticket.status === 'ok') {
            accepted += 1;
            continue;
          }

          problems.push(`${device.id}: ${ticket.details?.error ?? ticket.message ?? 'error'}`);

          if (ticket.details?.error === 'DeviceNotRegistered') {
            clearPushToken(db, device.id);
          }
        }
      }

      return {
        delivered: accepted > 0,
        ...(problems.length > 0 ? { detail: problems.join('; ').slice(0, 500) } : {}),
      };
    },
  };
}

function toExpoMessage(
  payload: ReminderPayload,
  device: DeviceRow,
  ttlSeconds: number,
): Record<string, unknown> {
  return {
    to: device.pushToken,
    title: payload.title,
    body: payload.body,
    data: payload.data,
    sound: 'default',
    priority: payload.priority,
    // Expo's name for what the payload calls a collapse key: a second push for
    // the same window replaces the first rather than stacking beside it.
    collapseId: payload.collapse_key,
    // Carries the log / snooze / skip buttons, so a reminder can be acted on
    // without opening the app.
    categoryId: payload.category_id,
    channelId: ANDROID_CHANNEL_ID,
    ttl: ttlSeconds,
  };
}

async function post(
  doFetch: typeof globalThis.fetch,
  messages: Record<string, unknown>[],
  accessToken: string | undefined,
): Promise<ExpoTicket[]> {
  const response = await doFetch(EXPO_SEND_URL, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
    },
    body: JSON.stringify(messages),
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`expo push responded ${response.status}: ${text.slice(0, 200)}`);
  }

  const parsed = JSON.parse(text) as { data?: ExpoTicket[]; errors?: { message?: string }[] };
  if (parsed.errors?.length) {
    throw new Error(parsed.errors.map((error) => error.message ?? 'unknown').join('; '));
  }

  return parsed.data ?? [];
}

/**
 * Best effort, and deliberately not awaited into the delivery result: failing
 * to tidy up a stale token must not turn a delivered reminder into a failed
 * one.
 */
function clearPushToken(db: Db, deviceId: string): void {
  try {
    db.update(devices).set({ pushToken: null }).where(eq(devices.id, deviceId)).run();
  } catch (error) {
    console.error(`could not clear push token for device ${deviceId}`, error);
  }
}

function chunk<T>(items: T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    batches.push(items.slice(index, index + size));
  }
  return batches;
}
