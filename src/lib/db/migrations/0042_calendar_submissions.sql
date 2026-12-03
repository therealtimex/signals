CREATE TABLE `snowball_calendar_submissions` (
	`request_key` text PRIMARY KEY NOT NULL,
	`url_hash` text NOT NULL,
	`intent_json` text NOT NULL,
	`calendar_event_uuid` text,
	`admission_state` text,
	`accepted_at` integer,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_snowball_calendar_submission_url` ON `snowball_calendar_submissions` (`url_hash`,`created_at`);