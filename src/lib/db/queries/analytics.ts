/**
 * Analytics query functions — all sync (better-sqlite3).
 * Each accepts `since` as a Unix timestamp (seconds) for time filtering.
 * Uses raw SQL via db.$client for complex aggregations.
 */

import { POST_CHECK_ACTIVITY } from "@/lib/db/queries/content-activities";
import { notProposedSql } from "@/lib/db/queries/interaction-proposals";
import { db } from "@/lib/db/client";
import { PLATFORMS } from "@/lib/db/platforms";
import {
  getAnalyticsMetrics,
  getEngagementMetrics,
  type AnalyticsMetric,
} from "@/lib/analytics/platform-columns";

// Access the underlying better-sqlite3 Database instance
const raw = db.$client;

// ── Overview Queries ──────────────────────────────

const DAY = 86_400;
/** Every time zone in use is a multiple of 15 minutes away from UTC, so a quarter hour never spans two days. */
const QUARTER_HOUR = 900;
/** All time is shown by day up to this many days, then by month. */
const MAX_DAYS_BY_DAY = 366;

const DAY_ON_THIS_COMPUTER = new Intl.DateTimeFormat("sv-SE");

/** Turns a Unix time into its day ("2026-12-31") in a zone; an unknown zone counts as this computer's. */
function dayIn(timeZone: string | null): (unix: number) => string {
  let format = DAY_ON_THIS_COMPUTER;
  try {
    if (timeZone) format = new Intl.DateTimeFormat("sv-SE", { timeZone });
  } catch {
    // Not a zone that Intl knows.
  }
  return (unix) => format.format(unix * 1000);
}

/**
 * New contacts for each of the last `days` days in `timeZone`, today included, or since the first
 * contact when `days` is null. Days and months without a new contact are there with 0; a contact dated
 * after now isn't counted. Without any contact there are no points.
 */
export function getContactGrowth(
  days: number | null,
  timeZone: string | null
): { unit: "day" | "month"; points: { date: string; count: number }[] } {
  const { first } = raw.prepare("SELECT MIN(created_at) AS first FROM contacts").get() as { first: number | null };
  if (first === null) return { unit: "day", points: [] };

  const now = Math.floor(Date.now() / 1000);
  const dayOf = dayIn(timeZone);
  // Days are counted as dates in UTC, where each has 24 hours.
  const today = Date.parse(dayOf(now)) / 1000;
  const start = days === null ? Date.parse(dayOf(Math.min(first, now))) / 1000 : today - (days - 1) * DAY;
  const unit = (today - start) / DAY < MAX_DAYS_BY_DAY ? "day" : "month";
  const label = (day: string) => (unit === "day" ? day : day.slice(0, 7));

  const counts = new Map<string, number>();
  for (let day = start; day <= today; day += DAY) {
    counts.set(label(new Date(day * 1000).toISOString().slice(0, 10)), 0);
  }
  const slots = raw
    .prepare(
      `SELECT created_at / ${QUARTER_HOUR} AS slot, COUNT(*) AS count
       FROM contacts
       WHERE created_at >= ? AND created_at <= ?
       GROUP BY slot`
    )
    // A day begins up to 14 hours before the same date in UTC; what is too early has no place below.
    .all(start - DAY, now) as { slot: number; count: number }[];
  for (const { slot, count } of slots) {
    const key = label(dayOf(slot * QUARTER_HOUR));
    const soFar = counts.get(key);
    if (soFar !== undefined) counts.set(key, soFar + count);
  }
  return { unit, points: Array.from(counts, ([date, count]) => ({ date, count })) };
}

/** Enrichment score distribution in 5 buckets. */
export function getEnrichmentDistribution(): { bucket: string; count: number }[] {
  return raw
    .prepare(
      `SELECT
         CASE
           WHEN enrichment_score <= 20 THEN '0-20'
           WHEN enrichment_score <= 40 THEN '21-40'
           WHEN enrichment_score <= 60 THEN '41-60'
           WHEN enrichment_score <= 80 THEN '61-80'
           ELSE '81-100'
         END AS bucket,
         COUNT(*) AS count
       FROM contacts
       GROUP BY bucket
       ORDER BY MIN(enrichment_score) ASC`
    )
    .all() as { bucket: string; count: number }[];
}

/** Contacts by platform (from identities table). */
export function getPlatformMix(): { platform: string; count: number }[] {
  return raw
    .prepare(
      `SELECT platform, COUNT(DISTINCT contact_id) AS count
       FROM contact_identities
       GROUP BY platform
       ORDER BY count DESC`
    )
    .all() as { platform: string; count: number }[];
}

// ── Agent Cost Queries ────────────────────────────

export interface AgentCostSummary {
  totalCost: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalRuns: number;
}

/** Aggregate cost/token totals for agent-type workflow runs. */
export function getAgentCostSummary(since: number): AgentCostSummary {
  const row = raw
    .prepare(
      `SELECT
         COALESCE(SUM(cost_usd), 0) AS totalCost,
         COALESCE(SUM(input_tokens), 0) AS totalInputTokens,
         COALESCE(SUM(output_tokens), 0) AS totalOutputTokens,
         COUNT(*) AS totalRuns
       FROM workflow_runs
       WHERE model IS NOT NULL AND created_at >= ?`
    )
    .get(since) as AgentCostSummary | undefined;
  return row ?? { totalCost: 0, totalInputTokens: 0, totalOutputTokens: 0, totalRuns: 0 };
}

/** Agent cost over time, grouped by day. */
export function getAgentCostOverTime(since: number): { date: string; cost: number; runs: number }[] {
  return raw
    .prepare(
      `SELECT
         date(COALESCE(completed_at, created_at), 'unixepoch') AS date,
         SUM(cost_usd) AS cost,
         COUNT(*) AS runs
       FROM workflow_runs
       WHERE model IS NOT NULL AND created_at >= ?
       GROUP BY date
       ORDER BY date ASC`
    )
    .all(since) as { date: string; cost: number; runs: number }[];
}

/** Cost breakdown by workflow type. */
export function getCostByWorkflowType(since: number): { workflowType: string; cost: number; runs: number }[] {
  return raw
    .prepare(
      `SELECT
         workflow_type AS workflowType,
         SUM(cost_usd) AS cost,
         COUNT(*) AS runs
       FROM workflow_runs
       WHERE model IS NOT NULL AND created_at >= ?
       GROUP BY workflow_type
       ORDER BY cost DESC`
    )
    .all(since) as { workflowType: string; cost: number; runs: number }[];
}

/** Token usage breakdown by model. */
export function getTokenUsageByModel(since: number): { model: string; inputTokens: number; outputTokens: number }[] {
  return raw
    .prepare(
      `SELECT
         model,
         SUM(input_tokens) AS inputTokens,
         SUM(output_tokens) AS outputTokens
       FROM workflow_runs
       WHERE model IS NOT NULL AND created_at >= ?
       GROUP BY model
       ORDER BY (SUM(input_tokens) + SUM(output_tokens)) DESC`
    )
    .all(since) as { model: string; inputTokens: number; outputTokens: number }[];
}

/** Cost per template with averages. */
export function getCostPerTemplate(since: number): {
  templateId: string;
  templateName: string;
  totalCost: number;
  runCount: number;
  avgCost: number;
}[] {
  return raw
    .prepare(
      `SELECT
         wr.template_id AS templateId,
         COALESCE(wt.name, 'Ad-hoc') AS templateName,
         SUM(wr.cost_usd) AS totalCost,
         COUNT(*) AS runCount,
         AVG(wr.cost_usd) AS avgCost
       FROM workflow_runs wr
       LEFT JOIN workflow_templates wt ON wt.id = wr.template_id
       WHERE wr.model IS NOT NULL AND wr.created_at >= ?
       GROUP BY wr.template_id
       ORDER BY totalCost DESC`
    )
    .all(since) as {
    templateId: string;
    templateName: string;
    totalCost: number;
    runCount: number;
    avgCost: number;
  }[];
}

/** Workflow success/failure rate by type. */
export function getWorkflowSuccessRate(since: number): {
  workflowType: string;
  completed: number;
  failed: number;
  total: number;
}[] {
  return raw
    .prepare(
      `SELECT
         workflow_type AS workflowType,
         SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
         SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
         COUNT(*) AS total
       FROM workflow_runs
       WHERE created_at >= ?
       GROUP BY workflow_type
       ORDER BY total DESC`
    )
    .all(since) as {
    workflowType: string;
    completed: number;
    failed: number;
    total: number;
  }[];
}

/** Average duration by workflow type (seconds). */
export function getAvgDurationByType(since: number): { workflowType: string; avgDurationSeconds: number }[] {
  return raw
    .prepare(
      `SELECT
         workflow_type AS workflowType,
         AVG(completed_at - started_at) AS avgDurationSeconds
       FROM workflow_runs
       WHERE completed_at IS NOT NULL AND started_at IS NOT NULL AND created_at >= ?
       GROUP BY workflow_type
       ORDER BY avgDurationSeconds DESC`
    )
    .all(since) as { workflowType: string; avgDurationSeconds: number }[];
}

// ── Engagement Queries ────────────────────────────

/** Signals looking at its own post is not engagement. */
const NOT_A_CHECK = `activity_type <> '${POST_CHECK_ACTIVITY}'`;
/** A logged proposal didn't happen (#553). */
const NOT_PROPOSED = notProposedSql("metadata");

/** Engagement volume over time, grouped by day + type (interactions ∪ content_activities). */
export function getEngagementVolume(since: number): { date: string; type: string; count: number }[] {
  return raw
    .prepare(
      `SELECT
         date(occurred_at, 'unixepoch') AS date,
         event_type AS type,
         COUNT(*) AS count
       FROM (
         SELECT occurred_at, interaction_type AS event_type
         FROM interactions
         WHERE occurred_at >= ? AND ${NOT_PROPOSED}
         UNION ALL
         SELECT occurred_at, activity_type AS event_type
         FROM content_activities
         WHERE occurred_at >= ? AND ${NOT_A_CHECK}
       )
       GROUP BY date, event_type
       ORDER BY date ASC`
    )
    .all(since, since) as { date: string; type: string; count: number }[];
}

/** Inbound vs outbound events, grouped by week (interactions ∪ content_activities). */
export function getEngagementDirectionSummary(since: number): { period: string; inbound: number; outbound: number }[] {
  return raw
    .prepare(
      `SELECT
         strftime('%Y-W%W', occurred_at, 'unixepoch') AS period,
         SUM(CASE WHEN direction = 'inbound' THEN 1 ELSE 0 END) AS inbound,
         SUM(CASE WHEN direction = 'outbound' THEN 1 ELSE 0 END) AS outbound
       FROM (
         SELECT occurred_at, direction FROM interactions WHERE occurred_at >= ? AND ${NOT_PROPOSED}
         UNION ALL
         SELECT occurred_at, direction FROM content_activities WHERE occurred_at >= ? AND ${NOT_A_CHECK}
       )
       GROUP BY period
       ORDER BY period ASC`
    )
    .all(since, since) as { period: string; inbound: number; outbound: number }[];
}

/** Event type breakdown (interactions ∪ content_activities). */
export function getEngagementTypeBreakdown(since: number): { type: string; count: number }[] {
  return raw
    .prepare(
      `SELECT event_type AS type, COUNT(*) AS count
       FROM (
         SELECT interaction_type AS event_type FROM interactions WHERE occurred_at >= ? AND ${NOT_PROPOSED}
         UNION ALL
         SELECT activity_type AS event_type FROM content_activities WHERE occurred_at >= ? AND ${NOT_A_CHECK}
       )
       GROUP BY event_type
       ORDER BY count DESC`
    )
    .all(since, since) as { type: string; count: number }[];
}

/** Top engaged contacts by interaction count (relationship events only). */
export function getTopEngagedContacts(since: number, limit = 10): {
  contactId: string;
  name: string;
  count: number;
}[] {
  return raw
    .prepare(
      `SELECT
         i.contact_id AS contactId,
         c.name,
         COUNT(*) AS count
       FROM interactions i
       JOIN contacts c ON c.id = i.contact_id
       WHERE i.occurred_at >= ? AND ${notProposedSql("i.metadata")}
       GROUP BY i.contact_id
       ORDER BY count DESC
       LIMIT ?`
    )
    .all(since, limit) as { contactId: string; name: string; count: number }[];
}

// ── Content Queries ───────────────────────────────

/** Content published over time, grouped by day. */
export function getContentPublishedOverTime(since: number): { date: string; count: number }[] {
  return raw
    .prepare(
      `SELECT
         date(published_at, 'unixepoch') AS date,
         COUNT(*) AS count
       FROM content_posts
       WHERE published_at IS NOT NULL AND published_at >= ?
       GROUP BY date(published_at, 'unixepoch')
       ORDER BY date ASC`
    )
    .all(since) as { date: string; count: number }[];
}

/**
 * Each post's newest snapshot, for the posts whose newest one was taken since the first parameter.
 * Snapshots taken in the same second are told apart by the order they were written in.
 *
 * It is looked up per post, so the time doesn't depend on how many snapshots the range holds, and
 * only the chosen ones are read whole.
 */
const NEWEST_SNAPSHOTS = `
  SELECT em.*
  FROM content_posts post
  JOIN engagement_metrics em ON em.rowid = (
    SELECT newest.rowid
    FROM engagement_metrics newest
    WHERE newest.content_post_id = post.id
    ORDER BY newest.snapshot_at DESC, newest.rowid DESC
    LIMIT 1
  )
  WHERE em.snapshot_at >= ?`;

/**
 * Sum of a platform's counters, built from the same registry the UI renders columns from.
 *
 * Hardcoding one expression made X's sum exclude Quotes (a column X displays) while including
 * shares (always 0 on X), so the row did not add up to what the user could see.
 */
function sumExpression(
  metricsFor: (platform: string | null) => readonly AnalyticsMetric[]
): string {
  const sum = (platform: string | null) =>
    metricsFor(platform)
      .map((metric) => `em.${metric.key}`)
      .join(" + ") || "0";
  const branches = PLATFORMS.map((platform) => `WHEN '${platform}' THEN ${sum(platform)}`);
  return `CASE pa.platform ${branches.join(" ")} ELSE ${sum(null)} END`;
}

export type TopPostRow = {
  title: string | null;
  /** Platform the post was published through, or null when the account is unknown. */
  platform: string | null;
  platformUrl: string | null;
  likes: number;
  comments: number;
  shares: number;
  retweets: number;
  quotes: number;
  impressions: number;
  /** Sum of the engagement counters the platform displays; views are not engagement. */
  engagement: number;
  /** Every counter the platform displays: `engagement` + `impressions`. */
  total: number;
};

/**
 * Top posts by engagement, ranked within each platform; equal posts are ordered by views.
 *
 * Counts each post's newest snapshot taken since `since`, the same rule as
 * `getAverageEngagementMetrics`, so the table and the averages beside it cover the same snapshots.
 *
 * Platforms report different counters, so callers render one section per platform rather than a
 * single mixed table — `limit` is per platform, not overall.
 */
export function getTopPostsByEngagement(since: number, limit = 10): TopPostRow[] {
  return raw
    .prepare(
      `WITH snapshots AS (${NEWEST_SNAPSHOTS}),
       latest AS (
         SELECT
           cp.id AS postId,
           ci.title AS title,
           pa.platform AS platform,
           cp.platform_url AS platformUrl,
           em.likes AS likes,
           em.comments AS comments,
           em.shares AS shares,
           em.retweets AS retweets,
           em.quotes AS quotes,
           em.impressions AS impressions,
           ${sumExpression(getEngagementMetrics)} AS engagement,
           ${sumExpression(getAnalyticsMetrics)} AS total
         FROM snapshots em
         JOIN content_posts cp ON cp.id = em.content_post_id
         JOIN content_items ci ON ci.id = cp.content_item_id
         LEFT JOIN platform_accounts pa ON pa.id = cp.platform_account_id
       ),
       ranked AS (
         SELECT
           latest.*,
           ROW_NUMBER() OVER (
             PARTITION BY platform ORDER BY engagement DESC, impressions DESC, postId ASC
           ) AS platformRank
         FROM latest
       )
       SELECT title, platform, platformUrl, likes, comments, shares, retweets, quotes,
              impressions, engagement, total
       FROM ranked
       WHERE platformRank <= ?
       ORDER BY platform IS NULL, platform ASC, platformRank ASC`
    )
    .all(since, limit) as TopPostRow[];
}

/** Content type distribution. */
export function getContentTypeDistribution(): { contentType: string; count: number }[] {
  return raw
    .prepare(
      `SELECT content_type AS contentType, COUNT(*) AS count
       FROM content_items
       GROUP BY content_type
       ORDER BY count DESC`
    )
    .all() as { contentType: string; count: number }[];
}

export type PlatformEngagementAverages = {
  /** Platform the snapshots belong to, or null when the account is unknown. */
  platform: string | null;
  /** Snapshots averaged: one per post, so this is the number of posts. */
  snapshots: number;
  /** When the newest of them was taken, in unix seconds. */
  lastSnapshotAt: number;
  avgLikes: number;
  avgComments: number;
  avgShares: number;
  avgRetweets: number;
  avgQuotes: number;
  avgImpressions: number;
};

/**
 * Average engagement per platform.
 *
 * Counts each post once, with its newest snapshot taken since `since`, however often it was synced.
 *
 * Averaging across platforms would mix counters that do not exist on every network (an all-zero
 * "Avg Retweets" for a Facebook-only account reads as a data bug), so the grouping is the point.
 */
export function getAverageEngagementMetrics(since: number): PlatformEngagementAverages[] {
  return raw
    .prepare(
      `WITH snapshots AS (${NEWEST_SNAPSHOTS})
       SELECT
         pa.platform AS platform,
         COUNT(*) AS snapshots,
         MAX(em.snapshot_at) AS lastSnapshotAt,
         COALESCE(AVG(em.likes), 0) AS avgLikes,
         COALESCE(AVG(em.comments), 0) AS avgComments,
         COALESCE(AVG(em.shares), 0) AS avgShares,
         COALESCE(AVG(em.retweets), 0) AS avgRetweets,
         COALESCE(AVG(em.quotes), 0) AS avgQuotes,
         COALESCE(AVG(em.impressions), 0) AS avgImpressions
       FROM snapshots em
       JOIN content_posts cp ON cp.id = em.content_post_id
       LEFT JOIN platform_accounts pa ON pa.id = cp.platform_account_id
       GROUP BY pa.platform
       ORDER BY platform IS NULL, platform ASC`
    )
    .all(since) as PlatformEngagementAverages[];
}

// ── Sync Health Queries ───────────────────────────

/** Platform health status combining accounts + sync cursors. */
export function getSyncHealthByPlatform(): {
  platform: string;
  status: string;
  lastSyncedAt: number | null;
  totalSynced: number;
  accountStatus: string;
}[] {
  return raw
    .prepare(
      `SELECT
         pa.platform,
         COALESCE(sc.sync_status, 'idle') AS status,
         pa.last_synced_at AS lastSyncedAt,
         COALESCE(SUM(sc.total_items_synced), 0) AS totalSynced,
         pa.status AS accountStatus
       FROM platform_accounts pa
       LEFT JOIN sync_cursors sc ON sc.platform_account_id = pa.id
       GROUP BY pa.id
       ORDER BY pa.platform ASC`
    )
    .all() as {
    platform: string;
    status: string;
    lastSyncedAt: number | null;
    totalSynced: number;
    accountStatus: string;
  }[];
}

/** Sync workflow activity over time. */
export function getSyncActivityOverTime(since: number): {
  date: string;
  count: number;
  successCount: number;
  failCount: number;
}[] {
  return raw
    .prepare(
      `SELECT
         date(COALESCE(completed_at, created_at), 'unixepoch') AS date,
         COUNT(*) AS count,
         SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS successCount,
         SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failCount
       FROM workflow_runs
       WHERE workflow_type = 'sync' AND created_at >= ?
       GROUP BY date
       ORDER BY date ASC`
    )
    .all(since) as {
    date: string;
    count: number;
    successCount: number;
    failCount: number;
  }[];
}

/** Recent sync errors. */
export function getRecentSyncErrors(limit = 10): {
  runId: string;
  errorItems: number;
  errors: string;
  completedAt: number | null;
}[] {
  return raw
    .prepare(
      `SELECT
         id AS runId,
         error_items AS errorItems,
         errors,
         completed_at AS completedAt
       FROM workflow_runs
       WHERE workflow_type = 'sync' AND status = 'failed'
       ORDER BY created_at DESC
       LIMIT ?`
    )
    .all(limit) as {
    runId: string;
    errorItems: number;
    errors: string;
    completedAt: number | null;
  }[];
}
