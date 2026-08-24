/**
 * Habit and schedule contracts.
 *
 * Beyond shape validation these encode the cross-field rules that would
 * otherwise surface as silently wrong behaviour: a habit whose type and
 * schedule disagree, or a divisible goal with nothing to divide by.
 */

import { z } from 'zod';
import { localTimeSchema, slugSchema, weekdaySchema } from './common.js';

export const habitTypeSchema = z.enum([
  'count',
  'deadline',
  'fixed_times',
  'limit',
  'periodic',
  'quota',
]);

export const eventSourceSchema = z.enum([
  'nfc',
  'widget',
  'manual',
  'notification',
  'shortcut',
  'api',
]);

export const windowStatusSchema = z.enum(['pending', 'satisfied', 'missed', 'skipped']);

export const scheduleSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('distributed'),
    /** `'wake'` defers the start to the user's actual wake time. */
    start: z.union([localTimeSchema, z.literal('wake')]),
    end: localTimeSchema,
    carry_over: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('deadline'),
    opens_at: localTimeSchema,
    due_at: localTimeSchema,
  }),
  z.object({
    kind: z.literal('fixed_times'),
    times: z.array(localTimeSchema).min(1).max(12),
    grace_minutes: z.number().int().positive().max(720).optional(),
  }),
  z.object({
    kind: z.literal('limit'),
    /**
     * Zero is allowed and is the point of the type: "no coffee after 16:00",
     * "no cigarettes" — quitting something entirely is the most common ceiling
     * anyone sets, and requiring a positive number would make it inexpressible.
     */
    max_value: z.number().min(0),
    window: z.literal('day'),
  }),
  z.object({
    kind: z.literal('periodic'),
    every_days: z.number().int().min(1).max(365),
    preferred_time: localTimeSchema.optional(),
  }),
  z.object({
    kind: z.literal('quota'),
    period: z.enum(['week', 'month']),
    target_count: z.number().int().min(1).max(100),
    week_starts_on: weekdaySchema.optional(),
    preferred_time: localTimeSchema.optional(),
  }),
]);

export const reminderConfigSchema = z.object({
  /**
   * Wall-clock times to nudge at while the window is still pending — the
   * natural way to say "remind me at 20:00 if I have not done it yet". When
   * present it replaces `offsets_minutes` entirely.
   */
  at: z.array(localTimeSchema).min(1).max(6).optional(),
  /**
   * Minutes relative to `due_at`; negative fires before, positive after.
   * Ignored by `quota` habits, whose cadence comes from how much of the period
   * is left — so the default is simply "at the deadline".
   */
  offsets_minutes: z.array(z.number().int().min(-1440).max(1440)).min(1).max(6).default([0]),
  max_per_window: z.number().int().min(0).max(10).optional(),
  max_per_day: z.number().int().min(0).max(50).optional(),
  respect_quiet_hours: z.boolean().optional(),
  escalate: z.boolean().optional(),
  auto_mute_after_ignored: z.number().int().min(1).max(20).optional(),
});

/**
 * Habit type and schedule kind are one-to-one. Keeping both fields makes the
 * intent readable, and validating the pairing removes a whole class of configs
 * that parse cleanly but generate the wrong windows.
 */
export const SCHEDULE_KIND_BY_HABIT_TYPE = {
  count: 'distributed',
  deadline: 'deadline',
  fixed_times: 'fixed_times',
  limit: 'limit',
  periodic: 'periodic',
  quota: 'quota',
} as const satisfies Record<
  z.infer<typeof habitTypeSchema>,
  z.infer<typeof scheduleSchema>['kind']
>;

export const habitDefinitionSchema = z
  .object({
    key: slugSchema,
    name: z.string().min(1).max(80),
    icon: z.string().max(8).optional(),
    color: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/, 'Expected a hex colour such as #4F9DDE')
      .optional(),
    type: habitTypeSchema,
    /**
     * Written in the **singular** — `dose`, `session`, `page`. Every message is
     * built from this, and the engine pluralises it against the actual count, so
     * a plural here produces "1 sessions". Symbols of measurement (`ml`, `kg`)
     * are left alone, since they are abbreviations rather than nouns.
     */
    unit: z.string().max(16).nullish(),
    target_value: z.number().positive().nullish(),
    step_value: z.number().positive().nullish(),
    schedule: scheduleSchema,
    reminders: reminderConfigSchema.optional(),
    /**
     * Which Health Connect record this habit also writes, when it writes one.
     *
     * Opt-in per habit and never inferred. Guessing from `unit` would be free
     * and wrong the day somebody measures a dose of medicine in millilitres:
     * that is a habit whose unit is a volume and which has nothing to do with
     * hydration, and the cost of being wrong is silently putting it in somebody's
     * health record.
     *
     * An enum with one member on purpose. Sleep and exercise are *readable* from
     * Health Connect, which would let a window close with no tap behind it — a
     * different feature needing a new `health` event source and a decision about
     * whether a sensor carries the authority a deliberate gesture does. Writing
     * is the half that is only ever additive.
     */
    health_record: z.enum(['hydration']).optional(),
    /**
     * How long after a hardware tap another tap of the same habit is treated as
     * a bounced read rather than a second entry.
     *
     * Ten seconds, and short on purpose. This exists for one thing: a phone
     * physically registering the same sticker twice, which happens within
     * milliseconds. Everything above that is the window swallowing entries
     * somebody meant — two glasses of water in a row at the same bottle is a
     * completely ordinary thing to do, and a minute-long window records one.
     *
     * It applies only to hardware taps. A manual entry is deliberate by
     * definition and is never debounced, however fast it arrives.
     */
    dedupe_seconds: z.number().int().min(0).max(3600).default(10),
    backfill_hours: z
      .number()
      .int()
      .min(0)
      .max(24 * 14)
      .default(36),
    days_of_week: z.array(weekdaySchema).min(1).max(7).optional(),
    active: z.boolean().default(true),
  })
  .superRefine((habit, ctx) => {
    const expectedKind = SCHEDULE_KIND_BY_HABIT_TYPE[habit.type];
    if (habit.schedule.kind !== expectedKind) {
      ctx.addIssue({
        code: 'custom',
        path: ['schedule', 'kind'],
        message: `A "${habit.type}" habit needs a "${expectedKind}" schedule, got "${habit.schedule.kind}"`,
      });
    }

    if (habit.schedule.kind === 'distributed') {
      if (habit.target_value != null && habit.step_value == null) {
        ctx.addIssue({
          code: 'custom',
          path: ['step_value'],
          message: 'A distributed goal needs a step_value to divide the target by',
        });
      }
      if (habit.step_value != null && habit.target_value == null) {
        ctx.addIssue({
          code: 'custom',
          path: ['target_value'],
          message: 'A step_value is only meaningful alongside a target_value',
        });
      }
      if (habit.schedule.start !== 'wake' && habit.schedule.start === habit.schedule.end) {
        ctx.addIssue({
          code: 'custom',
          path: ['schedule', 'end'],
          message: 'A distributed schedule cannot start and end at the same time',
        });
      }
    }

    if (habit.schedule.kind === 'deadline' && habit.schedule.opens_at === habit.schedule.due_at) {
      ctx.addIssue({
        code: 'custom',
        path: ['schedule', 'due_at'],
        message: 'A deadline cannot be due the moment it opens',
      });
    }

    if (habit.schedule.kind === 'quota') {
      const maxPerPeriod = habit.schedule.period === 'week' ? 7 : 31;
      if (habit.schedule.target_count > maxPerPeriod) {
        ctx.addIssue({
          code: 'custom',
          path: ['schedule', 'target_count'],
          message: `A ${habit.schedule.period}ly quota cannot exceed ${maxPerPeriod} — there are not enough days`,
        });
      }
    }

    if (habit.schedule.kind === 'fixed_times') {
      const unique = new Set(habit.schedule.times);
      if (unique.size !== habit.schedule.times.length) {
        ctx.addIssue({
          code: 'custom',
          path: ['schedule', 'times'],
          message: 'Duplicate times would generate overlapping windows',
        });
      }
    }
  });

export type Schedule = z.infer<typeof scheduleSchema>;
export type ReminderConfig = z.infer<typeof reminderConfigSchema>;
export type HabitDefinition = z.infer<typeof habitDefinitionSchema>;
export type HabitDefinitionInput = z.input<typeof habitDefinitionSchema>;
