/**
 * The one file that knows reminders are delivered by a platform.
 *
 * Everything in [reminders.ts](reminders.ts) is a plan and runs in Node; this
 * turns a plan into alarms the system holds. The split is the same one
 * `LabelSink` and `SpoolSource` use, and it exists for the same reason — the
 * interesting half is the arithmetic about which nudge is deserved, and that
 * half should not need a device to test.
 *
 * **Why the library rather than `AlarmManager` directly.** An earlier design
 * wrote the plan to `reminders.json` for Kotlin to read and register, to keep
 * `expo-notifications` off the startup path the tap is measured against. The
 * measurement says there is room — 109 ms of a 300 ms budget — and the native
 * version was roughly three hundred lines that could only be verified by
 * building onto a phone. If the stopwatch in *Settings → Diagnostics* ever says
 * the tap regressed, the way back costs only this file: the plan is unchanged.
 *
 * **What the library is trusted with, and it is not nothing:** persisting
 * scheduled notifications across a reboot, which a bare `AlarmManager` alarm
 * does not survive.
 */

import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import type { ReminderEntry, ReminderScheduler, ScheduledReminder } from './reminders';

/**
 * Deliberately the same id the server's push transport targets.
 *
 * If a push reminder ever returns, it lands in the channel the person has
 * already tuned rather than in a second one that means the same thing.
 */
export const REMINDER_CHANNEL_ID = 'habit-reminders';

/**
 * Marks a scheduled notification as a reminder of ours.
 *
 * Reconciliation cancels everything it does not recognise, so anything the app
 * schedules for another purpose has to be invisible to it. Keyed rather than
 * inferred from the content, because a title is a habit's name and a habit
 * could be called anything.
 */
const MARKER = 'nfc_tags_reminder';

interface ReminderData {
  [MARKER]: true;
  id: string;
  habit_key: string;
  /** The library types the payload as an open record; this satisfies it. */
  [key: string]: unknown;
}

/**
 * Sets up delivery. Idempotent, and cheap enough to call on every launch.
 *
 * The channel has to exist before the first notification is posted into it: on
 * Android O and later a notification naming a channel that was never created is
 * dropped silently, which is the failure that leaves someone concluding the
 * feature does not work.
 */
export async function prepareNotifications(): Promise<void> {
  Notifications.setNotificationHandler({
    // A reminder that arrives while the app is open is still worth showing —
    // the person may be looking at a different screen, and the alternative is a
    // nudge that silently does not happen precisely when they are using the app.
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: false,
    }),
  });

  if (Platform.OS !== 'android') return;

  await Notifications.setNotificationChannelAsync(REMINDER_CHANNEL_ID, {
    name: 'Habit reminders',
    // High rather than default: this is the one interruption the product
    // exists to make, and it is already rate-limited by the engine's quiet
    // hours and per-day caps rather than by being quiet at the system level.
    importance: Notifications.AndroidImportance.HIGH,
    vibrationPattern: [0, 180],
  });
}

/**
 * The platform, as the planner sees it.
 *
 * Timing is the library's call. On Android it registers through `AlarmManager`
 * and a phone in Doze may hold a nudge until the next maintenance window —
 * minutes, not hours, and irrelevant for "you have not had any water". Exact
 * alarms would need a permission Android 14 denies by default outside clock and
 * calendar apps, and buying that precision is not worth the grant.
 */
export function expoScheduler(): ReminderScheduler {
  return {
    async scheduled(): Promise<ScheduledReminder[]> {
      const requests = await Notifications.getAllScheduledNotificationsAsync();

      return requests.flatMap((request) => {
        const data = request.content.data as Partial<ReminderData> | null | undefined;
        if (!data?.[MARKER] || typeof data.id !== 'string') return [];
        return [{ id: data.id, handle: request.identifier }];
      });
    },

    async schedule(entry: ReminderEntry): Promise<void> {
      const data: ReminderData = {
        [MARKER]: true,
        id: entry.id,
        habit_key: entry.habit_key,
      };

      await Notifications.scheduleNotificationAsync({
        content: { title: entry.title, body: entry.body, data },
        trigger: {
          type: Notifications.SchedulableTriggerInputTypes.DATE,
          date: entry.at,
          channelId: REMINDER_CHANNEL_ID,
        },
      });
    },

    async cancel(handle: string): Promise<void> {
      await Notifications.cancelScheduledNotificationAsync(handle);
    },
  };
}
