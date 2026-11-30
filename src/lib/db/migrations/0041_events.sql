CREATE TABLE `events` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`starts_at` integer,
	`ends_at` integer,
	`timezone` text,
	`venue` text,
	`provider` text,
	`source_url` text,
	`status` text DEFAULT 'active' NOT NULL,
	`description` text,
	`scope` text DEFAULT 'shared' NOT NULL,
	`metadata` text DEFAULT '{}',
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_events_source_url` ON `events` (`source_url`) WHERE "events"."source_url" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_events_starts_at` ON `events` (`starts_at`);