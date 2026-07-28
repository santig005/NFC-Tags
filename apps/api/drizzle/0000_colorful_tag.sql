CREATE TABLE `devices` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`platform` text NOT NULL,
	`label` text NOT NULL,
	`push_token` text,
	`token_hash` text NOT NULL,
	`last_seen_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `devices_token_hash_idx` ON `devices` (`token_hash`);--> statement-breakpoint
CREATE TABLE `events` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`habit_id` text NOT NULL,
	`window_id` text,
	`tag_id` text,
	`device_id` text,
	`value` real NOT NULL,
	`occurred_at` integer NOT NULL,
	`received_at` integer NOT NULL,
	`source` text NOT NULL,
	`client_event_id` text NOT NULL,
	`status` text NOT NULL,
	`allocations` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`habit_id`) REFERENCES `habits`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `events_user_client_idx` ON `events` (`user_id`,`client_event_id`);--> statement-breakpoint
CREATE INDEX `events_habit_time_idx` ON `events` (`habit_id`,`occurred_at`);--> statement-breakpoint
CREATE TABLE `habits` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`key` text NOT NULL,
	`name` text NOT NULL,
	`icon` text,
	`color` text,
	`type` text NOT NULL,
	`unit` text,
	`target_value` real,
	`step_value` real,
	`schedule` text NOT NULL,
	`reminders` text,
	`dedupe_seconds` integer DEFAULT 60 NOT NULL,
	`backfill_hours` integer DEFAULT 36 NOT NULL,
	`days_of_week` text,
	`active` integer DEFAULT true NOT NULL,
	`archived_at` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `habits_user_key_idx` ON `habits` (`user_id`,`key`);--> statement-breakpoint
CREATE TABLE `tag_bindings` (
	`id` text PRIMARY KEY NOT NULL,
	`tag_id` text NOT NULL,
	`user_id` text NOT NULL,
	`habit_id` text NOT NULL,
	`value_override` real,
	`active` integer DEFAULT true NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`tag_id`) REFERENCES `tags`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`habit_id`) REFERENCES `habits`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `tag_bindings_tag_user_idx` ON `tag_bindings` (`tag_id`,`user_id`);--> statement-breakpoint
CREATE TABLE `tags` (
	`id` text PRIMARY KEY NOT NULL,
	`label` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`timezone` text NOT NULL,
	`day_start` text DEFAULT '04:00' NOT NULL,
	`quiet_from` text,
	`quiet_to` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `windows` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`habit_id` text NOT NULL,
	`local_date` text NOT NULL,
	`idx` integer NOT NULL,
	`opens_at` integer NOT NULL,
	`due_at` integer NOT NULL,
	`expected_value` real,
	`filled_value` real DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`satisfied_at` integer,
	`reminders_sent` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`habit_id`) REFERENCES `habits`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `windows_habit_date_idx` ON `windows` (`habit_id`,`local_date`,`idx`);--> statement-breakpoint
CREATE INDEX `windows_due_idx` ON `windows` (`status`,`due_at`);