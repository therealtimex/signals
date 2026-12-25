CREATE TABLE `contact_runbooks` (
	`id` text PRIMARY KEY NOT NULL,
	`contact_id` text NOT NULL,
	`goal` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`scope` text DEFAULT 'local_only' NOT NULL,
	`archetype` text NOT NULL,
	`recommended_channel` text NOT NULL,
	`channel_handle_or_url` text,
	`channel_rationale` text,
	`headline` text NOT NULL,
	`strategy` text NOT NULL,
	`live_hooks` text DEFAULT '[]' NOT NULL,
	`steps` text DEFAULT '[]' NOT NULL,
	`profile_deltas` text DEFAULT '[]' NOT NULL,
	`confidence` real NOT NULL,
	`evidence_hash` text NOT NULL,
	`source_window` text DEFAULT '{}' NOT NULL,
	`live_recon_at` integer,
	`expires_at` integer NOT NULL,
	`model` text,
	`workflow_run_id` text,
	`generated_at` integer DEFAULT (unixepoch()) NOT NULL,
	`superseded_at` integer,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`contact_id`) REFERENCES `contacts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`workflow_run_id`) REFERENCES `workflow_runs`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_contact_runbooks_active` ON `contact_runbooks` (`contact_id`,`goal`) WHERE status = 'active';--> statement-breakpoint
CREATE INDEX `idx_contact_runbooks_contact` ON `contact_runbooks` (`contact_id`,`goal`,`status`);--> statement-breakpoint
CREATE TABLE `runbook_jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`contact_id` text NOT NULL,
	`goal` text NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`mode` text DEFAULT 'live_recon' NOT NULL,
	`trigger` text NOT NULL,
	`prompt_version` integer NOT NULL,
	`evidence_hash` text NOT NULL,
	`evidence` text NOT NULL,
	`provenance` text NOT NULL,
	`superseded_runbook_id` text,
	`workflow_run_id` text NOT NULL,
	`dispatch_state` text,
	`rtx_workspace_slug` text,
	`rtx_thread_slug` text,
	`rtx_runtime_session_id` text,
	`browser_lease_id` text,
	`agent_model` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`result_runbook_id` text,
	`error` text,
	`error_code` text,
	`deadline_at` integer NOT NULL,
	`dispatched_at` integer,
	`completed_at` integer,
	`released_at` integer,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`contact_id`) REFERENCES `contacts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`workflow_run_id`) REFERENCES `workflow_runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_runbook_jobs_open` ON `runbook_jobs` (`contact_id`,`goal`) WHERE status IN ('queued', 'running');--> statement-breakpoint
CREATE INDEX `idx_runbook_jobs_contact` ON `runbook_jobs` (`contact_id`,`goal`,`status`);--> statement-breakpoint
CREATE INDEX `idx_runbook_jobs_status` ON `runbook_jobs` (`status`,`deadline_at`);--> statement-breakpoint
CREATE INDEX `idx_runbook_jobs_workflow_run` ON `runbook_jobs` (`workflow_run_id`);