CREATE TABLE `snowball_calendar_deployments` (
	`deployment_key` text PRIMARY KEY NOT NULL,
	`revision` text NOT NULL,
	`configuration_digest` text NOT NULL,
	`predecessor_template_digest` text,
	`last_confirmed_template_digest` text,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL
);
--> statement-breakpoint
ALTER TABLE `snowball_calendar_submissions` ADD `template_digest` text;--> statement-breakpoint
ALTER TABLE `snowball_calendar_submissions` ADD `deployment_key` text;--> statement-breakpoint
ALTER TABLE `snowball_calendar_submissions` ADD `deployment_revision` text;