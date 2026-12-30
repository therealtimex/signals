import type { NewContact, NewContactIdentity, NewContentItem, NewContentPost } from "@/lib/db/types";
import type { ContactWriteExtras } from "@/lib/db/queries/contacts";
import { liftIdentityStatsFromPlatformData } from "@/lib/db/identity-stats";
import type { EngagementMetricsRecord } from "@/lib/db/simulation-scoring";
import type { XUser, XTweet } from "@/lib/platforms/x/client";

/** Split a display name into firstName/lastName. */
function splitName(name: string): { firstName: string; lastName: string } {
  const trimmed = name.trim();
  const idx = trimmed.indexOf(" ");
  if (idx === -1) return { firstName: trimmed, lastName: "" };
  return { firstName: trimmed.slice(0, idx), lastName: trimmed.slice(idx + 1) };
}

/** Extract a clean website URL from X user entities or raw URL field. */
function extractWebsite(xUser: XUser): string | null {
  // X often wraps URLs in t.co — the raw url field may contain the expanded version
  if (xUser.url) return xUser.url;
  return null;
}

/** Map an X user profile to Signals contact fields. */
export function mapXUserToContact(xUser: XUser): Omit<NewContact, "id"> & ContactWriteExtras {
  const { firstName, lastName } = splitName(xUser.name);

  return {
    name: xUser.name,
    firstName,
    lastName,
    bio: xUser.description || null,
    location: xUser.location || null,
    website: extractWebsite(xUser),
    photoUrl: xUser.profile_image_url?.replace("_normal", "_400x400") || null,
    platform: "x" as const,
    platformUserId: xUser.id,
    profileUrl: `https://x.com/${xUser.username}`,
    avatarUrl: xUser.profile_image_url || null,
  };
}

/** Map an X user profile to a contactIdentity row. */
export function mapXUserToIdentity(
  xUser: XUser,
  contactId: string
): Omit<NewContactIdentity, "id"> {
  const now = Math.floor(Date.now() / 1000);
  const platformData = JSON.stringify({
    followersCount: xUser.public_metrics?.followers_count ?? 0,
    followingCount: xUser.public_metrics?.following_count ?? 0,
    tweetCount: xUser.public_metrics?.tweet_count ?? 0,
    listedCount: xUser.public_metrics?.listed_count ?? 0,
    verified: xUser.verified ?? false,
    createdAt: xUser.created_at ?? null,
  });

  const lifted = liftIdentityStatsFromPlatformData(platformData, { statsUpdatedAt: now });

  return {
    contactId,
    platform: "x" as const,
    platformUserId: xUser.id,
    platformHandle: xUser.username,
    platformUrl: `https://x.com/${xUser.username}`,
    platformData,
    displayName: xUser.name,
    bio: xUser.description || null,
    avatarUrl: xUser.profile_image_url || null,
    location: xUser.location || null,
    websiteUrl: extractWebsite(xUser),
    isVerified: xUser.verified ?? false,
    followersCount: xUser.public_metrics?.followers_count ?? null,
    followingCount: xUser.public_metrics?.following_count ?? null,
    postsCount: xUser.public_metrics?.tweet_count ?? null,
    listedCount: xUser.public_metrics?.listed_count ?? null,
    platformCreatedAt: isoToUnix(xUser.created_at),
    statsUpdatedAt: now,
    ...lifted,
    isPrimary: 1,
    isActive: 1,
    lastSyncedAt: now,
  };
}

/** Fields to patch on an existing identity during sync (excludes immutable keys). */
export function xUserIdentitySyncPatch(
  xUser: XUser,
  contactId: string
): Partial<Omit<NewContactIdentity, "id" | "contactId" | "platform" | "platformUserId">> {
  const full = mapXUserToIdentity(xUser, contactId);
  const {
    contactId: _contactId,
    platform: _platform,
    platformUserId: _platformUserId,
    isPrimary: _isPrimary,
    isActive: _isActive,
    ...patch
  } = full;
  return patch;
}

/** Parse an ISO date string to unix epoch seconds. */
function isoToUnix(iso: string | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return isNaN(ms) ? null : Math.floor(ms / 1000);
}

/**
 * Where an item's platformData names the X user whose post it is. Connecting X as another user keeps
 * the account row, so the account doesn't say it.
 */
export const X_USER_KEY = "xUser";

/** Map an X tweet to a content_item row. `me` is the connected user: their own posts name them. */
export function mapXTweetToContentItem(
  tweet: XTweet,
  accountId: string,
  origin: "authored" | "received",
  me?: Pick<XUser, "id" | "username">
): Omit<NewContentItem, "id"> {
  const isReply = tweet.text.startsWith("@");
  return {
    body: tweet.text,
    contentType: isReply ? ("reply" as const) : ("post" as const),
    status: "imported" as const,
    origin,
    direction: origin === "authored" ? ("outbound" as const) : ("inbound" as const),
    platformAccountId: accountId,
    platformData: JSON.stringify({
      authorId: tweet.author_id,
      publicMetrics: tweet.public_metrics,
      // The text holds X's short links; this says where they go.
      urls: tweet.entities?.urls ?? undefined,
      [X_USER_KEY]: me && tweet.author_id === me.id ? me.username : undefined,
    }),
    createdAt: isoToUnix(tweet.created_at) ?? Math.floor(Date.now() / 1000),
    updatedAt: Math.floor(Date.now() / 1000),
  };
}

/** Map an X tweet to a content_post row (published platform instance). */
export function mapXTweetToContentPost(
  tweet: XTweet,
  accountId: string
): Omit<NewContentPost, "id" | "contentItemId"> {
  const metrics = extractTweetMetrics(tweet);
  return {
    platformAccountId: accountId,
    platformPostId: tweet.id,
    platformUrl: `https://x.com/i/status/${tweet.id}`,
    publishedAt: isoToUnix(tweet.created_at),
    status: "imported" as const,
    // JSON leaves out undefined: a counter X didn't send stays unknown.
    engagementSnapshot: metrics && JSON.stringify({
      likes: metrics.likes,
      retweets: metrics.retweets,
      replies: metrics.comments,
      quotes: metrics.quotes,
    }),
  };
}

// ── X data archive imports (no API access — see archive-import.ts) ──

/** Thin user reference from archive follower.js / following.js rows. */
export interface XArchiveUserRef {
  accountId: string;
  /** e.g. "https://twitter.com/intent/user?user_id=…" */
  userLink: string | null;
}

/** Parsed tweet row from archive tweets.js (subset we import). */
export interface XArchiveTweetRef {
  idStr: string;
  fullText: string;
  /** ISO 8601, converted from the archive's legacy date format. */
  createdAt: string | null;
  favoriteCount: number;
  retweetCount: number;
  isReply: boolean;
}

/** Canonical profile URL for an X account known only by numeric id. */
export function xArchiveProfileUrl(accountId: string): string {
  return `https://x.com/i/user/${accountId}`;
}

/**
 * Map a thin archive follower/following row to contact fields. Archive
 * snapshots carry only the account id and an intent link — no handle or
 * display name — so the contact is a placeholder until enrichment fills it.
 */
export function mapXArchiveUserToContact(
  user: XArchiveUserRef
): Omit<NewContact, "id"> & ContactWriteExtras {
  return {
    name: `X user ${user.accountId}`,
    platform: "x" as const,
    platformUserId: user.accountId,
    profileUrl: xArchiveProfileUrl(user.accountId),
  };
}

/** Map a thin archive follower/following row to a contactIdentity row. */
export function mapXArchiveUserToIdentity(
  user: XArchiveUserRef,
  contactId: string,
  relationship: { follower: boolean; following: boolean }
): Omit<NewContactIdentity, "id"> {
  const now = Math.floor(Date.now() / 1000);
  return {
    contactId,
    platform: "x" as const,
    platformUserId: user.accountId,
    platformUrl: xArchiveProfileUrl(user.accountId),
    platformData: JSON.stringify({
      source: "x_archive_import",
      userLink: user.userLink,
      archiveFollower: relationship.follower,
      archiveFollowing: relationship.following,
    }),
    isPrimary: 1,
    isActive: 1,
    lastSyncedAt: now,
  };
}

/**
 * Adapt an archive tweet row to the API XTweet shape so the content mappers
 * below can be reused. Reply/quote counts aren't in the archive export.
 */
export function archiveTweetToXTweet(
  row: XArchiveTweetRef,
  authorId: string | null
): XTweet {
  return {
    id: row.idStr,
    text: row.fullText,
    created_at: row.createdAt ?? undefined,
    author_id: authorId ?? undefined,
    // An archive has no replies and no quotes: they stay unknown.
    public_metrics: { like_count: row.favoriteCount, retweet_count: row.retweetCount },
  };
}

/**
 * The counters X sent with a tweet, or null when it sent none. A counter that X left out is
 * undefined: unknown, not zero.
 */
export function extractTweetMetrics(tweet: XTweet): Partial<EngagementMetricsRecord> | null {
  const sent = (key: keyof NonNullable<XTweet["public_metrics"]>) => {
    const value = tweet.public_metrics?.[key];
    return typeof value === "number" ? value : undefined;
  };
  const metrics = {
    likes: sent("like_count"),
    comments: sent("reply_count"),
    shares: sent("retweet_count"),
    retweets: sent("retweet_count"),
    quotes: sent("quote_count"),
    bookmarks: sent("bookmark_count"),
    impressions: sent("impression_count"),
  };
  return Object.values(metrics).some((value) => value !== undefined) ? metrics : null;
}
