/**
 * The declarative account seed.
 *
 * One profile describes a whole setup: timezone, day boundary, habits and the
 * tags bound to them. It doubles as the import/export format, which is what
 * lets someone adopt a configuration without inheriting anyone's data.
 */

import { z } from 'zod';
import {
  localTimeSchema,
  quietHoursSchema,
  slugSchema,
  tagIdSchema,
  timeZoneSchema,
} from './common.js';
import { habitDefinitionSchema } from './habit.js';

export const tagBindingSeedSchema = z.object({
  tag_id: tagIdSchema,
  habit_key: slugSchema,
  /** Where the sticker physically is, so it can be found and re-labelled. */
  label: z.string().max(80).optional(),
  /** Overrides the habit's step for this specific tag — a 250 ml glass, say. */
  value_override: z.number().positive().optional(),
});

export const profileSchema = z
  .object({
    $schema: z.string().optional(),
    timezone: timeZoneSchema,
    day_start: localTimeSchema.default('04:00'),
    quiet_hours: quietHoursSchema.optional(),
    habits: z.array(habitDefinitionSchema).min(1).max(50),
    tags: z.array(tagBindingSeedSchema).default([]),
  })
  .superRefine((profile, ctx) => {
    const seen = new Set<string>();
    profile.habits.forEach((habit, index) => {
      if (seen.has(habit.key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['habits', index, 'key'],
          message: `Duplicate habit key "${habit.key}"`,
        });
      }
      seen.add(habit.key);
    });

    // A tag pointing at a habit that does not exist would fail silently at the
    // worst moment: the user taps and nothing happens.
    profile.tags.forEach((tag, index) => {
      if (!seen.has(tag.habit_key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['tags', index, 'habit_key'],
          message: `Tag references unknown habit "${tag.habit_key}"`,
        });
      }
    });

    const tagIds = new Set<string>();
    profile.tags.forEach((tag, index) => {
      if (tagIds.has(tag.tag_id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['tags', index, 'tag_id'],
          message: `Duplicate tag_id "${tag.tag_id}"`,
        });
      }
      tagIds.add(tag.tag_id);
    });
  });

export type TagBindingSeed = z.infer<typeof tagBindingSeedSchema>;
export type Profile = z.infer<typeof profileSchema>;
export type ProfileInput = z.input<typeof profileSchema>;
