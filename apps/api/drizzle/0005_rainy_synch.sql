CREATE TABLE `habit_versions` (
	`id` text PRIMARY KEY NOT NULL,
	`habit_id` text NOT NULL,
	`effective_from` text NOT NULL,
	`plan` text NOT NULL,
	`origin` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`habit_id`) REFERENCES `habits`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `habit_versions_identity_idx` ON `habit_versions` (`habit_id`,`effective_from`);