/**
 * Wire contracts for the API.
 *
 * `POST /v1/events` is the one endpoint everything else exists to serve, so its
 * request stays small enough to be produced by an iOS shortcut by hand, and its
 * response carries a ready-to-display message so no client has to build one.
 */

import { z } from 'zod';
import {
  isoDateTimeSchema,
  localDateSchema,
  slugSchema,
  tagIdSchema,
  weekdaySchema,
} from './common.js';
import type { HabitDefinition } from './habit.js';
import {
  eventSourceSchema,
  habitDefinitionSchema,
  habitTypeSchema,
  reminderConfigSchema,
  scheduleSchema,
} from './habit.js';

/**
 * The envelope that turns an old-dated entry into a deliberate edit.
 *
 * Its *presence* is the authorisation: it waives the backfill horizon and
 * nothing else. That is safe only because no automatic path can build one — the
 * Android spool contract has three keys, `toQueuedEvent` hardcodes `nfc`, and
 * `logManual` builds no such field. A machine cannot produce a correction; only
 * a screen can. See docs/editing-a-past-day.md §1.
 */
export const correctionSchema = z.object({
  /**
   * The local date being corrected, as the *client* resolved it.
   *
   * A cross-check rather than decoration. The server recomputes the date from
   * `occurred_at` and refuses a disagreement, which turns the one bug class that
   * would land an edit silently on the wrong day — the two sides disagreeing
   * about timezone or day start — into a loud refusal.
   */
  for_date: localDateSchema,
  /**
   * When the assertion was made, which is not when it arrives.
   *
   * `received_at` already exists but is the drain time, and a correction made
   * offline can drain days later. Only the device knows this.
   */
  entered_at: isoDateTimeSchema,
});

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
    /** Present only on a hand-made edit to a past day. */
    correction: correctionSchema.optional(),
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
  /**
   * What kind of habit this is, for a client deciding how to *draw* progress.
   *
   * The numbers beside it are not enough on their own, and a ceiling is why: a
   * `limit` habit's `target` is the most you may have, so `done / target`
   * approaching 1 means approaching failure, and anything that fills a bar with
   * it draws hitting your coffee limit as an achievement. Nothing else in
   * `progress` distinguishes that case.
   *
   * Optional so a payload cached by an older build still parses, and so the
   * absence reads as "fall back to counting windows" rather than as an error.
   */
  type: habitTypeSchema.optional(),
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

/**
 * Undoing a record.
 *
 * `already_voided` is a success rather than an error: a second undo of the same
 * entry — a double-pressed button, a retried request — must not read as a
 * failure when the desired state is already the actual one.
 */
export const voidOutcomeSchema = z.enum(['voided', 'already_voided']);

export const voidEventResponseSchema = z.object({
  status: voidOutcomeSchema,
  habit: habitSummarySchema,
  /** Recomputed, so the caller can correct what it is showing without a reload. */
  progress: progressSchema,
  message: z.string(),
  streak_days: z.number().int().min(0),
});

/**
 * One recorded entry, as a list the user can act on.
 *
 * `/v1/today` answers "how am I doing", which is a different question from "what
 * did I log": progress is an aggregate, and you cannot undo an aggregate. This is
 * the shape a screen needs to show the day's taps and let one of them be removed.
 *
 * Voided entries are included and flagged rather than hidden. The server has no
 * business deciding that an undone entry is not worth seeing, and a client that
 * wants a clean list can filter one boolean.
 */
export const eventEntrySchema = z.object({
  /** The key an undo is addressed by. */
  client_event_id: z.string(),
  habit_key: slugSchema,
  habit_name: z.string(),
  value: z.number(),
  unit: z.string().nullable(),
  occurred_at: isoDateTimeSchema,
  source: eventSourceSchema,
  tag_id: z.string().nullable(),
  voided: z.boolean(),
  /**
   * The date this entry was filed against by hand, or null for an ordinary tap.
   *
   * Kept apart from `occurred_at` because they answer different questions: the
   * timestamp says when the thing happened, this says that a person asserted it
   * afterwards. A list that cannot show the difference is a list that quietly
   * presents reconstruction as observation.
   */
  corrected_for: localDateSchema.nullable().default(null),
  /** When the correction was made, not when it reached the server. */
  entered_at: isoDateTimeSchema.nullable().default(null),
});

export const eventListQuerySchema = z.object({
  /** Defaults to today in the user's timezone. */
  date: localDateSchema.optional(),
  habit: slugSchema.optional(),
});

export const eventListResponseSchema = z.object({
  local_date: localDateSchema,
  timezone: z.string(),
  /** Most recent first: the entry most likely to be a mistake is the last one. */
  entries: z.array(eventEntrySchema),
});

/**
 * One window as a client draws it.
 *
 * The counts in `progress` say how much of the plan happened; this says *when*,
 * and which one was missed. That is the difference between a progress bar and a
 * picture of the day — "3 of 5" cannot show that the shortfall was at noon and
 * there are two chances left before eight.
 */
export const todayWindowSchema = z.object({
  id: z.string(),
  index: z.number().int().min(0),
  opens_at: isoDateTimeSchema,
  due_at: isoDateTimeSchema,
  /** `null` on a check-off window: any positive value completes it. */
  expected_value: z.number().nullable(),
  filled_value: z.number(),
  status: z.enum(['pending', 'satisfied', 'missed', 'skipped']),
});

export const todayHabitSchema = z.object({
  habit: habitSummarySchema,
  progress: progressSchema,
  message: z.string(),
  current_window_id: z.string().nullable(),
  streak_days: z.number().int().min(0),
  /** In index order. Empty when the habit does not apply today. */
  windows: z.array(todayWindowSchema).default([]),
});

export const todayResponseSchema = z.object({
  local_date: z.string(),
  timezone: z.string(),
  /**
   * The user's day boundary, `HH:MM`.
   *
   * Sent because `local_date` alone does not let a client work out whether the
   * payload is still about today: at 01:00 under a 04:00 day start the current
   * day is yesterday's date, so comparing calendar dates would call a live
   * answer stale every night. With this the client can resolve the same logical
   * date the server did.
   *
   * Optional only so that a payload cached by an older build still parses.
   */
  day_start: z.string().optional(),
  habits: z.array(todayHabitSchema),
});

export const registerDeviceRequestSchema = z.object({
  platform: z.enum(['android', 'ios', 'web']),
  label: z.string().min(1).max(80),
  push_token: z.string().min(1).max(512).optional(),
});

/**
 * Creating a habit on an account that already exists.
 *
 * Deliberately the same definition the profile seed uses, so the cross-field
 * rules are enforced once rather than drifting between the two ways in. The seed
 * always mints a new user, which makes it useless for adding a habit to a live
 * account: everything already recorded would stay behind under the old id.
 */
export const createHabitRequestSchema = habitDefinitionSchema;

/**
 * What `GET /v1/habits` answers: the current configuration, as of now.
 *
 * Deliberately not versioned and deliberately not the whole definition. This is
 * a listing for a settings screen — what the habit *is* right now — so it says
 * nothing about what any past day was asked for. That question is answered by
 * the plan on a version, and mixing the two here would invite a screen to draw
 * history from a config listing.
 */
export const habitListResponseSchema = z.object({
  habits: z.array(
    z.object({
      key: slugSchema,
      name: z.string(),
      icon: z.string().nullish(),
      color: z.string().nullish(),
      type: habitTypeSchema,
      unit: z.string().nullish(),
      target_value: z.number().nullish(),
      step_value: z.number().nullish(),
      schedule: scheduleSchema,
      reminders: reminderConfigSchema.nullish(),
      days_of_week: z.array(weekdaySchema).nullish(),
      active: z.boolean(),
      health_record: z.enum(['hydration']).nullish(),
    }),
  ),
});

/**
 * Editing a habit. Every field is optional, but the habit's `type` is absent on
 * purpose: changing "hydration, five times a day" into "gym, three times a
 * week" is not an edit, it is a different habit with a different history.
 */
export const updateHabitRequestSchema = z
  .object({
    name: z.string().min(1).max(80).optional(),
    icon: z.string().max(8).nullish(),
    color: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/, 'Expected a hex colour such as #4F9DDE')
      .nullish(),
    unit: z.string().max(16).nullish(),
    target_value: z.number().positive().nullish(),
    step_value: z.number().positive().nullish(),
    schedule: scheduleSchema.optional(),
    reminders: reminderConfigSchema.nullish(),
    dedupe_seconds: z.number().int().min(0).max(3600).optional(),
    backfill_hours: z
      .number()
      .int()
      .min(0)
      .max(24 * 14)
      .optional(),
    days_of_week: z.array(weekdaySchema).min(1).max(7).nullish(),
    active: z.boolean().optional(),
    health_record: z.enum(['hydration']).nullish(),
  })
  .refine((patch) => Object.values(patch).some((value) => value !== undefined), {
    message: 'Provide at least one field to change',
  });

export const bindTagRequestSchema = z.object({
  habit_key: slugSchema,
  label: z.string().max(80).optional(),
  /** Lets one sticker mean a 250 ml glass while another means a 500 ml bottle. */
  value_override: z.number().positive().optional(),
});

export const tagViewSchema = z.object({
  tag_id: tagIdSchema,
  habit_key: slugSchema.nullable(),
  label: z.string().nullable(),
  value_override: z.number().nullable(),
  /** A retired binding is kept, so events already logged keep their provenance. */
  active: z.boolean(),
  /**
   * When this sticker last recorded anything, or `null` if it never has.
   *
   * This is how a client answers "which ones have I written yet?" without
   * storing a flag that lies the moment it is ticked in advance. A tag that has
   * never been tapped is unwritten, mis-written or unstuck — and all three want
   * the same thing from the user. Tapping one after writing it is verification
   * rather than trust, and it was a step worth taking anyway.
   */
  last_event_at: isoDateTimeSchema.nullable().default(null),
});

export const tagListResponseSchema = z.object({ tags: z.array(tagViewSchema) });

export type TagView = z.infer<typeof tagViewSchema>;
export type TagListResponse = z.infer<typeof tagListResponseSchema>;

/**
 * Registering another device. The token comes back exactly once — only its hash
 * is stored — which is the same contract the seed script prints under.
 */
export const registerDeviceResponseSchema = z.object({
  device_id: z.uuid(),
  platform: z.enum(['android', 'ios', 'web']),
  label: z.string(),
  /** Shown once, never retrievable again. */
  device_token: z.string(),
});

/** Updating the device already authenticated, which is where a push token lands. */
export const updateDeviceRequestSchema = z
  .object({
    label: z.string().min(1).max(80).optional(),
    /** `null` clears it — the device is still known, just not pushable. */
    push_token: z.string().min(1).max(512).nullish(),
  })
  .refine((patch) => Object.values(patch).some((value) => value !== undefined), {
    message: 'Provide at least one field to change',
  });

export const deviceViewSchema = z.object({
  device_id: z.uuid(),
  platform: z.enum(['android', 'ios', 'web']),
  label: z.string(),
  /** Whether a push can reach it, without ever echoing the token itself. */
  pushable: z.boolean(),
  last_seen_at: isoDateTimeSchema.nullable(),
});

export type RegisterDeviceResponse = z.infer<typeof registerDeviceResponseSchema>;
export type UpdateDeviceRequest = z.infer<typeof updateDeviceRequestSchema>;
export type DeviceView = z.infer<typeof deviceViewSchema>;

export type Correction = z.infer<typeof correctionSchema>;
export type LogEventRequest = z.infer<typeof logEventRequestSchema>;
export type LogEventRequestInput = z.input<typeof logEventRequestSchema>;
export type LogEventResponse = z.infer<typeof logEventResponseSchema>;
export type AchievementPayload = z.infer<typeof achievementSchema>;
export type LogEventBatchRequest = z.infer<typeof logEventBatchRequestSchema>;
export type VoidEventResponse = z.infer<typeof voidEventResponseSchema>;
export type EventEntry = z.infer<typeof eventEntrySchema>;
export type EventListQuery = z.infer<typeof eventListQuerySchema>;
export type EventListResponse = z.infer<typeof eventListResponseSchema>;
export type ProgressPayload = z.infer<typeof progressSchema>;
export type TodayResponse = z.infer<typeof todayResponseSchema>;
export type TodayHabit = z.infer<typeof todayHabitSchema>;
export type TodayWindow = z.infer<typeof todayWindowSchema>;
export type RegisterDeviceRequest = z.infer<typeof registerDeviceRequestSchema>;
export type BindTagRequest = z.infer<typeof bindTagRequestSchema>;
export type UpdateHabitRequest = z.infer<typeof updateHabitRequestSchema>;
export type UpdateHabitRequestInput = z.input<typeof updateHabitRequestSchema>;
export type HabitListResponse = z.infer<typeof habitListResponseSchema>;
export type CreateHabitRequest = z.infer<typeof createHabitRequestSchema>;
export type CreateHabitRequestInput = z.input<typeof createHabitRequestSchema>;

/**
 * `GET /v1/calendar` — per-day history for a heatmap.
 *
 * Both bounds are optional so the common call is parameterless; the server
 * decides the default span rather than every client inventing its own.
 */
export const calendarQuerySchema = z.object({
  habit: slugSchema.optional(),
  from: localDateSchema.optional(),
  to: localDateSchema.optional(),
});

/**
 * `none` is not a failure: it means the habit did not apply that day, which is
 * why it is a status of its own rather than a zero-valued `missed`. A heatmap
 * leaves those cells blank and the completion rate ignores them entirely.
 */
export const dayStatusSchema = z.enum(['complete', 'partial', 'missed', 'none']);

export const calendarDaySchema = z.object({
  local_date: localDateSchema,
  status: dayStatusSchema,
  done: z.number(),
  target: z.number().nullable(),
  windows_total: z.number().int().min(0),
  windows_satisfied: z.number().int().min(0),
});

export const calendarHabitSchema = z.object({
  habit: habitSummarySchema,
  /** Anchored on today, not on the requested range — "current" means current. */
  current_streak: z.number().int().min(0),
  best_streak: z.number().int().min(0),
  /** Fraction 0..1 of the days in range on which the habit applied. */
  completion_rate: z.number().min(0).max(1),
  /** Every date in the range, in order, with no gaps. */
  days: z.array(calendarDaySchema),
});

export const calendarResponseSchema = z.object({
  from: localDateSchema,
  to: localDateSchema,
  timezone: z.string(),
  habits: z.array(calendarHabitSchema),
});

/**
 * `GET /v1/summary` — one week per habit, against the week before it.
 *
 * The comparison is the payload's reason for existing. A bare "5 of 7 days" is
 * a number; "5 of 7 days, down from 7" is the only signal in the system that
 * can see a habit being quietly abandoned.
 */
export const summaryQuerySchema = z.object({
  /** Any date inside the week wanted. Defaults to the current week. */
  week: localDateSchema.optional(),
});

export const weeklyTrendSchema = z.enum(['new', 'improved', 'held', 'slipped', 'dormant']);

/** Graded, so total silence outranks a wobble instead of sharing one flag. */
export const attentionLevelSchema = z.enum(['none', 'watch', 'urgent']);

export const summaryHabitSchema = z.object({
  habit: habitSummarySchema,
  trend: weeklyTrendSchema,
  attention: attentionLevelSchema,
  /** 0..1, comparable across habits and across weeks. */
  rate: z.number().min(0).max(1),
  previous_rate: z.number().min(0).max(1).nullable(),
  delta: z.number().min(-1).max(1).nullable(),
  /** Days the habit applied on, or sessions owed for a quota. */
  opportunities: z.number().int().min(0),
  achieved: z.number().int().min(0),
  events: z.number().int().min(0),
  /** Raw amount in the habit's own unit, for a client that wants litres. */
  done: z.number(),
  current_streak: z.number().int().min(0),
  message: z.string(),
});

export const weeklySummaryResponseSchema = z.object({
  from: localDateSchema,
  to: localDateSchema,
  previous_from: localDateSchema,
  previous_to: localDateSchema,
  timezone: z.string(),
  /** Habit keys worth looking at, most urgent first. Empty is the good case. */
  needs_attention: z.array(slugSchema),
  habits: z.array(summaryHabitSchema),
});

export type SummaryQuery = z.infer<typeof summaryQuerySchema>;
export type WeeklyTrendPayload = z.infer<typeof weeklyTrendSchema>;
export type AttentionLevelPayload = z.infer<typeof attentionLevelSchema>;
export type SummaryHabit = z.infer<typeof summaryHabitSchema>;
export type WeeklySummaryResponse = z.infer<typeof weeklySummaryResponseSchema>;

export type CalendarQuery = z.infer<typeof calendarQuerySchema>;
export type DayStatus = z.infer<typeof dayStatusSchema>;
export type CalendarDay = z.infer<typeof calendarDaySchema>;
export type CalendarHabit = z.infer<typeof calendarHabitSchema>;
export type CalendarResponse = z.infer<typeof calendarResponseSchema>;

/**
 * `GET /v1/export` — everything needed to run the engine somewhere else.
 *
 * The other endpoints all answer a question ("how is today going", "what did I
 * log on Tuesday"). This one hands over the *inputs*: the profile that defines a
 * day, the habit definitions that generate windows, and the whole event log.
 * Given these three a client can compute every other endpoint's answer for
 * itself, which is the point — see docs/moving-the-engine.md.
 *
 * It is deliberately not a view. `GET /v1/habits` returns habits with today's
 * progress attached, which is right for a screen and useless for an engine: it
 * carries no `schedule`, no reminder config, no dedupe window.
 */
/**
 * The versioned subset of a habit: what the window generator reads, and nothing
 * else.
 *
 * Split out rather than versioning the whole definition, because the two halves
 * are facts of different kinds. A rename applies retroactively — it is the same
 * habit, and a history showing "Water" until July and "Hydration" after it
 * asserts there were two. A target change does not: asking for 2 L from Tuesday
 * is a statement about Tuesday onward. See docs/goals-that-evolve.md §1.
 *
 * `unit` is the one that looks like presentation and is not: 2500 stored under
 * `ml` and read back under `L` renders as "2500 L".
 */
export const habitPlanSchema = z.object({
  schedule: scheduleSchema,
  unit: z.string().max(16).nullish(),
  target_value: z.number().positive().nullish(),
  step_value: z.number().positive().nullish(),
  days_of_week: z.array(weekdaySchema).min(1).max(7).optional(),
});

/**
 * One plan, owning every date from `effective_from` until the next version.
 *
 * `origin` is the honesty of the record. `asserted` is a plan somebody chose;
 * `backfilled` is a version minted for a habit that predates versioning at all,
 * which is a claim that it was always this way — the only claim available, and
 * therefore one that has to be labelled rather than assumed.
 */
export const habitVersionSchema = z.object({
  /** A local date. A goal is a property of a day, never of an instant. */
  effective_from: localDateSchema,
  plan: habitPlanSchema,
  origin: z.enum(['asserted', 'backfilled']),
  /** When the assertion was made, which is not what it is about. */
  created_at: isoDateTimeSchema,
});

export const exportedHabitSchema = z.object({
  id: z.string(),
  /** Null while the habit is in use. Archived habits are exported too, because
   *  their history exists and a client that dropped them could not explain it. */
  archived_at: isoDateTimeSchema.nullable(),
  created_at: isoDateTimeSchema,
  /** The same shape the profile seed and `POST /v1/habits` use, on purpose. */
  definition: habitDefinitionSchema,
  /**
   * Every plan this habit has had, oldest first.
   *
   * **Optional, deliberately, and never defaulted to `[]`.** Absent means "this
   * server does not speak versions yet"; empty would mean "it does, and this
   * habit has none". A client has to be able to tell those apart: the first says
   * leave what you hold alone, the second would authorise erasing it.
   *
   * Once a window is a cache of a pure function of (log, versions), an export
   * carrying habits and events but not versions hands over half the inputs — a
   * restore would rebuild every past day from today's goal, which is the exact
   * fiction versioning exists to stop.
   */
  versions: z.array(habitVersionSchema).optional(),
});

export const exportedEventSchema = z.object({
  client_event_id: z.string(),
  /** By key rather than id: stable, readable, and what a client already sends. */
  habit_key: slugSchema,
  source: eventSourceSchema,
  occurred_at: isoDateTimeSchema,
  value: z.number(),
  /** Set when the entry was undone. The row survives; its effect does not. */
  voided_at: isoDateTimeSchema.nullable(),
  /**
   * Which sticker produced this entry, when one did.
   *
   * Carried because "has this chip ever recorded anything" is the only honest
   * answer to "is this sticker written correctly", and it is a question asked of
   * a restored device more often than of a running one — a reinstall that lost
   * this would report every working sticker as never tapped, and the obvious
   * response to that is to rewrite chips that were fine.
   *
   * Defaulted, so a snapshot from a build that predates it still parses.
   */
  tag_id: tagIdSchema.nullable().default(null),
  /**
   * The marks of a deliberate edit, carried so a restore is not a laundering.
   *
   * Defaulted rather than required: a snapshot taken by a build from before
   * corrections existed still parses, and reads as what it is — no corrections.
   */
  corrected_for: localDateSchema.nullable().default(null),
  entered_at: isoDateTimeSchema.nullable().default(null),
});

export const exportResponseSchema = z.object({
  exported_at: isoDateTimeSchema,
  profile: z.object({
    timezone: z.string(),
    day_start: z.string(),
    quiet_from: z.string().nullable(),
    quiet_to: z.string().nullable(),
  }),
  habits: z.array(exportedHabitSchema),
  /**
   * Only entries that were applied, oldest first.
   *
   * Duplicates and rejections are audit trail: replaying them would either
   * change nothing or re-run a decision the engine already made against state
   * that no longer exists. What a rebuild needs is what counted.
   */
  events: z.array(exportedEventSchema),
});

/**
 * The version stamped inside a backup, by the phone that wrote it.
 *
 * `retiring-the-server.md` decision 2: the snapshot is opaque to the server and
 * versioned by the phone. A server that cannot read a snapshot must never be the
 * reason a restore fails, which means the only thing that ever needs to
 * understand this number is the code doing the restoring.
 *
 * Raise it when a restore would read an older blob wrongly — not when a field is
 * added that an older reader can ignore.
 */
export const BACKUP_SCHEMA_VERSION = 1;

/**
 * Which chip means what, which is the difference between restoring a log and
 * restoring a system.
 *
 * Absent from the export, and invisible while `GET /v1/tags` refills the table
 * on the next sync — but that endpoint is the server acting as an authority over
 * what a sticker means, which is the role §1 removes. Without it a restore onto
 * a wiped phone brings back the history and the goals and leaves every chip
 * already stuck to a bottle resolving to nothing.
 */
export const backupBindingSchema = z.object({
  tag_id: tagIdSchema,
  habit_key: slugSchema,
  /** What this sticker is called, when it is called anything. */
  label: z.string().nullable(),
  /** What this sticker is worth, when it differs from the habit's step. */
  value_override: z.number().nullable(),
  /** A retired sticker is kept: its taps are in the log and must resolve. */
  active: z.boolean(),
  bound_at: isoDateTimeSchema,
});

/**
 * Everything a wiped phone needs to become this phone again.
 *
 * A superset of the export rather than a replacement, so `importSnapshot` keeps
 * taking what it always took and a restore is the same code path as a sync's
 * pull. What the export does not carry is here.
 *
 * Two of `retiring-the-server.md` §2.2's four properties are not fields at all,
 * and one that is — skips — has nothing to carry yet: `skipped` is written only
 * by the server, so a phone that is about to become the only writer cannot
 * produce one. Achievements are the same story. Both are recorded in §2.2 as
 * export defects, and on the phone they are missing features first.
 */
export const backupSnapshotSchema = exportResponseSchema.extend({
  schema_version: z.number().int().positive(),
  tag_bindings: z.array(backupBindingSchema).default([]),
});

export type BackupBinding = z.infer<typeof backupBindingSchema>;
export type BackupSnapshot = z.infer<typeof backupSnapshotSchema>;

export type HabitPlan = z.infer<typeof habitPlanSchema>;
export type HabitVersion = z.infer<typeof habitVersionSchema>;
export type ExportedHabit = z.infer<typeof exportedHabitSchema>;

/**
 * The versioned subset, taken from a whole definition.
 *
 * Here rather than in either app because it is the single answer to "what is
 * versioned", and two copies of that answer is how a field gets versioned on one
 * side and not the other. `unit` was nearly missed once already.
 *
 * Keys are omitted rather than set to null when absent, so a plan built here and
 * a plan that has been through JSON are the same object.
 */
export function toHabitPlan(definition: HabitDefinition): HabitPlan {
  return {
    schedule: definition.schedule,
    ...(definition.unit === undefined ? {} : { unit: definition.unit }),
    ...(definition.target_value === undefined ? {} : { target_value: definition.target_value }),
    ...(definition.step_value === undefined ? {} : { step_value: definition.step_value }),
    ...(definition.days_of_week === undefined ? {} : { days_of_week: definition.days_of_week }),
  };
}
export type ExportedEvent = z.infer<typeof exportedEventSchema>;
export type ExportResponse = z.infer<typeof exportResponseSchema>;
