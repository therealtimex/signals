import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import { contactIdentities, contacts, contentItems, contentPosts } from "@/lib/db/schema";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { getContentPostByPlatformId, upsertEngagementMetrics } from "@/lib/db/queries/content";
import { getSyncCursor, updateSyncCursor } from "@/lib/db/queries/sync";
import { updatePlatformAccount } from "@/lib/db/queries/platform-accounts";
import { getAuthenticatedUser, getUserTweets, getUserMentions } from "@/lib/platforms/x/client";
import { mapXTweetToContentItem, mapXTweetToContentPost, extractTweetMetrics } from "@/lib/platforms/x/mappers";
import type { XApiResponse, XTweet, XUser } from "@/lib/platforms/x/client";
import type { SyncResult } from "@/lib/platforms/adapter";

interface ContentSyncResult extends SyncResult {
  /** Total items processed (including skipped). */
  total: number;
}

interface XPostFeed {
  dataType: "tweets" | "mentions";
  /** One post of this feed, as messages name it. */
  noun: "tweet" | "mention";
  origin: "authored" | "received";
  fetchPage: (userId: string, paginationToken?: string) => Promise<XApiResponse<XTweet[]>>;
  /** X IDs of the people a post of this page can be linked to. */
  contactIds: (tweet: XTweet, page: XApiResponse<XTweet[]>) => (string | undefined)[];
}

/**
 * Sync one feed of X posts. New posts are added; a known post gets a new metrics snapshot.
 *
 * Each sync reads the newest page first, so recent numbers stay current, and spends its other pages
 * on continuing from the page stored in sync_cursors. At the end of the list the stored page is
 * cleared, and the next sync goes through the list again.
 */
async function syncXPosts(
  accountId: string,
  feed: XPostFeed,
  maxPages: number
): Promise<ContentSyncResult> {
  const result: ContentSyncResult = { added: 0, updated: 0, skipped: 0, errors: [], total: 0 };

  const cursor = getSyncCursor(accountId, feed.dataType);
  updateSyncCursor(cursor.id, {
    syncStatus: "syncing",
    lastSyncStartedAt: Math.floor(Date.now() / 1000),
  });

  try {
    const me = await getAuthenticatedUser(accountId);
    const stored = cursor.cursor || undefined;
    // A sync of a single page has none left to continue with: it must take the stored page itself,
    // or the older posts would never arrive.
    const newestFirst = maxPages > 1;
    let paginationToken = newestFirst ? undefined : stored;
    // The stored page can overlap the newest one after posts were deleted.
    const seen = new Set<string>();

    for (let page = 0; page < maxPages; page++) {
      const res = await feed.fetchPage(me.id, paginationToken);

      for (const tweet of Array.isArray(res.data) ? res.data : []) {
        if (seen.has(tweet.id)) continue;
        seen.add(tweet.id);
        try {
          const contactId = matchXContact(feed.contactIds(tweet, res), me.id);
          result[processTweet(tweet, accountId, feed.origin, contactId, me)]++;
          result.total++;
        } catch (err) {
          result.errors.push(
            `Failed to process ${feed.noun} ${tweet.id}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }

      // Reading the newest page doesn't move the stored page.
      const resume = newestFirst && page === 0 ? stored : undefined;
      paginationToken = resume ?? res.meta?.next_token;
      updateSyncCursor(cursor.id, {
        cursor: paginationToken ?? null,
        totalItemsSynced: cursor.totalItemsSynced + result.added,
        syncProgress: JSON.stringify({
          current: result.total,
          message: `Imported ${result.added} ${feed.noun}s`,
        }),
      });

      if (!paginationToken) break;
    }

    updateSyncCursor(cursor.id, {
      syncStatus: "completed",
      lastSyncCompletedAt: Math.floor(Date.now() / 1000),
      totalItemsSynced: cursor.totalItemsSynced + result.added,
    });
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    result.errors.push(`${feed.noun === "tweet" ? "Tweet" : "Mention"} sync failed: ${errorMessage}`);
    updateSyncCursor(cursor.id, {
      syncStatus: result.added > 0 || result.updated > 0 ? "completed" : "failed",
      lastSyncCompletedAt: Math.floor(Date.now() / 1000),
      totalItemsSynced: cursor.totalItemsSynced + result.added,
      lastError: errorMessage,
    });
  }

  // Update account last synced time
  updatePlatformAccount(accountId, {
    lastSyncedAt: Math.floor(Date.now() / 1000),
  });

  return result;
}

/** Sync tweets from the authenticated user's timeline. */
export async function syncTweetsFromX(
  accountId: string,
  opts?: { maxPages?: number }
): Promise<ContentSyncResult> {
  return syncXPosts(accountId, {
    dataType: "tweets",
    noun: "tweet",
    origin: "authored",
    fetchPage: (userId, paginationToken) =>
      getUserTweets(accountId, userId, { maxResults: 10, paginationToken }),
    contactIds: (tweet, page) => {
      const expanded = new Map(page.includes?.users?.map(user => [user.username.toLowerCase(), user.id]));
      return tweet.entities?.mentions?.map(mention =>
        mention.id ?? expanded.get(mention.username?.toLowerCase() ?? "")
      ) ?? [];
    },
  }, opts?.maxPages ?? 5);
}

/** Sync mentions of the authenticated user. Mentions are treated as "received" content. */
export async function syncMentionsFromX(
  accountId: string,
  opts?: { maxPages?: number }
): Promise<ContentSyncResult> {
  return syncXPosts(accountId, {
    dataType: "mentions",
    noun: "mention",
    origin: "received",
    fetchPage: (userId, paginationToken) =>
      getUserMentions(accountId, userId, { maxResults: 10, paginationToken }),
    contactIds: (mention) => [mention.author_id],
  }, opts?.maxPages ?? 5);
}

// A content item has one contact slot. Match stable X IDs only and never pick
// an arbitrary contact when a post mentions several known people.
function matchXContact(ids: (string | undefined)[], ownerId: string): string | null {
  const candidates = ids.filter((id): id is string => !!id && id !== ownerId);
  if (!candidates.length) return null;
  const matches = db.selectDistinct({ id: contacts.id })
    .from(contactIdentities)
    .innerJoin(contacts, eq(contacts.id, contactIdentities.contactId))
    .where(and(
      eq(contactIdentities.platform, "x"),
      eq(contactIdentities.isActive, 1),
      eq(contacts.isSelf, false),
      inArray(contactIdentities.platformUserId, candidates),
    ))
    .limit(2).all();
  return matches.length === 1 ? matches[0].id : null;
}

/** Take a snapshot of the numbers X sent with a post. Without any, they are unknown: no snapshot. */
function recordTweetMetrics(contentPostId: string, tweet: XTweet): boolean {
  const metrics = extractTweetMetrics(tweet);
  if (!metrics) return false;
  upsertEngagementMetrics(contentPostId, metrics, { readNow: true });
  return true;
}

/**
 * "added": a new post. "updated": a known post that got a metrics snapshot or a contact link.
 * "skipped": a known post that got neither.
 */
function processTweet(
  tweet: XTweet,
  accountId: string,
  origin: "authored" | "received",
  contactId: string | null,
  me: XUser,
): "added" | "updated" | "skipped" {
  const existingPost = getContentPostByPlatformId(tweet.id, accountId);
  if (existingPost) {
    // Older imports and posts synced before the contact existed can gain a link.
    const linked = contactId !== null && db.update(contentItems)
      .set({ contactId, updatedAt: Math.floor(Date.now() / 1000) })
      .where(and(
        eq(contentItems.id, existingPost.contentItemId),
        eq(contentItems.platformAccountId, accountId),
        eq(contentItems.status, "imported"),
        eq(contentItems.origin, origin),
        isNull(contentItems.contactId),
      )).run().changes > 0;
    const recorded = recordTweetMetrics(existingPost.id, tweet);
    return linked || recorded ? "updated" : "skipped";
  }

  // Create content item
  const itemData = mapXTweetToContentItem(tweet, accountId, origin, me);
  const itemId = nanoid();
  db.insert(contentItems).values({ ...itemData, id: itemId, contactId }).run();

  // Create content post (published instance)
  const postData = mapXTweetToContentPost(tweet, accountId);
  const postId = nanoid();
  db.insert(contentPosts)
    .values({ ...postData, id: postId, contentItemId: itemId })
    .run();

  recordTweetMetrics(postId, tweet);

  return "added";
}
