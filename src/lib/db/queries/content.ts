import { eq, ne, and, or, desc, count, SQL, like, sql, isNull } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import {
  contentItems,
  contentPosts,
  engagementMetrics,
  mediaAssets,
  mediaAttachments,
  platformAccounts,
  contentActivities,
  interactions,
  publishJobs,
  simulationCalibrations,
} from "@/lib/db/schema";
import type { ContentItem, NewContentItem, ContentPost, NewContentPost, ContentItemWithPost, EngagementMetricWithTimes, PaginatedResult } from "@/lib/db/types";
import { launches, variants, graphEdges } from "@/lib/db/schema";
import { POST_CHECK_ACTIVITY } from "@/lib/db/queries/content-activities";
import { ENGAGEMENT_METRIC_KEYS } from "@/lib/db/simulation-validation";
import type { EngagementMetricsRecord } from "@/lib/db/simulation-scoring";
import {
  parseEngagementSnapshot,
  readNumbersOfPost,
  resolveContentPlatform,
  type CounterTimes,
} from "@/lib/platforms/content-platform";
import { readVariantWritingProjection } from "@/lib/writing/variant-writing-projection";
import { pageOffset } from "@/lib/pagination";

export class ContentItemLinkedError extends Error {
  readonly code = "content_item_linked";
}

/** A reported post that can't be recorded for its content item. The message says why. */
export class PublishedPostRefusedError extends Error {}

export type ContentItemMediaDetail = {
  id: string;
  mediaAssetId: string;
  role: string;
  sortOrder: number;
  caption: string | null;
  mimeType: string;
  filename: string;
};

export type PostWithNumbers = {
  post: ContentPost;
  platform: string | null;
  metrics: EngagementMetricWithTimes | null;
};

export type ContentItemDetail = {
  item: ContentItem;
  post: ContentPost | null;
  latestMetrics: EngagementMetricWithTimes | null;
  posts: PostWithNumbers[];
  media: ContentItemMediaDetail[];
};

/** Attach post and latest metrics to content items (batch). */
function attachPostsAndMetrics(items: ContentItem[]): ContentItemWithPost[] {
  if (items.length === 0) return [];

  // Of several posts of an item, the last one published counts.
  const allPosts = db
    .select()
    .from(contentPosts)
    .orderBy(contentPosts.publishedAt, contentPosts.id)
    .all();

  const postMap = new Map<string, ContentPost>();
  const withSeveral = new Set<string>();
  for (const post of allPosts) {
    if (postMap.has(post.contentItemId)) withSeveral.add(post.contentItemId);
    postMap.set(post.contentItemId, post);
  }

  const metricsMap = latestEngagementMetricsByPost(
    items.flatMap((item) => postMap.get(item.id) ?? [])
  );

  return items.map((item) => {
    const post = postMap.get(item.id) ?? null;
    const metrics = post ? (metricsMap.get(post.id) ?? null) : null;
    if (!post || !withSeveral.has(item.id)) return { ...item, post, metrics };
    return { ...item, post, metrics, postPlatform: platformOfPost(post) };
  });
}

function platformOfPost(post: ContentPost): string | null {
  const account = db
    .select({ platform: platformAccounts.platform })
    .from(platformAccounts)
    .where(eq(platformAccounts.id, post.platformAccountId))
    .get();
  return resolveContentPlatform({ post }, account?.platform);
}

/** All posts of a content item with their newest numbers, the latest post first. */
export function listPostsWithNumbers(contentItemId: string): PostWithNumbers[] {
  const posts = db
    .select()
    .from(contentPosts)
    .where(eq(contentPosts.contentItemId, contentItemId))
    .orderBy(desc(contentPosts.publishedAt), desc(contentPosts.id))
    .all();
  const metrics = latestEngagementMetricsByPost(posts);
  return posts.map((post) => ({ post, platform: platformOfPost(post), metrics: metrics.get(post.id) ?? null }));
}

export function listContentItems(opts?: {
  contactId?: string;
  contentType?: string;
  origin?: string;
  platform?: string;
  status?: string;
  excludeStatus?: string;
  platformAccountId?: string;
  threadId?: string;
  page?: number;
  pageSize?: number;
}): PaginatedResult<ContentItemWithPost> {
  const conditions: SQL[] = [];

  if (opts?.contactId) {
    conditions.push(eq(contentItems.contactId, opts.contactId));
  }
  if (opts?.contentType) {
    conditions.push(
      eq(contentItems.contentType, opts.contentType as ContentItem["contentType"])
    );
  }
  if (opts?.origin) {
    conditions.push(
      eq(contentItems.origin, opts.origin as "authored" | "received" | "imported")
    );
  }
  if (opts?.status) {
    conditions.push(
      eq(contentItems.status, opts.status as ContentItem["status"])
    );
  }
  if (opts?.excludeStatus) {
    conditions.push(
      ne(contentItems.status, opts.excludeStatus as ContentItem["status"])
    );
  }
  if (opts?.platform) {
    // Filter by platform: match via platformAccountId join OR platformTarget for drafts
    const accountIds = db
      .select({ id: platformAccounts.id })
      .from(platformAccounts)
      .where(eq(platformAccounts.platform, opts.platform as "x" | "linkedin" | "gmail" | "substack"))
      .all()
      .map((r) => r.id);

    if (accountIds.length > 0) {
      const accountConditions = accountIds.map((aid) =>
        eq(contentItems.platformAccountId, aid)
      );
      conditions.push(
        or(
          ...accountConditions,
          eq(contentItems.platformTarget, opts.platform)
        )!
      );
    } else {
      // No accounts for this platform — only match by platformTarget
      conditions.push(eq(contentItems.platformTarget, opts.platform));
    }
  }
  if (opts?.platformAccountId) {
    conditions.push(eq(contentItems.platformAccountId, opts.platformAccountId));
  }
  if (opts?.threadId) {
    conditions.push(eq(contentItems.threadId, opts.threadId));
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  // Skip pagination for thread lookups (ComposeDialog expects all thread items)
  if (opts?.threadId) {
    const rows = db
      .select()
      .from(contentItems)
      .where(whereClause)
      .orderBy(desc(contentItems.createdAt))
      .all();
    return { data: attachPostsAndMetrics(rows), total: rows.length };
  }

  const total = db
    .select({ value: count() })
    .from(contentItems)
    .where(whereClause)
    .get()?.value ?? 0;

  const page = opts?.page ?? 1;
  const pageSize = opts?.pageSize ?? 25;

  const rows = db
    .select()
    .from(contentItems)
    .where(whereClause)
    .orderBy(desc(contentItems.createdAt))
    .limit(pageSize)
    .offset(pageOffset(page, pageSize))
    .all();

  return { data: attachPostsAndMetrics(rows), total };
}

export function getContentItem(id: string): ContentItemWithPost | undefined {
  const row = db.select().from(contentItems).where(eq(contentItems.id, id)).get();
  if (!row) return undefined;
  return attachPostsAndMetrics([row])[0];
}

export function getContentItemDetail(id: string): ContentItemDetail | undefined {
  const item = db.select().from(contentItems).where(eq(contentItems.id, id)).get();
  if (!item) return undefined;

  const posts = listPostsWithNumbers(id);
  const { post = null, metrics: latestMetrics = null } = posts[0] ?? {};
  const media = db
    .select({
      id: mediaAttachments.id,
      mediaAssetId: mediaAttachments.mediaAssetId,
      role: mediaAttachments.role,
      sortOrder: mediaAttachments.sortOrder,
      caption: mediaAttachments.caption,
      mimeType: mediaAssets.mimeType,
      filename: mediaAssets.filename,
    })
    .from(mediaAttachments)
    .innerJoin(mediaAssets, eq(mediaAssets.id, mediaAttachments.mediaAssetId))
    .where(
      and(
        eq(mediaAttachments.parentType, "content_item"),
        eq(mediaAttachments.parentId, id),
      ),
    )
    .orderBy(mediaAttachments.sortOrder, mediaAttachments.createdAt)
    .all();

  return { item, post, latestMetrics, posts, media };
}

export function findContentItemByWritingIdempotencyKey(
  idempotencyKey: string,
): ContentItem | undefined {
  return db
    .select()
    .from(contentItems)
    .where(
      and(
        sql`json_valid(${contentItems.platformData})`,
        sql`json_extract(${contentItems.platformData}, '$.writing.idempotencyKey') = ${idempotencyKey}`,
      ),
    )
    .get();
}

export function createContentItem(
  data: Omit<NewContentItem, "id">,
  postData?: Omit<NewContentPost, "id" | "contentItemId">
): ContentItemWithPost {
  const id = nanoid();
  db.insert(contentItems).values({ ...data, id }).run();

  if (postData) {
    const postId = nanoid();
    db.insert(contentPosts).values({ ...postData, id: postId, contentItemId: id }).run();
  }

  return getContentItem(id)!;
}

export function updateContentItem(
  id: string,
  data: Partial<NewContentItem>
): ContentItemWithPost | undefined {
  const existing = db.select().from(contentItems).where(eq(contentItems.id, id)).get();
  if (!existing) return undefined;

  db.update(contentItems)
    .set({ ...data, updatedAt: Math.floor(Date.now() / 1000) })
    .where(eq(contentItems.id, id))
    .run();

  return getContentItem(id);
}

export function deleteContentItem(id: string): boolean {
  const existing = db.select().from(contentItems).where(eq(contentItems.id, id)).get();
  if (!existing) return false;

  const linked = db.select().from(variants).where(eq(variants.contentItemId, id)).get();
  if (linked) {
    if (["queued", "publishing", "published", "scheduled"].includes(existing.status)) {
      throw new ContentItemLinkedError("Cannot delete content linked to a variant in the publish lane");
    }
    db.transaction(() => {
      const now = Math.floor(Date.now() / 1000);
      const projection = readVariantWritingProjection(linked);
      const root = (() => { try { return JSON.parse(linked.metadata ?? "{}"); } catch { return {}; } })();
      const writing = projection
        ? { ...root.writing, approval: { ...root.writing.approval, state: "revoked", by: "user", at: now, revokedReason: "user" }, materializedContentItemId: undefined }
        : undefined;
      db.update(variants).set({ contentItemId: null, ...(linked.status === "selected" ? { status: "draft" as const } : {}), ...(writing ? { metadata: JSON.stringify({ ...root, writing }) } : {}), updatedAt: now }).where(eq(variants.id, linked.id)).run();
      db.delete(graphEdges).where(and(eq(graphEdges.srcType, "variant"), eq(graphEdges.srcId, linked.id), eq(graphEdges.dstType, "content"), eq(graphEdges.dstId, id), eq(graphEdges.edgeType, "materialized_as"))).run();
      deleteItemWithChecks(id);
    });
    return true;
  }
  db.transaction(() => deleteItemWithChecks(id));
  return true;
}

/** The checks of a post quote its text, so they go with it. */
function deleteItemWithChecks(id: string): void {
  db.delete(contentActivities)
    .where(
      and(eq(contentActivities.contentItemId, id), eq(contentActivities.activityType, POST_CHECK_ACTIVITY))
    )
    .run();
  db.delete(contentItems).where(eq(contentItems.id, id)).run();
}

/** Check if a content post already exists by platformPostId + platformAccountId. */
export function getContentPostByPlatformId(
  platformPostId: string,
  platformAccountId: string
): ContentPost | undefined {
  return db
    .select()
    .from(contentPosts)
    .where(
      and(
        eq(contentPosts.platformPostId, platformPostId),
        eq(contentPosts.platformAccountId, platformAccountId)
      )
    )
    .get();
}

/** Get all content items in a thread, ordered by creation time. */
export function getThreadItems(threadId: string): ContentItemWithPost[] {
  const rows = db
    .select()
    .from(contentItems)
    .where(eq(contentItems.threadId, threadId))
    .orderBy(contentItems.createdAt)
    .all();

  return attachPostsAndMetrics(rows);
}

/** Create a standalone content post record (when the content item already exists). */
export function createContentPost(
  data: Omit<NewContentPost, "id">
): ContentPost {
  const id = nanoid();
  db.insert(contentPosts).values({ ...data, id }).run();
  return db.select().from(contentPosts).where(eq(contentPosts.id, id)).get()!;
}

/**
 * Record that a content item is live as this post. A sync can import the post before the publisher
 * reports it: that post, with its numbers, then moves to the item, and the imported copy goes away.
 * That can't be undone, so `whyNotCopy` has to find no reason against it. `whyNotNew` says why a
 * post the item already has can't be the one reported now. Throws PublishedPostRefusedError, and
 * changes nothing, when the post can't be the item's.
 */
export function recordPublishedPost(
  data: Omit<NewContentPost, "id" | "platformPostId"> & { platformPostId: string },
  whyNotCopy: (post: ContentPost, item: ContentItem) => string | null,
  whyNotNew: (post: ContentPost) => string | null
): ContentPost {
  return db.transaction(() => {
    const known = getContentPostByPlatformId(data.platformPostId, data.platformAccountId);
    if (!known) return createContentPost(data);
    if (known.contentItemId !== data.contentItemId) {
      const copy = importedItemOf(known);
      const reason = copy
        ? whyNotCopy(known, copy)
        : "It already belongs to another content item that was drafted or published in Signals.";
      if (reason) throw new PublishedPostRefusedError(reason);
      absorbImportedItem(known.contentItemId, data.contentItemId);
    } else if (known.targetId && known.targetId !== data.targetId) {
      throw new PublishedPostRefusedError("It was already reported for another profile this content went to.");
    } else {
      const reason = whyNotNew(known);
      if (reason) throw new PublishedPostRefusedError(reason);
    }
    return db
      .update(contentPosts)
      .set({ ...data, publishedAt: known.publishedAt ?? data.publishedAt })
      .where(eq(contentPosts.id, known.id))
      .returning()
      .get();
  });
}

/** The post's item, if it exists only because an import read it: nobody drafted or published it here. */
function importedItemOf(post: ContentPost): ContentItem | undefined {
  const itemId = post.contentItemId;
  const item = db.select().from(contentItems).where(eq(contentItems.id, itemId)).get();
  const isCopy =
    post.status === "imported" &&
    item?.status === "imported" &&
    !db.select().from(publishJobs).where(eq(publishJobs.contentItemId, itemId)).get() &&
    !db.select().from(variants).where(eq(variants.contentItemId, itemId)).get();
  return isCopy ? item : undefined;
}

/** Move everything linked to an imported item to the item it is a copy of, then delete the copy. */
function absorbImportedItem(importedId: string, itemId: string): void {
  const imported = db.select().from(contentItems).where(eq(contentItems.id, importedId)).get()!;
  const moved = { contentItemId: itemId };
  for (const table of [contentPosts, contentActivities, interactions, simulationCalibrations]) {
    db.update(table).set(moved).where(eq(table.contentItemId, importedId)).run();
  }
  db.update(contentItems)
    .set({ parentItemId: itemId })
    .where(eq(contentItems.parentItemId, importedId))
    .run();
  if (imported.contactId) {
    db.update(contentItems)
      .set({ contactId: imported.contactId })
      .where(and(eq(contentItems.id, itemId), isNull(contentItems.contactId)))
      .run();
  }
  // Writing keeps the items it draws on inside JSON. A launch can't be saved while one is missing.
  // The stored hashes stay: approvals are bound to them, and they are renewed with the next save.
  for (const [table, key] of [[launches, "contentItemId"], [variants, "adaptedFromContentItemId"]] as const) {
    const reference = (id: string) => `${JSON.stringify(key)}:${JSON.stringify(id)}`;
    db.update(table)
      .set({ metadata: sql`replace(${table.metadata}, ${reference(importedId)}, ${reference(itemId)})` })
      .where(sql`instr(${table.metadata}, ${reference(importedId)}) > 0`)
      .run();
  }
  // Both items can hold the same file or edge: the item's own stays, the copy's goes.
  db.run(sql`UPDATE OR IGNORE media_attachments SET parent_id = ${itemId}
    WHERE parent_type = 'content_item' AND parent_id = ${importedId}`);
  db.run(sql`DELETE FROM media_attachments WHERE parent_type = 'content_item' AND parent_id = ${importedId}`);
  db.run(sql`UPDATE OR IGNORE graph_edges SET dst_id = ${itemId}
    WHERE dst_type = 'content' AND dst_id = ${importedId}`);
  db.run(sql`UPDATE OR IGNORE graph_edges SET src_id = ${itemId}
    WHERE src_type = 'content' AND src_id = ${importedId}`);
  db.run(sql`DELETE FROM graph_edges WHERE (dst_type = 'content' AND dst_id = ${importedId})
    OR (src_type = 'content' AND src_id = ${importedId})`);
  db.run(sql`DELETE FROM embeddings WHERE node_type = 'content' AND node_id = ${importedId}`);
  db.delete(contentItems).where(eq(contentItems.id, importedId)).run();
}

/**
 * Newest engagement snapshot first. Ids are random, so snapshots taken in the same second are told
 * apart by the order they were written in.
 */
export const newestSnapshotFirst = [
  desc(engagementMetrics.snapshotAt),
  sql`${engagementMetrics}.rowid DESC`,
];

/** The newest engagement snapshot of a content post. */
export function getLatestEngagementMetrics(contentPostId: string): EngagementMetricWithTimes | null {
  const row = db
    .select()
    .from(engagementMetrics)
    .where(eq(engagementMetrics.contentPostId, contentPostId))
    .orderBy(...newestSnapshotFirst)
    .get();
  if (!row) return null;
  const post = db
    .select({ engagementSnapshot: contentPosts.engagementSnapshot })
    .from(contentPosts)
    .where(eq(contentPosts.id, contentPostId))
    .get();
  return { ...row, readAt: readTimesOf(row.id, post?.engagementSnapshot) };
}

/**
 * When the counters of this row were read, as kept in the JSON of its post under `readAt`. That names
 * the row it is about. An earlier version of Signals adds rows without it, and then it is about an
 * older row and says nothing of this one.
 */
function readTimesOf(rowId: string, engagementSnapshot: string | null | undefined): CounterTimes | null {
  const kept = parseEngagementSnapshot(engagementSnapshot)?.readAt as Record<string, unknown> | null | undefined;
  if (!kept || typeof kept !== "object" || kept.row !== rowId) return null;
  const times: CounterTimes = {};
  for (const key of ENGAGEMENT_METRIC_KEYS) {
    const at = kept[key];
    if (at === null || typeof at === "number") times[key] = at;
  }
  return times;
}

/** The newest engagement snapshot of each of these content posts, read with one query. */
function latestEngagementMetricsByPost(posts: ContentPost[]): Map<string, EngagementMetricWithTimes> {
  const newest = db
    .select({ rowid: sql`${engagementMetrics}.rowid` })
    .from(engagementMetrics)
    .where(sql`${engagementMetrics.contentPostId} = posts.value`)
    .orderBy(...newestSnapshotFirst)
    .limit(1);
  const rows = db
    .select()
    .from(engagementMetrics)
    .where(
      sql`${engagementMetrics}.rowid IN (SELECT ${newest} FROM json_each(${JSON.stringify(posts.map((post) => post.id))}) AS posts)`
    )
    .all();
  const kept = new Map(posts.map((post) => [post.id, post.engagementSnapshot]));
  return new Map(
    rows.map((row) => [row.contentPostId, { ...row, readAt: readTimesOf(row.id, kept.get(row.contentPostId)) }])
  );
}

/**
 * The numbers stored with a content post itself, from before it had a snapshot. For X they hold
 * replies, which snapshots keep in `comments`, and retweets, which X snapshots also keep in `shares`.
 */
function countersStoredWithPost(contentPostId: string): Partial<EngagementMetricsRecord> {
  const post = db
    .select({ engagementSnapshot: contentPosts.engagementSnapshot, status: contentPosts.status })
    .from(contentPosts)
    .where(eq(contentPosts.id, contentPostId))
    .get();
  const stored = post ? readNumbersOfPost(post) : {};
  const counter = (...names: string[]) =>
    names.map((name) => stored[name]).find((value): value is number => typeof value === "number");
  return {
    likes: counter("likes"),
    comments: counter("comments", "replies"),
    shares: counter("shares", "retweets"),
    impressions: counter("impressions"),
    clicks: counter("clicks"),
    bookmarks: counter("bookmarks"),
    quotes: counter("quotes"),
    retweets: counter("retweets"),
  };
}

/**
 * Add an engagement snapshot to a content post. A counter that wasn't reported is unknown, not
 * zero: it keeps the value of the post's last snapshot or, for its first one, the value stored with
 * the post, and with the value the time it was read.
 *
 * `readNow` says that the reported numbers were read from the platform just now. Without it they are
 * stored without a time of reading. If the post's JSON can't be read or has no keys, it stays as it is: the snapshot
 * is stored all the same, and nothing is known about its times.
 */
export function upsertEngagementMetrics(
  contentPostId: string,
  reported: Partial<EngagementMetricsRecord>,
  { readNow = false } = {}
): void {
  db.transaction(() => {
    const lastRow = getLatestEngagementMetrics(contentPostId);
    const last: Partial<EngagementMetricsRecord> = lastRow ?? countersStoredWithPost(contentPostId);
    const counters: Partial<EngagementMetricsRecord> = {};
    for (const key of ENGAGEMENT_METRIC_KEYS) counters[key] = reported[key] ?? last[key];
    const now = Math.floor(Date.now() / 1000);
    // The new row is the newest one, also when the computer's clock was set back.
    const row = { id: nanoid(), snapshotAt: Math.max(now, lastRow?.snapshotAt ?? 0) };
    db.insert(engagementMetrics).values({ ...row, contentPostId, ...counters }).run();

    const times: CounterTimes = {};
    for (const key of ENGAGEMENT_METRIC_KEYS) {
      const isReported = typeof reported[key] === "number";
      if (isReported) times[key] = readNow ? now : null;
      else if (lastRow?.readAt) times[key] = lastRow.readAt[key];
      else if (last[key] !== undefined) times[key] = null;
    }
    // SQLite changes this one key and leaves the text of all others as it is, and JSON that has no keys.
    const json = sql`coalesce(nullif(${contentPosts.engagementSnapshot}, ''), '{}')`;
    db.update(contentPosts)
      .set({ engagementSnapshot: sql`json_set(${json}, '$.readAt', json(${JSON.stringify({ row: row.id, ...times })}))` })
      .where(and(eq(contentPosts.id, contentPostId), sql`json_valid(${json})`))
      .run();
  }, { behavior: "immediate" });
}
