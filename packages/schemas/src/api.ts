/**
 * Wire contracts for the API.
 *
 * `POST /v1/events` is the one endpoint everything else exists to serve, so its
 * request stays small enough to be produced by an iOS shortcut by hand, and its
 * response carries a ready-to-display message so no client has to build one.
 */

import { z } from 'zod';
import { isoDateTimeSchema, slugSchema, tagIdSchema } from './common.js';
import { eventSourceSchema } from './habit.js';

export const logEventRequestSchema = z
  .object({
    /** Client-generated idempotency key: retries and double presses collapse. */
    client_event_id: z.string().min(8).max(128),
    tag_id: tagIdSchema.optional(),
    habit_key: slugSchema.optional(),
    device_id: z.uuid().optional(),
    value: z.number().positive().max(1_000_000).optional(),
    source: eventSourceSchema.default('api'),
    /** Defaults to server receipt time when omitted. */
    occurred_at: isoDateTimeSchema.optional(),
  })
  .refine((body) => Boolean(body.tag_id) !== Boolean(body.habit_key), {
    path: ['tag_id'],
    message: 'Provide exactly one of tag_id or habit_key',
  });

export const logEventBatchRequestSchema = z.object({
  /** Bounded so an offline queue drain cannot become an unbounded request. */
  events: z.array(logEventRequestSchema).min(1).max(200),
});

export const eventOutcomeSchema = z.enum(['applied', 'duplicate', 'unbound', 'rejected']);

export const progressSchema = z.object({
  done: z.number(),
  target: z.number().nullable(),
  unit: z.string().nullable(),
  behind_by: z.number(),
  remaining: z.number().nullable(),
  next_due_at: isoDateTimeSchema.nullable(),
  windows_satisfied: z.number().int().min(0),
  windows_total: z.number().int().min(0),
});

export const habitSummarySchema = z.object({
  key: slugSchema,
  name: z.string(),
  icon: z.string().optional(),
  color: z.string().optional(),
});

export const achievementSchema = z.object({
  code: z.enum(['first_log', 'goal_met', 'streak', 'personal_best', 'comeback', 'quota_complete']),
  title: z.string(),
  detail: z.string(),
});

export const logEventResponseSchema = z.object({
  status: eventOutcomeSchema,
  habit: habitSummarySchema.optional(),
  progress: progressSchema.optional(),
  /** Always present, always displayable as-is. */
  message: z.string(),
  streak_days: z.number().int().min(0).optional(),
  /**
   * Anything newly earned by this tap, so the phone can show it in the same
   * toast without a second round trip.
   */
  unlocked: z.array(achievementSchema).default([]),
  /** Set when `status` is `rejected` or `duplicate`, for debugging. */
  reason: z.string().optional(),
});

export const todayHabitSchema = z.object({
  habit: habitSummarySchema,
  progress: progressSchema,
  message: z.string(),
  current_window_id: z.string().nullable(),
  streak_days: z.number().int().min(0),
});

export const todayResponseSchema = z.object({
  local_date: z.string(),
  timezone: z.string(),
  habits: z.array(todayHabitSchema),
});

export const registerDeviceRequestSchema = z.object({
  platform: z.enum(['android', 'ios', 'web']),
  label: z.string().min(1).max(80),
  push_token: z.string().min(1).max(512).optional(),
});

export const bindTagRequestSchema = z.object({
  habit_key: slugSchema,
  label: z.string().max(80).optional(),
  value_override: z.number().positive().optional(),
});

export type LogEventRequest = z.infer<typeof logEventRequestSchema>;
export type LogEventRequestInput = z.input<typeof logEventRequestSchema>;
export type LogEventResponse = z.infer<typeof logEventResponseSchema>;
export type AchievementPayload = z.infer<typeof achievementSchema>;
export type LogEventBatchRequest = z.infer<typeof logEventBatchRequestSchema>;
export type ProgressPayload = z.infer<typeof progressSchema>;
export type TodayResponse = z.infer<typeof todayResponseSchema>;
export type RegisterDeviceRequest = z.infer<typeof registerDeviceRequestSchema>;
export type BindTagRequest = z.infer<typeof bindTagRequestSchema>;
