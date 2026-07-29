/**
 * Creates an account from a validated profile.
 *
 * This is the bridge between the declarative seed format and the database, and
 * it is what makes the project adoptable: someone clones the repo, writes a
 * profile, runs one command, and has a working account with tags to write.
 */

import { newDeviceToken, newId, newTagId, hashToken } from '../ids.js';
import { devices, habits, tagBindings, tags, users } from '../db/schema.js';
import type { Db } from '../db/client.js';
import type { Profile } from '@nfc-tags/schemas';

export interface SeedOptions {
  deviceLabel?: string;
  platform?: 'android' | 'ios' | 'web';
  /** Mint a tag for every habit that has none. A profile without tags is inert. */
  mintMissingTags?: boolean;
  /**
   * When the account came into existence. Defaults to the system clock, which
   * is right for the seed script and wrong for a test: without this, seeded
   * rows are stamped with the real time while everything else runs on a frozen
   * one, and anything ordered by `created_at` interleaves unpredictably.
   */
  now?: number;
}

export interface SeedResult {
  userId: string;
  deviceId: string;
  /** Shown once. Only its hash is stored. */
  deviceToken: string;
  tags: { habitKey: string; tagId: string; label?: string | undefined }[];
}

export function seedProfile(db: Db, profile: Profile, options: SeedOptions = {}): SeedResult {
  const {
    deviceLabel = 'Seeded device',
    platform = 'android',
    mintMissingTags = true,
    now = Date.now(),
  } = options;

  const userId = newId();
  const deviceId = newId();
  const deviceToken = newDeviceToken();
  const habitIdByKey = new Map<string, string>();
  const seededTags: SeedResult['tags'] = [];

  db.transaction((tx) => {
    tx.insert(users)
      .values({
        id: userId,
        timezone: profile.timezone,
        dayStart: profile.day_start,
        quietFrom: profile.quiet_hours?.from ?? null,
        quietTo: profile.quiet_hours?.to ?? null,
        createdAt: now,
      })
      .run();

    for (const habit of profile.habits) {
      const habitId = newId();
      habitIdByKey.set(habit.key, habitId);

      tx.insert(habits)
        .values({
          id: habitId,
          userId,
          key: habit.key,
          name: habit.name,
          icon: habit.icon ?? null,
          color: habit.color ?? null,
          type: habit.type,
          unit: habit.unit ?? null,
          targetValue: habit.target_value ?? null,
          stepValue: habit.step_value ?? null,
          schedule: habit.schedule,
          reminders: habit.reminders ?? null,
          dedupeSeconds: habit.dedupe_seconds,
          backfillHours: habit.backfill_hours,
          daysOfWeek: habit.days_of_week ?? null,
          active: habit.active,
          archivedAt: null,
          createdAt: now,
        })
        .run();
    }

    const bind = (tagId: string, habitKey: string, label?: string, valueOverride?: number): void => {
      const habitId = habitIdByKey.get(habitKey);
      if (!habitId) return;

      tx.insert(tags)
        .values({ id: tagId, label: label ?? null, createdAt: now })
        .onConflictDoNothing()
        .run();

      tx.insert(tagBindings)
        .values({
          id: newId(),
          tagId,
          userId,
          habitId,
          valueOverride: valueOverride ?? null,
          active: true,
          createdAt: now,
        })
        .run();

      seededTags.push({ habitKey, tagId, label });
    };

    for (const tag of profile.tags) {
      bind(tag.tag_id, tag.habit_key, tag.label, tag.value_override);
    }

    if (mintMissingTags) {
      const bound = new Set(profile.tags.map((tag) => tag.habit_key));
      for (const habit of profile.habits) {
        if (!bound.has(habit.key)) bind(newTagId(), habit.key, habit.name);
      }
    }

    tx.insert(devices)
      .values({
        id: deviceId,
        userId,
        platform,
        label: deviceLabel,
        pushToken: null,
        tokenHash: hashToken(deviceToken),
        lastSeenAt: null,
        createdAt: now,
      })
      .run();
  });

  return { userId, deviceId, deviceToken, tags: seededTags };
}
