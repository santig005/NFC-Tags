/**
 * Notification payloads.
 *
 * A reminder is useless if acting on it takes five taps, so the payload carries
 * everything the action buttons need — habit, window, and the exact amount to
 * log. The phone can then record the entry from the notification shade without
 * opening the app, and queue it locally when there is no connectivity.
 */

import type { DueReminder } from '@nfc-tags/core';
import type { HabitRow } from '../db/schema.js';

export interface ReminderPayload {
  title: string;
  body: string;
  data: {
    habit_key: string;
    window_id: string;
    suggested_value: number | null;
    unit: string | null;
    reason: DueReminder['reason'];
    deep_link: string;
  };
  /** Maps to the notification category holding the log / snooze / skip actions. */
  category_id: 'HABIT_REMINDER';
  /** Per-window, so a server push and a local notification collapse into one. */
  collapse_key: string;
  priority: 'default' | 'high';
}

export function buildReminderPayload(
  reminder: DueReminder,
  habit: HabitRow,
  message: string,
): ReminderPayload {
  const params = new URLSearchParams({
    habit: reminder.habit_key,
    window: reminder.window_id,
  });
  if (reminder.suggested_value !== null) {
    params.set('value', String(reminder.suggested_value));
  }

  return {
    title: habit.icon ? `${habit.icon} ${habit.name}` : habit.name,
    body: message,
    data: {
      habit_key: reminder.habit_key,
      window_id: reminder.window_id,
      suggested_value: reminder.suggested_value,
      unit: habit.unit,
      reason: reminder.reason,
      deep_link: `nfctags://log?${params.toString()}`,
    },
    category_id: 'HABIT_REMINDER',
    collapse_key: `window:${reminder.window_id}`,
    priority: reminder.urgency === 'high' ? 'high' : 'default',
  };
}
