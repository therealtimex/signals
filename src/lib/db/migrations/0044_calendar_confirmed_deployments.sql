CREATE TABLE `snowball_calendar_deployment_templates` (
	`deployment_key` text NOT NULL,
	`configuration_digest` text NOT NULL,
	`template_digest` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_snowball_calendar_deployment_template` ON `snowball_calendar_deployment_templates` (`deployment_key`,`configuration_digest`);--> statement-breakpoint
ALTER TABLE `snowball_calendar_submissions` ADD `deployment_configuration_digest` text;--> statement-breakpoint
ALTER TABLE `snowball_calendar_submissions` ADD `rejected_at` integer;--> statement-breakpoint
ALTER TABLE `snowball_calendar_submissions` ADD `rejection_code` text;