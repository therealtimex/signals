import { sqliteTable, text, integer, real, index, uniqueIndex, blob } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import {
  LAUNCH_STATUS_ENUM,
  SIMULATION_RUN_STATUS_ENUM,
  VARIANT_STATUS_ENUM,
} from "./gtm-status";
import { PLATFORM_ENUM } from "./platforms";
import {
  RELATIONSHIP_GOAL_ENUM,
  RELATIONSHIP_GOAL_STATUS_ENUM,
} from "../relationship-goals";
import { CONTACT_FIT_TIER_ENUM } from "../contact-fit";
import { IDENTITY_PROVENANCE_KIND_ENUM } from "../identity-provenance";
import {
  RUNBOOK_ARCHETYPE_ENUM,
  RUNBOOK_DISPATCH_STATE_ENUM,
  RUNBOOK_JOB_MODE_ENUM,
  RUNBOOK_JOB_STATUS_ENUM,
  RUNBOOK_JOB_TRIGGER_ENUM,
} from "../runbook/enums";

export const COMPANY_SIZE_ENUM = [
  "1-10",
  "11-50",
  "51-200",
  "201-500",
  "501-1000",
  "1001-5000",
  "5001-10000",
  "10001+",
] as const;

export const ACCOUNT_STAGE_ENUM = [
  "prospect",
  "engaged",
  "qualified",
  "opportunity",
  "customer",
  "advocate",
] as const;

// Helper for default timestamps (unix epoch seconds)
const timestamps = {
  createdAt: integer("created_at")
    .notNull()
    .default(sql`(unixepoch())`),
  updatedAt: integer("updated_at")
    .notNull()
    .default(sql`(unixepoch())`),
};

// --- Platform Accounts ---

export const platformAccounts = sqliteTable("platform_accounts", {
  id: text("id").primaryKey(),
  platform: text("platform", { enum: PLATFORM_ENUM }).notNull(),
  displayName: text("display_name").notNull(),
  authType: text("auth_type", { enum: ["oauth", "session", "api_key", "himalaya"] }).notNull(),
  credentialsEncrypted: text("credentials_encrypted"), // JSON string, AES-256
  metadata: text("metadata").default("{}"), // JSON — e.g. himalayaAlias for mail accounts
  rateLimitState: text("rate_limit_state"), // JSON
  status: text("status", { enum: ["active", "paused", "needs_reauth"] })
    .notNull()
    .default("active"),
  lastSyncedAt: integer("last_synced_at"),
  ...timestamps,
});

// --- Browser Connections & Acting Targets ---

export const browserConnections = sqliteTable(
  "browser_connections",
  {
    id: text("id").primaryKey(),
    sessionName: text("session_name").notNull(),
    kind: text("kind", { enum: ["shared", "dedicated"] })
      .notNull()
      .default("shared"),
    status: text("status", { enum: ["active", "archived"] })
      .notNull()
      .default("active"),
    metadata: text("metadata").default("{}"),
    ...timestamps,
  },
  (table) => [uniqueIndex("idx_browser_connections_session").on(table.sessionName)]
);

/**
 * Websites a user allowed for one browser connection, on top of the Signals defaults (#547,
 * ADR-547-4). `origin` is normalized (`URL.origin`), so the unique key dedupes equivalent links.
 */
export const browserConnectionOrigins = sqliteTable(
  "browser_connection_origins",
  {
    id: text("id").primaryKey(),
    connectionId: text("connection_id")
      .notNull()
      .references(() => browserConnections.id, { onDelete: "cascade" }),
    origin: text("origin").notNull(),
    source: text("source", { enum: ["settings", "recovery"] }).notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("idx_browser_connection_origins_unique").on(table.connectionId, table.origin),
  ],
);

export const platformTargets = sqliteTable(
  "platform_targets",
  {
    id: text("id").primaryKey(),
    connectionId: text("connection_id")
      .notNull()
      .references(() => browserConnections.id),
    platform: text("platform", { enum: PLATFORM_ENUM }).notNull(),
    kind: text("kind", { enum: ["account", "profile", "page", "organization"] }).notNull(),
    externalId: text("external_id"),
    name: text("name").notNull(),
    handle: text("handle"),
    handleNormalized: text("handle_normalized"),
    canonicalUrl: text("canonical_url"),
    authPrincipalTargetId: text("auth_principal_target_id"),
    platformAccountId: text("platform_account_id").references(() => platformAccounts.id),
    capabilities: text("capabilities").notNull().default("[]"),
    isDefault: integer("is_default", { mode: "boolean" }).notNull().default(false),
    status: text("status", { enum: ["active", "forgotten", "merged"] })
      .notNull()
      .default("active"),
    mergedIntoTargetId: text("merged_into_target_id"),
    lastVerifiedAt: integer("last_verified_at"),
    metadata: text("metadata").default("{}"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("idx_platform_targets_identity")
      .on(table.platform, table.kind, table.externalId)
      .where(sql`${table.externalId} IS NOT NULL`),
    index("idx_platform_targets_handle").on(
      table.platform,
      table.kind,
      table.handleNormalized
    ),
    index("idx_platform_targets_connection").on(table.connectionId),
  ]
);

export const browserSessionLeases = sqliteTable("browser_session_leases", {
  connectionId: text("connection_id")
    .primaryKey()
    .references(() => browserConnections.id, { onDelete: "cascade" }),
  leaseId: text("lease_id").notNull(),
  holder: text("holder").notNull(),
  targetId: text("target_id").references(() => platformTargets.id),
  intent: text("intent", { enum: ["browse", "publish", "discover", "verify"] }),
  acquiredAt: integer("acquired_at").notNull(),
  renewedAt: integer("renewed_at").notNull(),
  expiresAt: integer("expires_at").notNull(),
});

// --- Contacts ---

export const contacts = sqliteTable("contacts", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  firstName: text("first_name"),
  lastName: text("last_name"),
  enrichmentScore: integer("enrichment_score").notNull().default(0),
  tags: text("tags").default("[]"), // JSON array
  funnelStage: text("funnel_stage", {
    enum: ["prospect", "engaged", "qualified", "opportunity", "customer", "advocate"],
  })
    .notNull()
    .default("prospect"),
  score: integer("score").notNull().default(0),
  metadata: text("metadata").default("{}"), // JSON
  lastInteractionAt: integer("last_interaction_at"),
  isSelf: integer("is_self", { mode: "boolean" }).notNull().default(false),
  relationshipGoal: text("relationship_goal", {
    enum: RELATIONSHIP_GOAL_ENUM,
  }),
  relationshipGoalStatus: text("relationship_goal_status", {
    enum: RELATIONSHIP_GOAL_STATUS_ENUM,
  }),
  relationshipGoalUpdatedAt: integer("relationship_goal_updated_at"),
  createdSource: text("created_source", {
    enum: ["manual", "agent", "import", "sync", "api"],
  }),
  createdSourceDetail: text("created_source_detail"),
  createdWorkflowRunId: text("created_workflow_run_id"),
  createdTemplateId: text("created_template_id"),
  // ICP fit (#570): written atomically by the score_contact_fit agent-tool. Distinct from
  // enrichmentScore, which measures profile completeness rather than fit.
  fitScore: integer("fit_score"), // 0–100
  fitTier: text("fit_tier", { enum: CONTACT_FIT_TIER_ENUM }),
  fitProduct: text("fit_product"), // caller's product slug (customer PRODUCTS.md); not validated
  fitConfidence: real("fit_confidence"), // 0–1, same scale as persona confidence
  fitRationale: text("fit_rationale"),
  fitScoreVersion: text("fit_score_version"), // caller's scoring-rubric version
  fitScoredAt: integer("fit_scored_at"), // unix seconds, server-set
  // Alternative names (#571): JSON string array, case-insensitively deduped. Null = none.
  aliases: text("aliases"),
  ...timestamps,
}, (table) => [
  index("idx_contacts_name").on(table.name),
  index("idx_contacts_fit_score").on(table.fitScore),
  index("idx_contacts_created_source").on(table.createdSource, table.createdSourceDetail),
  index("idx_contacts_created_run").on(table.createdWorkflowRunId),
  index("idx_contacts_created_template").on(table.createdTemplateId),
]);

// --- Contact Identities (multi-platform golden record) ---

export const contactIdentities = sqliteTable("contact_identities", {
  id: text("id").primaryKey(),
  contactId: text("contact_id")
    .notNull()
    .references(() => contacts.id, { onDelete: "cascade" }),
  platform: text("platform", { enum: PLATFORM_ENUM }).notNull(),
  platformUserId: text("platform_user_id").notNull(),
  platformHandle: text("platform_handle"),
  platformUrl: text("platform_url"),
  platformData: text("platform_data").default("{}"), // JSON
  displayName: text("display_name"),
  headline: text("headline"),
  bio: text("bio"),
  avatarUrl: text("avatar_url"),
  location: text("location"),
  websiteUrl: text("website_url"),
  isVerified: integer("is_verified", { mode: "boolean" }),
  followersCount: integer("followers_count"),
  followingCount: integer("following_count"),
  postsCount: integer("posts_count"),
  listedCount: integer("listed_count"),
  platformCreatedAt: integer("platform_created_at"),
  statsUpdatedAt: integer("stats_updated_at"),
  isPrimary: integer("is_primary").notNull().default(0),
  isActive: integer("is_active").notNull().default(1),
  lastSyncedAt: integer("last_synced_at"),
  syncErrors: text("sync_errors"),
  // Provenance (#571): where this identity came from. All null = unknown (pre-#571 rows).
  provenanceKind: text("provenance_kind", { enum: IDENTITY_PROVENANCE_KIND_ENUM }),
  provenanceSourceUrl: text("provenance_source_url"),
  provenanceObservedAt: integer("provenance_observed_at"), // unix seconds
  ...timestamps,
}, (table) => [
  uniqueIndex("idx_identity_platform_user").on(table.platform, table.platformUserId),
  index("idx_identity_contact").on(table.contactId),
  index("idx_identity_followers").on(table.followersCount),
]);

// --- Contact Channels (reachability — email, phone, messengers) ---

export const contactChannels = sqliteTable("contact_channels", {
  id: text("id").primaryKey(),
  contactId: text("contact_id")
    .notNull()
    .references(() => contacts.id, { onDelete: "cascade" }),
  channelType: text("channel_type").notNull(),
  value: text("value").notNull(),
  valueNormalized: text("value_normalized").notNull(),
  label: text("label"),
  isPrimary: integer("is_primary", { mode: "boolean" }).notNull().default(false),
  isVerified: integer("is_verified", { mode: "boolean" }).notNull().default(false),
  contactIdentityId: text("contact_identity_id").references(() => contactIdentities.id, {
    onDelete: "set null",
  }),
  scope: text("scope", { enum: ["shared", "local_only"] })
    .notNull()
    .default("shared"),
  source: text("source").notNull(),
  metadata: text("metadata").default("{}"),
  ...timestamps,
}, (table) => [
  uniqueIndex("idx_channel_contact_value").on(
    table.contactId,
    table.channelType,
    table.valueNormalized,
  ),
  index("idx_channel_lookup").on(table.channelType, table.valueNormalized),
  index("idx_channel_contact").on(table.contactId),
]);

// --- Identity Metrics (time-series stat snapshots per platform identity) ---

export const identityMetrics = sqliteTable("identity_metrics", {
  id: text("id").primaryKey(),
  contactIdentityId: text("contact_identity_id")
    .notNull()
    .references(() => contactIdentities.id, { onDelete: "cascade" }),
  snapshotAt: integer("snapshot_at")
    .notNull()
    .default(sql`(unixepoch())`),
  followersCount: integer("followers_count"),
  followingCount: integer("following_count"),
  postsCount: integer("posts_count"),
  listedCount: integer("listed_count"),
  engagementRate: real("engagement_rate"),
  metadata: text("metadata").default("{}"),
}, (table) => [
  index("idx_identity_metrics_identity_time").on(table.contactIdentityId, table.snapshotAt),
]);

// --- Workflow Templates (formerly "campaigns") ---

export const workflowTemplates = sqliteTable("workflow_templates", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description"),
  platform: text("platform", { enum: PLATFORM_ENUM }),
  templateType: text("template_type", {
    enum: ["outreach", "engagement", "content", "nurture", "prospecting", "enrichment", "pruning"],
  }).notNull(),
  status: text("status", { enum: ["draft", "active", "paused", "completed"] })
    .notNull()
    .default("draft"),
  config: text("config").default("{}"), // JSON - targeting, timing, daily limits
  goalMetrics: text("goal_metrics").default("{}"), // JSON
  startsAt: integer("starts_at"),
  endsAt: integer("ends_at"),
  // Agent runner columns
  systemPrompt: text("system_prompt"), // Claude system prompt for this template
  targetPersona: text("target_persona"), // Description of target contact persona
  estimatedCost: real("estimated_cost").notNull().default(0), // Estimated cost per run in USD
  totalRuns: integer("total_runs").notNull().default(0), // Lifetime run count
  lastRunAt: integer("last_run_at"), // Timestamp of most recent run
  rtxThreadSlug: text("rtx_thread_slug"), // Dedicated RealTimeX thread reused across runs
  // User template columns
  isSystem: integer("is_system").notNull().default(0), // 1 = system-seeded, 0 = user
  sourceTemplateId: text("source_template_id"), // FK to workflowTemplates.id (self-ref, managed via migration SQL)
  ...timestamps,
});

// --- Workflow Template Steps (formerly "campaign_steps") ---

export const workflowTemplateSteps = sqliteTable("workflow_template_steps", {
  id: text("id").primaryKey(),
  templateId: text("template_id")
    .notNull()
    .references(() => workflowTemplates.id, { onDelete: "cascade" }),
  stepIndex: integer("step_index").notNull(),
  stepType: text("step_type", {
    enum: ["connect", "message", "follow", "like", "comment", "wait", "condition"],
  }).notNull(),
  config: text("config").default("{}"), // JSON - template, duration, condition
  delayHours: integer("delay_hours").default(0),
});

// --- Workflow Enrollments (formerly "campaign_contacts") ---

export const workflowEnrollments = sqliteTable("workflow_enrollments", {
  id: text("id").primaryKey(),
  templateId: text("template_id")
    .notNull()
    .references(() => workflowTemplates.id, { onDelete: "cascade" }),
  contactId: text("contact_id")
    .notNull()
    .references(() => contacts.id, { onDelete: "cascade" }),
  workflowRunId: text("workflow_run_id").references(() => workflowRuns.id),
  status: text("status", {
    enum: ["pending", "active", "completed", "replied", "removed"],
  })
    .notNull()
    .default("pending"),
  currentStepIndex: integer("current_step_index").notNull().default(0),
  enrolledAt: integer("enrolled_at")
    .notNull()
    .default(sql`(unixepoch())`),
  completedAt: integer("completed_at"),
});

// --- Content Items ---

export const contentItems = sqliteTable("content_items", {
  id: text("id").primaryKey(),
  title: text("title"), // nullable — tweets/DMs have no title
  body: text("body"),
  contentType: text("content_type", {
    enum: ["post", "article", "thread", "reply", "image", "video", "email", "dm", "newsletter"],
  }).notNull(),
  platformTarget: text("platform_target"),
  status: text("status", {
    enum: [
      "draft",
      "review",
      "approved",
      "scheduled",
      "published",
      "imported",
      "queued",
      "publishing",
      "failed",
    ],
  })
    .notNull()
    .default("draft"),
  aiGenerated: integer("ai_generated", { mode: "boolean" }).notNull().default(false),
  generationPrompt: text("generation_prompt"),
  scheduledAt: integer("scheduled_at"),
  // Phase 2 additions
  origin: text("origin", { enum: ["authored", "received", "imported"] }),
  direction: text("direction", { enum: ["inbound", "outbound"] }),
  platformAccountId: text("platform_account_id").references(() => platformAccounts.id),
  threadId: text("thread_id"), // groups threaded content
  parentItemId: text("parent_item_id"), // self-reference for replies
  contactId: text("contact_id").references(() => contacts.id), // associated contact
  platformData: text("platform_data").default("{}"), // JSON — raw platform-specific data
  ...timestamps,
}, (table) => [
  index("idx_content_items_type").on(table.contentType),
  index("idx_content_items_status").on(table.status),
  index("idx_content_items_origin").on(table.origin),
  index("idx_content_items_account").on(table.platformAccountId),
]);

// --- Publish jobs (terminal-agent execution lane) ---

export const publishJobs = sqliteTable(
  "publish_jobs",
  {
    id: text("id").primaryKey(),
    contentItemId: text("content_item_id")
      .notNull()
      .references(() => contentItems.id, { onDelete: "cascade" }),
    status: text("status", {
      enum: ["queued", "publishing", "completed", "partial", "failed", "superseded"],
    })
      .notNull()
      .default("queued"),
    payload: text("payload").notNull(),
    targets: text("targets").notNull(),
    rtxWorkspaceSlug: text("rtx_workspace_slug"),
    rtxThreadSlug: text("rtx_thread_slug"),
    rtxRuntimeSessionId: text("rtx_runtime_session_id"),
    error: text("error"),
    errorCode: text("error_code"),
    createdAt: integer("created_at")
      .notNull()
      .default(sql`(unixepoch())`),
    updatedAt: integer("updated_at")
      .notNull()
      .default(sql`(unixepoch())`),
    completedAt: integer("completed_at"),
  },
  (table) => [
    index("idx_publish_jobs_content_item").on(table.contentItemId),
    index("idx_publish_jobs_status").on(table.status),
  ]
);

// --- Media Assets ---

export const mediaAssets = sqliteTable("media_assets", {
  id: text("id").primaryKey(),
  filename: text("filename").notNull(),
  storagePath: text("storage_path").notNull(), // relative: "{nanoid}.{ext}"
  mimeType: text("mime_type").notNull(),
  fileSize: integer("file_size").notNull(), // bytes
  width: integer("width"), // images only
  height: integer("height"), // images only
  origin: text("origin", { enum: ["upload", "import", "platform_cache"] })
    .notNull()
    .default("upload"),
  sourceUrl: text("source_url"),
  sha256: text("sha256"),
  durationMs: integer("duration_ms"),
  scope: text("scope", { enum: ["shared", "local_only"] })
    .notNull()
    .default("shared"),
  ...timestamps,
});

export const mediaAttachments = sqliteTable("media_attachments", {
  id: text("id").primaryKey(),
  mediaAssetId: text("media_asset_id")
    .notNull()
    .references(() => mediaAssets.id, { onDelete: "cascade" }),
  parentType: text("parent_type").notNull(),
  parentId: text("parent_id").notNull(),
  role: text("role").notNull().default("attachment"),
  sortOrder: integer("sort_order").notNull().default(0),
  caption: text("caption"),
  source: text("source"),
  ...timestamps,
}, (table) => [
  uniqueIndex("idx_attachment_identity").on(
    table.mediaAssetId,
    table.parentType,
    table.parentId,
    table.role,
  ),
  index("idx_attachment_parent").on(table.parentType, table.parentId),
  index("idx_attachment_asset").on(table.mediaAssetId),
]);

// --- Content Posts (published instances) ---

export const contentPosts = sqliteTable("content_posts", {
  id: text("id").primaryKey(),
  contentItemId: text("content_item_id")
    .notNull()
    .references(() => contentItems.id, { onDelete: "cascade" }),
  platformAccountId: text("platform_account_id")
    .notNull()
    .references(() => platformAccounts.id, { onDelete: "cascade" }),
  targetId: text("target_id").references(() => platformTargets.id),
  platformPostId: text("platform_post_id"),
  platformUrl: text("platform_url"),
  publishedAt: integer("published_at"),
  status: text("status", {
    enum: ["scheduled", "publishing", "published", "failed", "imported"],
  })
    .notNull()
    .default("scheduled"),
  engagementSnapshot: text("engagement_snapshot").default("{}"), // JSON
}, (table) => [
  uniqueIndex("idx_content_posts_platform_id").on(table.platformPostId, table.platformAccountId),
  index("idx_content_posts_target").on(table.targetId),
]);

// --- Engagements ---

export const engagements = sqliteTable("engagements", {
  id: text("id").primaryKey(),
  contactId: text("contact_id")
    .references(() => contacts.id, { onDelete: "cascade" }), // nullable for anonymous engagement
  platformAccountId: text("platform_account_id").references(() => platformAccounts.id),
  engagementType: text("engagement_type", {
    enum: [
      "connection_request",
      "message",
      "like",
      "comment",
      "share",
      "follow",
      "view",
      "reply",
      "retweet",
      "quote",
      "bookmark",
      "impression",
      "click",
      "open",
      "restack",
      "reaction",
    ],
  }).notNull(),
  direction: text("direction", { enum: ["inbound", "outbound"] }).notNull(),
  content: text("content"),
  templateId: text("template_id").references(() => workflowTemplates.id),
  workflowRunId: text("workflow_run_id").references(() => workflowRuns.id),
  // Phase 2 additions
  contentPostId: text("content_post_id").references(() => contentPosts.id),
  platform: text("platform", { enum: PLATFORM_ENUM }),
  platformEngagementId: text("platform_engagement_id"), // dedup key
  threadId: text("thread_id"),
  source: text("source"), // e.g. "timeline", "notification", "search"
  platformData: text("platform_data").default("{}"), // JSON
  createdAt: integer("created_at")
    .notNull()
    .default(sql`(unixepoch())`),
}, (table) => [
  index("idx_engagements_contact").on(table.contactId),
  index("idx_engagements_content_post").on(table.contentPostId),
  index("idx_engagements_platform_id").on(table.platformEngagementId),
]);

// --- Content Activities (contactless platform actions on content; ADR-022-8) ---

export const contentActivities = sqliteTable("content_activities", {
  id: text("id").primaryKey(),
  activityType: text("activity_type").notNull(),
  direction: text("direction", { enum: ["inbound", "outbound", "mutual"] }),
  summary: text("summary"),
  occurredAt: integer("occurred_at").notNull(),
  scope: text("scope", { enum: ["shared", "local_only"] })
    .notNull()
    .default("shared"),
  source: text("source").notNull(),
  engagementId: text("engagement_id").references(() => engagements.id),
  contentItemId: text("content_item_id").references(() => contentItems.id, { onDelete: "set null" }),
  contentPostId: text("content_post_id").references(() => contentPosts.id),
  platform: text("platform", { enum: PLATFORM_ENUM }),
  workflowRunId: text("workflow_run_id").references(() => workflowRuns.id),
  metadata: text("metadata").default("{}"),
  createdAt: integer("created_at")
    .notNull()
    .default(sql`(unixepoch())`),
}, (table) => [
  index("idx_content_activities_post").on(table.contentPostId),
  index("idx_content_activities_item_time").on(table.contentItemId, table.occurredAt),
  uniqueIndex("idx_content_activities_engagement").on(table.engagementId),
]);

// --- Tasks ---

export const tasks = sqliteTable("tasks", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  description: text("description"),
  taskType: text("task_type", {
    enum: ["manual", "agent_review", "follow_up", "content_review"],
  })
    .notNull()
    .default("manual"),
  status: text("status", { enum: ["todo", "in_progress", "blocked", "done"] })
    .notNull()
    .default("todo"),
  priority: text("priority", { enum: ["low", "medium", "high", "urgent"] })
    .notNull()
    .default("medium"),
  assignee: text("assignee", { enum: ["user", "agent"] })
    .notNull()
    .default("user"),
  relatedContactId: text("related_contact_id").references(() => contacts.id),
  relatedOrgId: text("related_org_id").references(() => orgs.id, { onDelete: "set null" }),
  relatedTemplateId: text("related_template_id").references(() => workflowTemplates.id),
  dueAt: integer("due_at"),
  completedAt: integer("completed_at"),
  ...timestamps,
}, (table) => [index("idx_tasks_related_org").on(table.relatedOrgId)]);

// --- Sync Cursors (pagination state for platform imports) ---

export const syncCursors = sqliteTable("sync_cursors", {
  id: text("id").primaryKey(),
  platformAccountId: text("platform_account_id")
    .notNull()
    .references(() => platformAccounts.id, { onDelete: "cascade" }),
  dataType: text("data_type", {
    enum: ["tweets", "mentions", "followers", "following", "dms", "likes", "connections", "google_contacts", "gmail_metadata", "x_profiles", "himalaya_correspondents", "himalaya_mail_activity"],
  }).notNull(),
  cursor: text("cursor"), // platform pagination token
  oldestFetchedAt: integer("oldest_fetched_at"), // oldest item timestamp fetched
  newestFetchedAt: integer("newest_fetched_at"), // newest item timestamp fetched
  totalItemsSynced: integer("total_items_synced").notNull().default(0),
  syncStatus: text("sync_status", {
    enum: ["idle", "syncing", "completed", "failed"],
  })
    .notNull()
    .default("idle"),
  syncProgress: text("sync_progress"), // JSON — { current, total, message }
  syncDirection: text("sync_direction", { enum: ["forward", "backward"] })
    .notNull()
    .default("backward"), // backward = fetch older, forward = fetch newer
  lastSyncStartedAt: integer("last_sync_started_at"),
  lastSyncCompletedAt: integer("last_sync_completed_at"),
  lastError: text("last_error"),
  ...timestamps,
}, (table) => [
  uniqueIndex("idx_sync_cursor_account_type").on(table.platformAccountId, table.dataType),
]);

// --- Workflow Runs (observable pipeline executions) ---

export const workflowRuns = sqliteTable("workflow_runs", {
  id: text("id").primaryKey(),
  templateId: text("template_id").references(() => workflowTemplates.id),
  workflowType: text("workflow_type", {
    enum: ["sync", "import", "enrich", "search", "prune", "sequence", "agent", "simulate", "calibrate", "persona", "runbook"],
  }).notNull(),
  platformAccountId: text("platform_account_id").references(() => platformAccounts.id),
  status: text("status", {
    enum: ["pending", "running", "paused", "completed", "failed", "cancelled"],
  })
    .notNull()
    .default("pending"),
  totalItems: integer("total_items"),
  processedItems: integer("processed_items").notNull().default(0),
  successItems: integer("success_items").notNull().default(0),
  skippedItems: integer("skipped_items").notNull().default(0),
  errorItems: integer("error_items").notNull().default(0),
  config: text("config").default("{}"), // JSON — workflow-specific options
  result: text("result").default("{}"), // JSON — final SyncResult or summary
  errors: text("errors").default("[]"), // JSON array of error strings
  // Agent tracking columns (merged from agent_runs)
  trigger: text("trigger", { enum: ["user", "scheduled", "template"] })
    .notNull()
    .default("user"),
  model: text("model"), // AI model ID
  inputTokens: integer("input_tokens").notNull().default(0),
  outputTokens: integer("output_tokens").notNull().default(0),
  costUsd: real("cost_usd").notNull().default(0),
  parentWorkflowId: text("parent_workflow_id"), // self-FK for sub-workflows
  sourceTotal: integer("source_total"), // Total items at the source
  sourceProcessed: integer("source_processed").notNull().default(0), // Items processed from source
  startedAt: integer("started_at"),
  completedAt: integer("completed_at"),
  ...timestamps,
}, (table) => [
  index("idx_workflow_runs_template").on(table.templateId),
  index("idx_workflow_runs_status").on(table.status),
  index("idx_workflow_runs_type").on(table.workflowType),
]);

// Registered-only event observations are intentionally isolated from contacts,
// content, graph nodes, and the generic workflow result. A short-lived owner-bound
// capability is the only read path for these rows.
export const snowballEventAccessGrants = sqliteTable(
  "snowball_event_access_grants",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => workflowRuns.id, { onDelete: "cascade" }),
    ownerWorkspace: text("owner_workspace").notNull(),
    connectionId: text("connection_id")
      .notNull()
      .references(() => browserConnections.id, { onDelete: "cascade" }),
    sessionName: text("session_name").notNull(),
    viewerIdentityHash: text("viewer_identity_hash").notNull(),
    capabilityHash: text("capability_hash").notNull(),
    status: text("status", { enum: ["active", "revoked", "expired"] })
      .notNull()
      .default("active"),
    issuedAt: integer("issued_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    revokedAt: integer("revoked_at"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("idx_snowball_event_grants_capability").on(table.capabilityHash),
    index("idx_snowball_event_grants_run_owner").on(table.runId, table.ownerWorkspace),
  ],
);

export const snowballEventObservations = sqliteTable(
  "snowball_event_observations",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => workflowRuns.id, { onDelete: "cascade" }),
    ownerWorkspace: text("owner_workspace").notNull(),
    grantId: text("grant_id")
      .notNull()
      .references(() => snowballEventAccessGrants.id, { onDelete: "cascade" }),
    eventKey: text("event_key").notNull(),
    subjectKey: text("subject_key").notNull(),
    observationKind: text("observation_kind", { enum: ["participant"] }).notNull(),
    scope: text("scope", { enum: ["authorized"] }).notNull().default("authorized"),
    payloadJson: text("payload_json").notNull(),
    observedAt: integer("observed_at").notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("idx_snowball_event_observation_identity").on(
      table.runId,
      table.grantId,
      table.eventKey,
      table.subjectKey,
      table.observationKind,
    ),
    index("idx_snowball_event_observations_owner").on(
      table.runId,
      table.ownerWorkspace,
      table.grantId,
    ),
  ],
);

// --- Persona jobs (terminal-agent synthesis lane) ---

export const personaJobs = sqliteTable(
  "persona_jobs",
  {
    id: text("id").primaryKey(),
    contactId: text("contact_id")
      .notNull()
      .references(() => contacts.id, { onDelete: "cascade" }),
    status: text("status", {
      enum: [
        "queued",
        "running",
        "completing",
        "completed",
        "failed",
        "timeout",
        "superseded",
      ],
    })
      .notNull()
      .default("queued"),
    trigger: text("trigger", { enum: ["user", "scheduled", "template"] }).notNull(),
    force: integer("force").notNull().default(0),
    promptVersion: integer("prompt_version").notNull(),
    agentPromptVersion: integer("agent_prompt_version").notNull(),
    evidenceHash: text("evidence_hash").notNull(),
    provenance: text("provenance").notNull(),
    supersededPersonaId: text("superseded_persona_id"),
    workflowRunId: text("workflow_run_id")
      .notNull()
      .references(() => workflowRuns.id),
    rtxWorkspaceSlug: text("rtx_workspace_slug"),
    rtxThreadSlug: text("rtx_thread_slug"),
    rtxRuntimeSessionId: text("rtx_runtime_session_id"),
    agentModel: text("agent_model"),
    attempts: integer("attempts").notNull().default(0),
    resultPersonaId: text("result_persona_id"),
    error: text("error"),
    errorCode: text("error_code"),
    dispatchedAt: integer("dispatched_at"),
    completedAt: integer("completed_at"),
    ...timestamps,
  },
  (table) => [
    index("idx_persona_jobs_contact_status").on(table.contactId, table.status),
    index("idx_persona_jobs_status").on(table.status),
  ],
);

// --- Workflow Steps (individual actions within a workflow run) ---

export const workflowSteps = sqliteTable("workflow_steps", {
  id: text("id").primaryKey(),
  workflowRunId: text("workflow_run_id")
    .notNull()
    .references(() => workflowRuns.id, { onDelete: "cascade" }),
  stepIndex: integer("step_index").notNull(),
  stepType: text("step_type", {
    enum: [
      "url_fetch", "browser_scrape", "web_search", "llm_extract",
      "contact_merge", "contact_create", "contact_archive",
      "routing_decision", "sync_page", "error",
      // Agent step types (merged from agent_steps)
      "thinking", "tool_call", "tool_result", "decision", "engagement_action",
      // Phase 6 step types
      "content_create", "content_publish", "post_engagement",
    ],
  }).notNull(),
  status: text("status", {
    enum: ["pending", "running", "completed", "failed", "skipped"],
  })
    .notNull()
    .default("pending"),
  contactId: text("contact_id").references(() => contacts.id),
  url: text("url"),
  tool: text("tool"), // which tool executed this step
  input: text("input").default("{}"), // JSON
  output: text("output").default("{}"), // JSON
  error: text("error"),
  durationMs: integer("duration_ms"),
  createdAt: integer("created_at")
    .notNull()
    .default(sql`(unixepoch())`),
}, (table) => [
  index("idx_workflow_steps_run").on(table.workflowRunId),
]);

// --- Engagement Metrics (time-series snapshots) ---

export const engagementMetrics = sqliteTable("engagement_metrics", {
  id: text("id").primaryKey(),
  contentPostId: text("content_post_id")
    .notNull()
    .references(() => contentPosts.id, { onDelete: "cascade" }),
  snapshotAt: integer("snapshot_at")
    .notNull()
    .default(sql`(unixepoch())`),
  likes: integer("likes").notNull().default(0),
  comments: integer("comments").notNull().default(0),
  shares: integer("shares").notNull().default(0),
  impressions: integer("impressions").notNull().default(0),
  clicks: integer("clicks").notNull().default(0),
  bookmarks: integer("bookmarks").notNull().default(0),
  quotes: integer("quotes").notNull().default(0),
  retweets: integer("retweets").notNull().default(0),
}, (table) => [
  index("idx_engagement_metrics_post").on(table.contentPostId),
  index("idx_engagement_metrics_snapshot").on(table.snapshotAt),
]);

// --- Chat Conversations (saved chat sessions) ---

export const chatConversations = sqliteTable("chat_conversations", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  messages: text("messages").notNull(),          // JSON-serialized UIMessage[]
  messageCount: integer("message_count").notNull().default(0),
  ...timestamps,
});

// --- Snowball Seed Ledger ---

/**
 * Post URLs the Snowball Seed Scout has already queued.
 *
 * Signals is the source of truth for which seeds exist, so it must not emit the
 * same post twice — the scout has no memory across heartbeat ticks and a popular
 * post stays in a feed for hours. RTX also dedupes the schedule-agent request,
 * while this ledger prevents overlapping Signals workers from sending it twice.
 */
export const snowballSeedLedger = sqliteTable(
  "snowball_seed_ledger",
  {
    id: text("id").primaryKey(),
    /** sha256 of the normalized post URL — matches the dedupeKey sent to RTX. */
    urlHash: text("url_hash").notNull(),
    url: text("url").notNull(),
    platform: text("platform"),
    calendarEventUuid: text("calendar_event_uuid"),
    producerRunId: text("producer_run_id"),
    /**
     * `pending` is a claim taken before the calendar POST so concurrent runs
     * cannot both queue the same URL; `queued` means the calendar accepted it.
     * A `pending` row left behind by a crash goes stale and can be reclaimed.
     */
    status: text("status", { enum: ["pending", "queued"] })
      .notNull()
      .default("pending"),
    enqueuedAt: integer("enqueued_at").notNull(),
    /** Calendar `startDate` the scout assigned when the event was queued. */
    scheduledAt: integer("scheduled_at"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("idx_snowball_seed_ledger_url_hash").on(table.urlHash),
    index("idx_snowball_seed_ledger_enqueued_at").on(table.enqueuedAt),
  ],
);

// Durable Calendar intent is separate from the expiring worker claim. No row is
// pruned: an unresolved intent may already have created its Calendar event, and
// a resolved one is the record of what was sent and what the host answered.
export const snowballCalendarSubmissions = sqliteTable("snowball_calendar_submissions", {
  requestKey: text("request_key").primaryKey(),
  urlHash: text("url_hash").notNull(),
  intentJson: text("intent_json").notNull(),
  calendarEventUuid: text("calendar_event_uuid"),
  admissionState: text("admission_state"),
  templateDigest: text("template_digest"),
  deploymentKey: text("deployment_key"),
  deploymentRevision: text("deployment_revision"),
  deploymentConfigurationDigest: text("deployment_configuration_digest"),
  rejectedAt: integer("rejected_at"),
  rejectionCode: text("rejection_code"),
  // sha256 of the host-confirmed producer and installation that first sent this
  // intent. Host idempotency is per producer, so only that producer may resend it.
  producerBinding: text("producer_binding"),
  acceptedAt: integer("accepted_at"),
  ...timestamps,
}, (table) => [index("idx_snowball_calendar_submission_url").on(table.urlHash, table.createdAt)]);

// One pointer per actual Scout deployment and host-confirmed installation.
// Revision guards prevent delayed older responses from changing the current pointer.
export const snowballCalendarDeployments = sqliteTable("snowball_calendar_deployments", {
  deploymentKey: text("deployment_key").primaryKey(),
  revision: text("revision").notNull(),
  configurationDigest: text("configuration_digest").notNull(),
  predecessorTemplateDigest: text("predecessor_template_digest"),
  lastConfirmedTemplateDigest: text("last_confirmed_template_digest"),
  ...timestamps,
});

// Confirmed configuration history is scoped to the authenticated deployment.
// It prevents a rollback from declaring its own host template as predecessor.
export const snowballCalendarDeploymentTemplates = sqliteTable("snowball_calendar_deployment_templates", {
  deploymentKey: text("deployment_key").notNull(),
  configurationDigest: text("configuration_digest").notNull(),
  templateDigest: text("template_digest").notNull(),
  ...timestamps,
}, (table) => [uniqueIndex("idx_snowball_calendar_deployment_template").on(table.deploymentKey, table.configurationDigest)]);

// --- Scheduled Jobs ---

export const scheduledJobs = sqliteTable("scheduled_jobs", {
  id: text("id").primaryKey(),
  jobType: text("job_type").notNull(),
  payload: text("payload").default("{}"), // JSON
  status: text("status", { enum: ["pending", "running", "completed", "failed"] })
    .notNull()
    .default("pending"),
  runAt: integer("run_at").notNull(),
  startedAt: integer("started_at"),
  completedAt: integer("completed_at"),
  retryCount: integer("retry_count").notNull().default(0),
  maxRetries: integer("max_retries").notNull().default(3),
  error: text("error"),
  // Scheduling columns
  templateId: text("template_id").references(() => workflowTemplates.id),
  cronExpression: text("cron_expression"),
  enabled: integer("enabled").notNull().default(1),
  lastTriggeredAt: integer("last_triggered_at"),
  createdAt: integer("created_at")
    .notNull()
    .default(sql`(unixepoch())`),
});

// --- Goals (demand generation tracking) ---

export const goals = sqliteTable("goals", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  goalType: text("goal_type", {
    enum: ["audience_growth", "lead_generation", "content_engagement", "pipeline_progression"],
  }).notNull(),
  platform: text("platform", { enum: PLATFORM_ENUM }), // nullable — null = cross-platform
  targetValue: integer("target_value").notNull(),
  currentValue: integer("current_value").notNull().default(0),
  unit: text("unit").notNull(), // e.g. "contacts", "followers", "engagements", "leads"
  deadline: integer("deadline"), // nullable unix timestamp
  status: text("status", {
    enum: ["active", "achieved", "missed", "paused"],
  })
    .notNull()
    .default("active"),
  ...timestamps,
});

// --- Goal ↔ Workflow Template junction ---

export const goalWorkflows = sqliteTable("goal_workflows", {
  id: text("id").primaryKey(),
  goalId: text("goal_id")
    .notNull()
    .references(() => goals.id, { onDelete: "cascade" }),
  templateId: text("template_id")
    .notNull()
    .references(() => workflowTemplates.id, { onDelete: "cascade" }),
  contribution: text("contribution", { enum: ["primary", "supporting"] })
    .notNull()
    .default("primary"),
  ...timestamps,
});

// --- Orgs (first-class organization nodes) ---

export const orgs = sqliteTable("orgs", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  orgType: text("org_type", {
    enum: ["company", "fund", "team", "community", "other"],
  })
    .notNull()
    .default("company"),
  domain: text("domain"),
  website: text("website"),
  description: text("description"),
  location: text("location"),
  avatarUrl: text("avatar_url"),
  industry: text("industry"),
  companySize: text("company_size", { enum: COMPANY_SIZE_ENUM }),
  tags: text("tags").default("[]"),
  ownerContactId: text("owner_contact_id").references(() => contacts.id, {
    onDelete: "set null",
  }),
  accountStage: text("account_stage", { enum: ACCOUNT_STAGE_ENUM }),
  followedAt: integer("followed_at"),
  feedSeenAt: integer("feed_seen_at"),
  enrichmentScore: integer("enrichment_score").notNull().default(0),
  scope: text("scope", { enum: ["shared", "local_only"] })
    .notNull()
    .default("shared"),
  metadata: text("metadata").default("{}"),
  source: text("source"),
  createdSource: text("created_source", {
    enum: ["manual", "agent", "import", "sync", "api"],
  }),
  createdSourceDetail: text("created_source_detail"),
  createdWorkflowRunId: text("created_workflow_run_id"),
  createdTemplateId: text("created_template_id"),
  ...timestamps,
}, (table) => [
  index("idx_orgs_name").on(table.name),
  uniqueIndex("idx_orgs_domain").on(table.domain),
  index("idx_orgs_created_source").on(table.createdSource, table.createdSourceDetail),
  index("idx_orgs_created_run").on(table.createdWorkflowRunId),
  index("idx_orgs_created_template").on(table.createdTemplateId),
  index("idx_orgs_account_stage").on(table.accountStage),
  index("idx_orgs_owner").on(table.ownerContactId),
  index("idx_orgs_followed").on(table.followedAt),
]);

// --- Company intelligence ---

export const orgDomains = sqliteTable("org_domains", {
  id: text("id").primaryKey(),
  orgId: text("org_id")
    .notNull()
    .references(() => orgs.id, { onDelete: "cascade" }),
  domain: text("domain").notNull(),
  kind: text("kind", { enum: ["primary", "alias"] }).notNull().default("alias"),
  source: text("source").notNull(),
  mxStatus: text("mx_status", { enum: ["ok", "none", "error", "unknown"] })
    .notNull()
    .default("unknown"),
  catchAll: text("catch_all", { enum: ["yes", "no", "unknown"] })
    .notNull()
    .default("unknown"),
  mailCheckedAt: integer("mail_checked_at"),
  mailEvidence: text("mail_evidence").default("{}"),
  ...timestamps,
}, (table) => [
  uniqueIndex("idx_org_domains_domain").on(table.domain),
  index("idx_org_domains_org").on(table.orgId),
]);

export const orgEmailPatterns = sqliteTable("org_email_patterns", {
  id: text("id").primaryKey(),
  orgId: text("org_id")
    .notNull()
    .references(() => orgs.id, { onDelete: "cascade" }),
  pattern: text("pattern").notNull(),
  rank: integer("rank").notNull(),
  confidence: text("confidence", { enum: ["high", "medium", "low"] }).notNull(),
  score: real("score").notNull(),
  matchCount: integer("match_count").notNull().default(0),
  sampleCount: integer("sample_count").notNull().default(0),
  evidence: text("evidence").default("[]"),
  isSelected: integer("is_selected", { mode: "boolean" }).notNull().default(false),
  source: text("source").notNull(),
  evaluatedAt: integer("evaluated_at").notNull(),
  ...timestamps,
}, (table) => [
  uniqueIndex("idx_org_email_patterns_org_pattern").on(table.orgId, table.pattern),
  index("idx_org_email_patterns_org_rank").on(table.orgId, table.rank),
]);

export const contactEmailCandidates = sqliteTable("contact_email_candidates", {
  id: text("id").primaryKey(),
  contactId: text("contact_id")
    .notNull()
    .references(() => contacts.id, { onDelete: "cascade" }),
  orgId: text("org_id")
    .notNull()
    .references(() => orgs.id, { onDelete: "cascade" }),
  address: text("address").notNull(),
  addressNormalized: text("address_normalized").notNull(),
  pattern: text("pattern"),
  status: text("status", { enum: ["predicted", "uncertain", "verified", "invalid"] })
    .notNull()
    .default("predicted"),
  confidence: text("confidence", { enum: ["high", "medium", "low"] }).notNull(),
  evidence: text("evidence").default("{}"),
  source: text("source").notNull(),
  verificationMethod: text("verification_method"),
  verifiedAt: integer("verified_at"),
  checkedAt: integer("checked_at"),
  probeAttempts: integer("probe_attempts").notNull().default(0),
  promotedChannelId: text("promoted_channel_id"),
  ...timestamps,
}, (table) => [
  uniqueIndex("idx_email_candidates_contact_address").on(
    table.contactId,
    table.addressNormalized,
  ),
  index("idx_email_candidates_org_status").on(table.orgId, table.status),
]);

// Failed Network Snowball identity attestations live outside the canonical
// contact/org graph until later browser evidence promotes them.
export const snowballCandidates = sqliteTable("snowball_candidates", {
  id: text("id").primaryKey(),
  workflowRunId: text("workflow_run_id")
    .notNull()
    .references(() => workflowRuns.id, { onDelete: "cascade" }),
  templateId: text("template_id").references(() => workflowTemplates.id, {
    onDelete: "set null",
  }),
  platform: text("platform", { enum: ["linkedin"] }).notNull(),
  profileUrl: text("profile_url").notNull(),
  profileKey: text("profile_key").notNull(),
  proposedName: text("proposed_name").notNull(),
  proposedNameKey: text("proposed_name_key").notNull(),
  proposedCompany: text("proposed_company"),
  proposedTitle: text("proposed_title"),
  seedType: text("seed_type"),
  seedValue: text("seed_value"),
  status: text("status", {
    enum: ["identity_unverified", "promoted", "dismissed"],
  })
    .notNull()
    .default("identity_unverified"),
  failureReason: text("failure_reason").notNull(),
  failureMessage: text("failure_message").notNull(),
  failureDetails: text("failure_details").notNull().default("{}"),
  failureHistory: text("failure_history").notNull().default("[]"),
  attemptCount: integer("attempt_count").notNull().default(1),
  lastAttemptAt: integer("last_attempt_at").notNull(),
  promotedContactId: text("promoted_contact_id").references(() => contacts.id, {
    onDelete: "set null",
  }),
  promotedIdentityId: text("promoted_identity_id").references(() => contactIdentities.id, {
    onDelete: "set null",
  }),
  promotedOrgId: text("promoted_org_id").references(() => orgs.id, {
    onDelete: "set null",
  }),
  promotedAt: integer("promoted_at"),
  ...timestamps,
}, (table) => [
  uniqueIndex("idx_snowball_candidates_run_profile").on(
    table.workflowRunId,
    table.platform,
    table.profileKey,
  ),
  index("idx_snowball_candidates_status_updated").on(table.status, table.updatedAt),
  index("idx_snowball_candidates_profile_name").on(
    table.platform,
    table.profileKey,
    table.proposedNameKey,
  ),
]);

export const orgActivities = sqliteTable("org_activities", {
  id: text("id").primaryKey(),
  orgId: text("org_id")
    .notNull()
    .references(() => orgs.id, { onDelete: "cascade" }),
  contactId: text("contact_id").references(() => contacts.id, { onDelete: "set null" }),
  activityType: text("activity_type").notNull(),
  title: text("title").notNull(),
  summary: text("summary"),
  whyItMatters: text("why_it_matters"),
  recommendedAction: text("recommended_action").default("{}"),
  url: text("url"),
  occurredAt: integer("occurred_at").notNull(),
  actor: text("actor", { enum: ["user", "agent", "system", "sync"] }).notNull(),
  source: text("source").notNull(),
  workflowRunId: text("workflow_run_id"),
  dedupeKey: text("dedupe_key").notNull(),
  scope: text("scope", { enum: ["shared", "local_only"] })
    .notNull()
    .default("shared"),
  metadata: text("metadata").default("{}"),
  createdAt: integer("created_at")
    .notNull()
    .default(sql`(unixepoch())`),
}, (table) => [
  uniqueIndex("idx_org_activities_dedupe").on(table.dedupeKey),
  index("idx_org_activities_org_time").on(table.orgId, table.occurredAt),
]);

// --- Contact Employments (career history — Phase 2) ---

export const contactEmployments = sqliteTable("contact_employments", {
  id: text("id").primaryKey(),
  contactId: text("contact_id")
    .notNull()
    .references(() => contacts.id, { onDelete: "cascade" }),
  orgId: text("org_id")
    .notNull()
    .references(() => orgs.id, { onDelete: "cascade" }),
  title: text("title"),
  startedAt: integer("started_at"),
  endedAt: integer("ended_at"),
  isCurrent: integer("is_current", { mode: "boolean" }).notNull().default(true),
  scope: text("scope", { enum: ["shared", "local_only"] })
    .notNull()
    .default("shared"),
  source: text("source").notNull(),
  metadata: text("metadata").default("{}"),
  ...timestamps,
}, (table) => [
  index("idx_employment_contact_current").on(table.contactId, table.isCurrent),
  index("idx_employment_org").on(table.orgId),
]);

// --- Org Identities (org-level platform accounts; ADR-022-5) ---

export const orgIdentities = sqliteTable("org_identities", {
  id: text("id").primaryKey(),
  orgId: text("org_id")
    .notNull()
    .references(() => orgs.id, { onDelete: "cascade" }),
  platform: text("platform").notNull(),
  platformUserId: text("platform_user_id").notNull(),
  platformHandle: text("platform_handle"),
  platformUrl: text("platform_url"),
  platformData: text("platform_data").default("{}"),
  displayName: text("display_name"),
  bio: text("bio"),
  avatarUrl: text("avatar_url"),
  location: text("location"),
  websiteUrl: text("website_url"),
  isVerified: integer("is_verified", { mode: "boolean" }),
  followersCount: integer("followers_count"),
  followingCount: integer("following_count"),
  postsCount: integer("posts_count"),
  listedCount: integer("listed_count"),
  platformCreatedAt: integer("platform_created_at"),
  statsUpdatedAt: integer("stats_updated_at"),
  isPrimary: integer("is_primary").notNull().default(0),
  isActive: integer("is_active").notNull().default(1),
  lastSyncedAt: integer("last_synced_at"),
  syncErrors: text("sync_errors"),
  ...timestamps,
}, (table) => [
  uniqueIndex("idx_org_identity_platform_user").on(table.platform, table.platformUserId),
  index("idx_org_identity_org").on(table.orgId),
]);

// --- Org Identity Metrics (snapshot pattern, mirrors identity_metrics) ---

export const orgIdentityMetrics = sqliteTable("org_identity_metrics", {
  id: text("id").primaryKey(),
  orgIdentityId: text("org_identity_id")
    .notNull()
    .references(() => orgIdentities.id, { onDelete: "cascade" }),
  snapshotAt: integer("snapshot_at")
    .notNull()
    .default(sql`(unixepoch())`),
  followersCount: integer("followers_count"),
  followingCount: integer("following_count"),
  postsCount: integer("posts_count"),
  listedCount: integer("listed_count"),
  engagementRate: real("engagement_rate"),
  metadata: text("metadata").default("{}"),
}, (table) => [
  index("idx_org_identity_metrics_identity_time").on(table.orgIdentityId, table.snapshotAt),
]);

// --- Niches (derived interest / firmographic clusters; spec §3 Niche node) ---

export const niches = sqliteTable("niches", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  description: text("description"),
  nicheType: text("niche_type", {
    enum: ["interest", "firmographic", "behavioral", "custom"],
  })
    .notNull()
    .default("interest"),
  status: text("status", { enum: ["candidate", "active", "merged", "archived"] })
    .notNull()
    .default("active"),
  mergedIntoNicheId: text("merged_into_niche_id"),
  scope: text("scope", { enum: ["shared", "local_only"] })
    .notNull()
    .default("shared"),
  source: text("source"),
  metadata: text("metadata").default("{}"),
  ...timestamps,
}, (table) => [
  uniqueIndex("idx_niches_slug").on(table.slug),
  index("idx_niches_status").on(table.status),
]);

// --- Events (#564: a conference, hackathon or meetup as a first-class CRM node) ---

/** Where an event is listed. An open list: a new provider is a code change, not a migration. */
export const EVENT_PROVIDERS = ["luma", "eventbrite", "meetup", "other"] as const;
/** Operator facts the dates can't tell. The phase (upcoming/live/past) is derived on read. */
export const EVENT_STATUSES = ["active", "cancelled"] as const;
/** Derived on read from the dates (see `eventPhase`), never stored. */
export const EVENT_PHASES = ["unscheduled", "upcoming", "live", "past"] as const;
/** Roles are edges into the event: contact roles, then org roles. One list, read by the tool schemas too. */
export const EVENT_CONTACT_ROLES = ["registered_for", "attended", "spoke_at", "judged"] as const;
export const EVENT_ORG_ROLES = ["sponsored", "organized"] as const;
export const EVENT_ROLES = [...EVENT_CONTACT_ROLES, ...EVENT_ORG_ROLES] as const;

export const events = sqliteTable("events", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  /** Unix seconds; null while the date is not known. */
  startsAt: integer("starts_at"),
  endsAt: integer("ends_at"),
  /** IANA zone, for display only; the timestamps are absolute. */
  timezone: text("timezone"),
  venue: text("venue"),
  provider: text("provider", { enum: EVENT_PROVIDERS }),
  /** The event page, normalized (`normalizeEventSourceUrl`); one event per URL. */
  sourceUrl: text("source_url"),
  status: text("status", { enum: EVENT_STATUSES }).notNull().default("active"),
  description: text("description"),
  // Organizers and sponsors are `organized` / `sponsored` edges from orgs, not columns.
  scope: text("scope", { enum: ["shared", "local_only"] })
    .notNull()
    .default("shared"),
  metadata: text("metadata").default("{}"),
  ...timestamps,
}, (table) => [
  uniqueIndex("idx_events_source_url")
    .on(table.sourceUrl)
    .where(sql`${table.sourceUrl} IS NOT NULL`),
  index("idx_events_starts_at").on(table.startsAt),
]);

// --- Launches (GTM campaign node; spec §3 Launch) ---

export const launches = sqliteTable("launches", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  brief: text("brief"),
  status: text("status", {
    enum: LAUNCH_STATUS_ENUM,
  })
    .notNull()
    .default("draft"),
  primaryPlatform: text("primary_platform"),
  audienceSpec: text("audience_spec").default("{}"),
  workflowTemplateId: text("workflow_template_id").references(() => workflowTemplates.id),
  scope: text("scope", { enum: ["shared", "local_only"] })
    .notNull()
    .default("shared"),
  source: text("source"),
  metadata: text("metadata").default("{}"),
  launchedAt: integer("launched_at"),
  completedAt: integer("completed_at"),
  ...timestamps,
}, (table) => [
  index("idx_launches_status").on(table.status),
]);

// --- Variants (generated creatives under a launch; spec §3 Variant) ---

export const variants = sqliteTable("variants", {
  id: text("id").primaryKey(),
  launchId: text("launch_id")
    .notNull()
    .references(() => launches.id, { onDelete: "cascade" }),
  label: text("label"),
  variantType: text("variant_type").notNull().default("post"),
  body: text("body"),
  contentItemId: text("content_item_id").references(() => contentItems.id),
  status: text("status", {
    enum: VARIANT_STATUS_ENUM,
  })
    .notNull()
    .default("draft"),
  predictedScore: real("predicted_score"),
  predictionConfidence: real("prediction_confidence"),
  predictedMetrics: text("predicted_metrics").default("{}"),
  predictionModel: text("prediction_model"),
  simulatedAt: integer("simulated_at"),
  generationModel: text("generation_model"),
  generationMetadata: text("generation_metadata").default("{}"),
  metadata: text("metadata").default("{}"),
  ...timestamps,
}, (table) => [
  index("idx_variants_launch").on(table.launchId),
  index("idx_variants_content_item").on(table.contentItemId),
]);

// --- Simulation Runs (Wind Tunnel executions; schema Phase 3 §4.1) ---

export const simulationRuns = sqliteTable("simulation_runs", {
  id: text("id").primaryKey(),
  variantId: text("variant_id")
    .notNull()
    .references(() => variants.id, { onDelete: "cascade" }),
  batchId: text("batch_id"),
  status: text("status", {
    enum: SIMULATION_RUN_STATUS_ENUM,
  })
    .notNull()
    .default("pending"),
  populationSpec: text("population_spec").default("{}"),
  agentCount: integer("agent_count").notNull().default(0),
  predictionModel: text("prediction_model"),
  config: text("config").default("{}"),
  predictedScore: real("predicted_score"),
  predictionConfidence: real("prediction_confidence"),
  predictedMetrics: text("predicted_metrics").default("{}"),
  error: text("error"),
  scope: text("scope", { enum: ["shared", "local_only"] })
    .notNull()
    .default("shared"),
  source: text("source").notNull().default("agent"),
  workflowRunId: text("workflow_run_id").references(() => workflowRuns.id),
  transcriptsPrunedAt: integer("transcripts_pruned_at"),
  startedAt: integer("started_at"),
  completedAt: integer("completed_at"),
  ...timestamps,
}, (table) => [
  index("idx_sim_runs_variant_completed").on(table.variantId, table.completedAt),
  index("idx_sim_runs_batch").on(table.batchId),
  index("idx_sim_runs_status").on(table.status),
]);

// --- Simulation Agents (per-run synthetic population; schema Phase 3 §4.1) ---

export const simulationAgents = sqliteTable("simulation_agents", {
  id: text("id").primaryKey(),
  simulationRunId: text("simulation_run_id")
    .notNull()
    .references(() => simulationRuns.id, { onDelete: "cascade" }),
  contactId: text("contact_id").references(() => contacts.id, { onDelete: "set null" }),
  orgId: text("org_id").references(() => orgs.id, { onDelete: "set null" }),
  contactPersonaId: text("contact_persona_id").references(() => contactPersonas.id, {
    onDelete: "set null",
  }),
  grounding: text("grounding").default("{}"),
  engagementScore: real("engagement_score"),
  outcome: text("outcome"),
  predictedActions: text("predicted_actions").default("[]"),
  metadata: text("metadata").default("{}"),
  createdAt: integer("created_at")
    .notNull()
    .default(sql`(unixepoch())`),
}, (table) => [
  index("idx_sim_agents_run").on(table.simulationRunId),
  index("idx_sim_agents_contact").on(table.contactId),
  index("idx_sim_agents_persona").on(table.contactPersonaId),
]);

// --- Simulation Transcripts (per-agent dialogue; schema Phase 3 §4.2 / ADR-022-11) ---

export const simulationTranscripts = sqliteTable("simulation_transcripts", {
  id: text("id").primaryKey(),
  simulationAgentId: text("simulation_agent_id")
    .notNull()
    .references(() => simulationAgents.id, { onDelete: "cascade" }),
  content: text("content").notNull(),
  byteSize: integer("byte_size").notNull(),
  tokenCount: integer("token_count"),
  createdAt: integer("created_at")
    .notNull()
    .default(sql`(unixepoch())`),
}, (table) => [
  uniqueIndex("idx_sim_transcripts_agent").on(table.simulationAgentId),
]);

// --- Simulation Calibrations (predicted vs actual; schema Phase 3 §4.3 / ADR-022-12) ---

export const simulationCalibrations = sqliteTable("simulation_calibrations", {
  id: text("id").primaryKey(),
  simulationRunId: text("simulation_run_id")
    .notNull()
    .references(() => simulationRuns.id, { onDelete: "cascade" }),
  variantId: text("variant_id")
    .notNull()
    .references(() => variants.id, { onDelete: "cascade" }),
  contentItemId: text("content_item_id").references(() => contentItems.id, {
    onDelete: "set null",
  }),
  contentPostId: text("content_post_id").references(() => contentPosts.id),
  observedFrom: integer("observed_from").notNull(),
  observedUntil: integer("observed_until").notNull(),
  actualScore: real("actual_score"),
  actualMetrics: text("actual_metrics").default("{}"),
  scoreError: real("score_error"),
  calibration: text("calibration").default("{}"),
  workflowRunId: text("workflow_run_id").references(() => workflowRuns.id),
  source: text("source").notNull().default("workflow"),
  computedAt: integer("computed_at")
    .notNull()
    .default(sql`(unixepoch())`),
}, (table) => [
  index("idx_sim_calibrations_run_window").on(table.simulationRunId, table.observedUntil),
  index("idx_sim_calibrations_variant").on(table.variantId),
]);

// --- Embeddings (per-node derived vectors; ADR-022-4 / Amendment C) ---

export const embeddings = sqliteTable("embeddings", {
  id: text("id").primaryKey(),
  nodeType: text("node_type").notNull(),
  nodeId: text("node_id").notNull(),
  kind: text("kind").notNull().default("profile"),
  model: text("model").notNull(),
  dims: integer("dims").notNull(),
  vector: blob("vector", { mode: "buffer" }).notNull(),
  contentHash: text("content_hash").notNull(),
  scope: text("scope", { enum: ["shared", "local_only"] })
    .notNull()
    .default("shared"),
  ...timestamps,
}, (table) => [
  uniqueIndex("idx_embeddings_node_kind_model").on(
    table.nodeType,
    table.nodeId,
    table.kind,
    table.model,
  ),
  index("idx_embeddings_model_kind").on(table.model, table.kind),
  index("idx_embeddings_node").on(table.nodeType, table.nodeId, table.kind),
  index("idx_embeddings_semantic_search").on(
    table.model,
    table.kind,
    table.dims,
    table.nodeType,
    table.scope,
  ),
]);

// --- Graph Edges (polymorphic typed-edge overlay) ---

export const graphEdges = sqliteTable("graph_edges", {
  id: text("id").primaryKey(),
  srcType: text("src_type", {
    enum: [
      "contact",
      "org",
      "content",
      "goal",
      "niche",
      "launch",
      "variant",
      "interaction",
      "workflow_run",
      "platform_identity",
      "org_identity",
      "event",
    ],
  }).notNull(),
  srcId: text("src_id").notNull(),
  dstType: text("dst_type", {
    enum: [
      "contact",
      "org",
      "content",
      "goal",
      "niche",
      "launch",
      "variant",
      "interaction",
      "workflow_run",
      "platform_identity",
      "org_identity",
      "event",
    ],
  }).notNull(),
  dstId: text("dst_id").notNull(),
  edgeType: text("edge_type").notNull(),
  weight: real("weight"),
  properties: text("properties").default("{}"),
  propertiesPrivate: text("properties_private"),
  scope: text("scope", { enum: ["shared", "local_only"] })
    .notNull()
    .default("shared"),
  source: text("source"),
  firstSeenAt: integer("first_seen_at")
    .notNull()
    .default(sql`(unixepoch())`),
  lastSeenAt: integer("last_seen_at")
    .notNull()
    .default(sql`(unixepoch())`),
  ...timestamps,
}, (table) => [
  uniqueIndex("idx_edge_identity").on(
    table.edgeType,
    table.srcType,
    table.srcId,
    table.dstType,
    table.dstId,
  ),
  index("idx_edge_src").on(table.srcType, table.srcId, table.edgeType),
  index("idx_edge_dst").on(table.dstType, table.dstId, table.edgeType),
]);

// --- Interactions (append-only event log) ---

export const interactions = sqliteTable("interactions", {
  id: text("id").primaryKey(),
  contactId: text("contact_id")
    .notNull()
    .references(() => contacts.id, { onDelete: "cascade" }),
  orgId: text("org_id").references(() => orgs.id, { onDelete: "set null" }),
  interactionType: text("interaction_type").notNull(),
  direction: text("direction", { enum: ["inbound", "outbound", "mutual"] }),
  summary: text("summary"),
  isMeaningful: integer("is_meaningful", { mode: "boolean" }).notNull().default(false),
  occurredAt: integer("occurred_at").notNull(),
  scope: text("scope", { enum: ["shared", "local_only"] })
    .notNull()
    .default("local_only"),
  source: text("source").notNull(),
  engagementId: text("engagement_id").references(() => engagements.id),
  contentItemId: text("content_item_id").references(() => contentItems.id, { onDelete: "set null" }),
  contentPostId: text("content_post_id").references(() => contentPosts.id),
  platform: text("platform", { enum: PLATFORM_ENUM }),
  workflowRunId: text("workflow_run_id").references(() => workflowRuns.id),
  metadata: text("metadata").default("{}"),
  createdAt: integer("created_at")
    .notNull()
    .default(sql`(unixepoch())`),
}, (table) => [
  index("idx_interactions_contact_time").on(table.contactId, table.occurredAt),
  index("idx_interactions_org").on(table.orgId),
  index("idx_interactions_content_post").on(table.contentPostId),
  uniqueIndex("idx_interactions_engagement").on(table.engagementId),
]);

// --- Contact Personas (AI-derived, versioned, cross-platform) ---

export const contactPersonas = sqliteTable("contact_personas", {
  id: text("id").primaryKey(),
  contactId: text("contact_id")
    .notNull()
    .references(() => contacts.id, { onDelete: "cascade" }),
  status: text("status", { enum: ["active", "superseded"] })
    .notNull()
    .default("active"),
  archetype: text("archetype"),
  tone: text("tone"),
  summary: text("summary"),
  description: text("description"),
  interests: text("interests").default("[]"),
  conversionTriggers: text("conversion_triggers").default("[]"),
  engagementFormats: text("engagement_formats").default("[]"),
  confidence: real("confidence"),
  scope: text("scope", { enum: ["shared", "local_only"] })
    .notNull()
    .default("shared"),
  model: text("model"),
  sourceWindow: text("source_window").default("{}"),
  workflowRunId: text("workflow_run_id").references(() => workflowRuns.id),
  generatedAt: integer("generated_at")
    .notNull()
    .default(sql`(unixepoch())`),
  supersededAt: integer("superseded_at"),
  ...timestamps,
}, (table) => [
  index("idx_personas_contact_status").on(table.contactId, table.status),
]);

// --- Contact Runbooks (#733 Phase 2: evidence-cited outreach strategy, versioned per goal) ---

/** One researched strategy for a contact and goal. At most one is active; a newer one supersedes it. */
export const contactRunbooks = sqliteTable("contact_runbooks", {
  id: text("id").primaryKey(),
  contactId: text("contact_id")
    .notNull()
    .references(() => contacts.id, { onDelete: "cascade" }),
  goal: text("goal", { enum: RELATIONSHIP_GOAL_ENUM }).notNull(),
  status: text("status", { enum: ["active", "superseded"] })
    .notNull()
    .default("active"),
  scope: text("scope", { enum: ["shared", "local_only"] })
    .notNull()
    .default("local_only"),
  archetype: text("archetype", { enum: RUNBOOK_ARCHETYPE_ENUM }).notNull(),
  recommendedChannel: text("recommended_channel").notNull(),
  channelHandleOrUrl: text("channel_handle_or_url"),
  channelRationale: text("channel_rationale"),
  headline: text("headline").notNull(),
  strategy: text("strategy").notNull(),
  liveHooks: text("live_hooks").notNull().default("[]"), // JSON LiveHook[]
  steps: text("steps").notNull().default("[]"), // JSON RunbookStep[]
  profileDeltas: text("profile_deltas").notNull().default("[]"), // JSON ProfileDelta[]
  confidence: real("confidence").notNull(), // 0–1
  evidenceHash: text("evidence_hash").notNull(), // the contact as it was when the job started
  sourceWindow: text("source_window").notNull().default("{}"), // JSON: evidence ids and scope
  liveReconAt: integer("live_recon_at"),
  expiresAt: integer("expires_at").notNull(),
  model: text("model"),
  workflowRunId: text("workflow_run_id").references(() => workflowRuns.id, { onDelete: "set null" }),
  generatedAt: integer("generated_at")
    .notNull()
    .default(sql`(unixepoch())`),
  supersededAt: integer("superseded_at"),
  ...timestamps,
}, (table) => [
  uniqueIndex("idx_contact_runbooks_active")
    .on(table.contactId, table.goal)
    .where(sql`status = 'active'`),
  index("idx_contact_runbooks_contact").on(table.contactId, table.goal, table.status),
]);

/** One research run for a contact and goal. At most one is open (`queued` or `running`). */
export const runbookJobs = sqliteTable("runbook_jobs", {
  id: text("id").primaryKey(),
  contactId: text("contact_id")
    .notNull()
    .references(() => contacts.id, { onDelete: "cascade" }),
  goal: text("goal", { enum: RELATIONSHIP_GOAL_ENUM }).notNull(),
  status: text("status", { enum: RUNBOOK_JOB_STATUS_ENUM }).notNull().default("queued"),
  mode: text("mode", { enum: RUNBOOK_JOB_MODE_ENUM }).notNull().default("live_recon"),
  trigger: text("trigger", { enum: RUNBOOK_JOB_TRIGGER_ENUM }).notNull(),
  promptVersion: integer("prompt_version").notNull(),
  evidenceHash: text("evidence_hash").notNull(),
  evidence: text("evidence").notNull(), // JSON: the snapshot the agent was given
  provenance: text("provenance").notNull(), // JSON: source ids and scope
  supersededRunbookId: text("superseded_runbook_id"),
  workflowRunId: text("workflow_run_id")
    .notNull()
    .references(() => workflowRuns.id, { onDelete: "cascade" }),
  dispatchState: text("dispatch_state", { enum: RUNBOOK_DISPATCH_STATE_ENUM }),
  rtxWorkspaceSlug: text("rtx_workspace_slug"),
  rtxThreadSlug: text("rtx_thread_slug"),
  rtxRuntimeSessionId: text("rtx_runtime_session_id"),
  browserLeaseId: text("browser_lease_id"),
  agentModel: text("agent_model"),
  attempts: integer("attempts").notNull().default(0),
  resultRunbookId: text("result_runbook_id"),
  error: text("error"),
  errorCode: text("error_code"),
  deadlineAt: integer("deadline_at").notNull(),
  dispatchedAt: integer("dispatched_at"),
  completedAt: integer("completed_at"),
  releasedAt: integer("released_at"), // when the ended job's terminal and browser were released
  ...timestamps,
}, (table) => [
  uniqueIndex("idx_runbook_jobs_open")
    .on(table.contactId, table.goal)
    .where(sql`status IN ('queued', 'running')`),
  index("idx_runbook_jobs_contact").on(table.contactId, table.goal, table.status),
  index("idx_runbook_jobs_status").on(table.status, table.deadlineAt),
  index("idx_runbook_jobs_workflow_run").on(table.workflowRunId),
]);

// --- Goal Progress (time-series snapshots) ---

export const goalProgress = sqliteTable("goal_progress", {
  id: text("id").primaryKey(),
  goalId: text("goal_id")
    .notNull()
    .references(() => goals.id, { onDelete: "cascade" }),
  value: integer("value").notNull(), // absolute value at snapshot time
  delta: integer("delta").notNull(), // change from previous
  source: text("source"), // workflow run ID, "manual", or "system"
  note: text("note"), // descriptive text
  snapshotAt: integer("snapshot_at")
    .notNull()
    .default(sql`(unixepoch())`),
}, (table) => [
  index("idx_goal_progress_goal").on(table.goalId),
  index("idx_goal_progress_snapshot").on(table.snapshotAt),
]);
