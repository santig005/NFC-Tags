/**
 * Database schema.
 *
 * Two choices here exist to keep the eventual move to Postgres cheap:
 *
 *  - Every instant is an INTEGER of epoch milliseconds, never a date type.
 *    That is exactly what the engine speaks, so there is no conversion layer
 *    and no ambiguity about what a stored timestamp means. It also ports to
 *    Postgres `bigint` unchanged.
 *  - Structured columns are JSON text rather than dialect-specific types, and
 *    no query relies on JSON operators.
 */

import type {
  AchievementCode,
  Allocation,
  EventSource,
  HabitType,
  ReminderConfig,
  ReminderReason,
  Schedule,
  Weekday,
  WindowStatus,
} from '@nfc-tags/core';
import type { HabitPlan } from '@nfc-tags/schemas';
import { index, integer, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  /** IANA zone. Every window boundary is resolved against it. */
  timezone: text('timezone').notNull(),
  /** When the logical day rolls over, so late nights do not break streaks. */
  dayStart: text('day_start').notNull().default('04:00'),
  quietFrom: text('quiet_from'),
  quietTo: text('quiet_to'),
  createdAt: integer('created_at').notNull(),
});

export const devices = sqliteTable(
  'devices',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    platform: text('platform').$type<'android' | 'ios' | 'web'>().notNull(),
    label: text('label').notNull(),
    pushToken: text('push_token'),
    /** Only the hash is stored; the token itself is shown once at creation. */
    tokenHash: text('token_hash').notNull(),
    lastSeenAt: integer('last_seen_at'),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [uniqueIndex('devices_token_hash_idx').on(table.tokenHash)],
);

export const habits = sqliteTable(
  'habits',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    key: text('key').notNull(),
    name: text('name').notNull(),
    icon: text('icon'),
    color: text('color'),
    type: text('type').$type<HabitType>().notNull(),
    unit: text('unit'),
    targetValue: real('target_value'),
    stepValue: real('step_value'),
    schedule: text('schedule', { mode: 'json' }).$type<Schedule>().notNull(),
    reminders: text('reminders', { mode: 'json' }).$type<ReminderConfig>(),
    dedupeSeconds: integer('dedupe_seconds').notNull().default(60),
    backfillHours: integer('backfill_hours').notNull().default(36),
    daysOfWeek: text('days_of_week', { mode: 'json' }).$type<Weekday[]>(),
    active: integer('active', { mode: 'boolean' }).notNull().default(true),
    /**
     * Where this habit's entries are mirrored beyond this server. `'hydration'`
     * is the only value today, and it exists here — not just on the wire type —
     * because a field this server does not store is a field an export cannot
     * carry back out, and a phone that turns mirroring on has that fact erased
     * by its own next sync.
     */
    healthRecord: text('health_record').$type<'hydration'>(),
    /** Archived rather than deleted: removing a habit would break its history. */
    archivedAt: integer('archived_at'),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [uniqueIndex('habits_user_key_idx').on(table.userId, table.key)],
);

/** The physical sticker. Carries no meaning of its own. */
export const tags = sqliteTable('tags', {
  id: text('id').primaryKey(),
  label: text('label'),
  createdAt: integer('created_at').notNull(),
});

/**
 * What a tag means *to a given user*. One sticker can carry several bindings,
 * which is what lets a shared tag log to whoever tapped it.
 */
export const tagBindings = sqliteTable(
  'tag_bindings',
  {
    id: text('id').primaryKey(),
    tagId: text('tag_id')
      .notNull()
      .references(() => tags.id),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    habitId: text('habit_id')
      .notNull()
      .references(() => habits.id),
    /** Lets one tag mean a 250 ml glass while another means a 500 ml bottle. */
    valueOverride: real('value_override'),
    active: integer('active', { mode: 'boolean' }).notNull().default(true),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [uniqueIndex('tag_bindings_tag_user_idx').on(table.tagId, table.userId)],
);

/**
 * What a habit was asking for, and from when.
 *
 * A habit keeps one identity forever; what it asked for is a series of these,
 * each owning a contiguous run of dates. The version in effect on a date is
 * `max(effective_from) <= date`. See docs/goals-that-evolve.md §1.
 *
 * Keyed by `habit_id` rather than by key, because every foreign key here is on
 * an id and `habits.key` is only unique per user. The wire format uses the key,
 * exactly as the event export already does.
 */
export const habitVersions = sqliteTable(
  'habit_versions',
  {
    id: text('id').primaryKey(),
    habitId: text('habit_id')
      .notNull()
      .references(() => habits.id),
    /** A local date, like `windows.local_date`. A goal is a property of a day. */
    effectiveFrom: text('effective_from').notNull(),
    /** The versioned subset of the definition. JSON, like `schedule` above it. */
    plan: text('plan', { mode: 'json' }).$type<HabitPlan>().notNull(),
    /** `backfilled` is a claim that it was always this way, and says so. */
    origin: text('origin').$type<'asserted' | 'backfilled'>().notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    // One version per distinct effective date, never one per edit. Two versions
    // sharing a date means one owns zero days — a row that exists only to be a
    // bug in `ORDER BY effective_from DESC LIMIT 1`. This index also serves that
    // lookup.
    uniqueIndex('habit_versions_identity_idx').on(table.habitId, table.effectiveFrom),
  ],
);

export const windows = sqliteTable(
  'windows',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    habitId: text('habit_id')
      .notNull()
      .references(() => habits.id),
    /** The user's local date, so "today" never needs timezone maths to query. */
    localDate: text('local_date').notNull(),
    idx: integer('idx').notNull(),
    opensAt: integer('opens_at').notNull(),
    dueAt: integer('due_at').notNull(),
    expectedValue: real('expected_value'),
    filledValue: real('filled_value').notNull().default(0),
    status: text('status').$type<WindowStatus>().notNull().default('pending'),
    satisfiedAt: integer('satisfied_at'),
    remindersSent: integer('reminders_sent').notNull().default(0),
  },
  (table) => [
    // Also the concurrency guard: two simultaneous taps cannot both materialise
    // the same day.
    uniqueIndex('windows_habit_date_idx').on(table.habitId, table.localDate, table.idx),
    // The scheduler's only hot query: what is overdue and still open.
    index('windows_due_idx').on(table.status, table.dueAt),
  ],
);

export const events = sqliteTable(
  'events',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    habitId: text('habit_id')
      .notNull()
      .references(() => habits.id),
    /** The first window the value landed in; the rest are in `allocations`. */
    windowId: text('window_id'),
    tagId: text('tag_id'),
    deviceId: text('device_id'),
    value: real('value').notNull(),
    /** Client time — supports offline replay and manual backfill. */
    occurredAt: integer('occurred_at').notNull(),
    receivedAt: integer('received_at').notNull(),
    source: text('source').$type<EventSource>().notNull(),
    clientEventId: text('client_event_id').notNull(),
    status: text('status').$type<'applied' | 'duplicate' | 'rejected'>().notNull(),
    /**
     * Undone rather than deleted. An accidental tap has to be removable, but
     * destroying the row would make this the only operation in the system that
     * erases evidence — habits are archived, windows are skipped, and history is
     * immutable everywhere else.
     */
    voidedAt: integer('voided_at'),
    /**
     * The local date a person filed this entry against by hand, or null for an
     * ordinary tap.
     *
     * Beside `occurred_at` rather than instead of it: the timestamp says when
     * the thing happened, this says that somebody asserted it afterwards. A
     * column rather than a flag because it is also the cross-check that was
     * agreed — the client's own reading of the date, kept so a later timezone
     * bug can be found rather than inferred.
     */
    correctedFor: text('corrected_for'),
    /** When the correction was made. `received_at` is when it arrived. */
    enteredAt: integer('entered_at'),
    /** Audit trail of how the value was split, for debugging and undo. */
    allocations: text('allocations', { mode: 'json' }).$type<Allocation[]>(),
  },
  (table) => [
    // Idempotency, enforced by the database rather than by a race-prone read.
    uniqueIndex('events_user_client_idx').on(table.userId, table.clientEventId),
    index('events_habit_time_idx').on(table.habitId, table.occurredAt),
  ],
);

/**
 * Delivery log. It is not just an audit trail — it is the state the reminder
 * engine reads back: how many went out today, when the last quota nudge was,
 * and how many in a row were ignored.
 */
export const reminders = sqliteTable(
  'reminders',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    habitId: text('habit_id')
      .notNull()
      .references(() => habits.id),
    windowId: text('window_id')
      .notNull()
      .references(() => windows.id),
    sentAt: integer('sent_at').notNull(),
    /** The user's local date when it was sent, for the per-day cap. */
    localDate: text('local_date').notNull(),
    reason: text('reason').$type<ReminderReason>().notNull(),
    urgency: text('urgency').$type<'normal' | 'high'>().notNull(),
    /** Set when an event arrives afterwards. Still null means it was ignored. */
    acknowledgedAt: integer('acknowledged_at'),
    delivered: integer('delivered', { mode: 'boolean' }).notNull().default(false),
  },
  (table) => [
    index('reminders_habit_sent_idx').on(table.habitId, table.sentAt),
    index('reminders_user_date_idx').on(table.userId, table.localDate),
  ],
);

/**
 * What has already been recognised. The unique index is the whole mechanism:
 * `scope` decides how often something may recur — empty for once ever, a date
 * for once a day, a milestone value for once per milestone.
 */
export const achievements = sqliteTable(
  'achievements',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    habitId: text('habit_id')
      .notNull()
      .references(() => habits.id),
    code: text('code').$type<AchievementCode>().notNull(),
    scope: text('scope').notNull(),
    title: text('title').notNull(),
    detail: text('detail').notNull(),
    localDate: text('local_date').notNull(),
    unlockedAt: integer('unlocked_at').notNull(),
  },
  (table) => [
    uniqueIndex('achievements_unique_idx').on(table.userId, table.habitId, table.code, table.scope),
    index('achievements_user_date_idx').on(table.userId, table.localDate),
  ],
);

export type UserRow = typeof users.$inferSelect;
export type DeviceRow = typeof devices.$inferSelect;
export type HabitRow = typeof habits.$inferSelect;
export type HabitVersionRow = typeof habitVersions.$inferSelect;
export type WindowRow = typeof windows.$inferSelect;
export type EventRow = typeof events.$inferSelect;
export type TagBindingRow = typeof tagBindings.$inferSelect;
