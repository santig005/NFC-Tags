CREATE TABLE `reminders` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`habit_id` text NOT NULL,
	`window_id` text NOT NULL,
	`sent_at` integer NOT NULL,
	`local_date` text NOT NULL,
	`reason` text NOT NULL,
	`urgency` text NOT NULL,
	`acknowledged_at` integer,
	`delivered` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`habit_id`) REFERENCES `habits`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`window_id`) REFERENCES `windows`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `reminders_habit_sent_idx` ON `reminders` (`habit_id`,`sent_at`);--> statement-breakpoint
CREATE INDEX `reminders_user_date_idx` ON `reminders` (`user_id`,`local_date`);