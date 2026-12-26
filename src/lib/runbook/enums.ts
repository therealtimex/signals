/** Leaf module (`schema.ts` imports it): the value sets of contact runbooks (#733 Phase 2). */

export const RUNBOOK_ARCHETYPE_ENUM = [
  "journalist",
  "founder",
  "executive",
  "engineer",
  "investor",
  "creator",
  "researcher",
  "operator",
  "other",
] as const;

export const RUNBOOK_JOB_STATUS_ENUM = [
  "queued",
  "running",
  "completed",
  "failed",
  "timeout",
  "superseded",
] as const;

/** `local_only` is reserved: a terminal agent can't be held to it, so `startRunbookJob` takes only `live_recon`. */
export const RUNBOOK_JOB_MODE_ENUM = ["live_recon", "local_only"] as const;

export const RUNBOOK_JOB_TRIGGER_ENUM = ["user", "dispatch_preflight", "scheduled"] as const;

/** Whether the job's brief reached a terminal agent, in the words of the workflow terminal lifecycle. */
export const RUNBOOK_DISPATCH_STATE_ENUM = ["dispatching", "accepted", "uncertain", "failed"] as const;

export const LIVE_HOOK_KIND_ENUM = [
  "post",
  "newsletter",
  "podcast",
  "article",
  "repo",
  "talk",
  "news",
] as const;

export const RUNBOOK_ACTION_TYPE_ENUM = [
  "read_or_subscribe",
  "reply_or_comment",
  "quote_post",
  "share_signal",
  "connect_request",
  "dm_or_email",
  "verify_channel",
] as const;

export const PROFILE_DELTA_FIELD_ENUM = ["company", "title", "bio", "primary_channel", "identity"] as const;
