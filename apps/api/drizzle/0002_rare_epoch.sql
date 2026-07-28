CREATE TABLE `achievements` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`habit_id` text NOT NULL,
	`code` text NOT NULL,
	`scope` text NOT NULL,
	`title` text NOT NULL,
	`detail` text NOT NULL,
	`local_date` text NOT NULL,
	`unlocked_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`habit_id`) REFERENCES `habits`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `achievements_unique_idx` ON `achievements` (`user_id`,`habit_id`,`code`,`scope`);--> statement-breakpoint
CREATE INDEX `achievements_user_date_idx` ON `achievements` (`user_id`,`local_date`);