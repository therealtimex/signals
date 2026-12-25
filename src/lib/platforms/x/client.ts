import { decrypt } from "@/lib/auth/crypto";
import { getPlatformAccountById, updatePlatformAccount } from "@/lib/db/queries/platform-accounts";
import { refreshXTokenAsync } from "@/lib/platforms/x/auth";
import { checkRateLimit, updateRateLimitFromHeaders, RateLimitError } from "@/lib/platforms/rate-limiter";
import type { PlatformCredentials } from "@/lib/platforms/adapter";
import { assertExternalEffectAllowed } from "@/lib/instance/guard";

// Re-export RateLimitError for backward compatibility
export { RateLimitError } from "@/lib/platforms/rate-limiter";

// --- X API Types ---

export interface XUser {
  id: string;
  name: string;
  username: string;
  description?: string;
  location?: string;
  url?: string;
  profile_image_url?: string;
  public_metrics?: {
    followers_count: number;
    following_count: number;
    tweet_count: number;
    listed_count: number;
  };
  verified?: boolean;
  created_at?: string;
}

export interface XTweet {
  id: string;
  text: string;
  created_at?: string;
  /** X leaves out counters it doesn't report for a post. */
  public_metrics?: {
    retweet_count?: number;
    reply_count?: number;
    like_count?: number;
    quote_count?: number;
    bookmark_count?: number;
    impression_count?: number;
  };
  author_id?: string;
  entities?: {
    mentions?: { id?: string | null; username?: string | null }[] | null;
    urls?: XLinkEntity[] | null;
  };
  attachments?: { media_keys?: string[] | null } | null;
  /** The full text of a post that is too long for `text`. */
  note_tweet?: { text?: string; entities?: { urls?: XLinkEntity[] | null } | null } | null;
}

/** A link X shortened in a post's text. */
export interface XLinkEntity {
  /** The t.co address in the text. */
  url: string;
  expanded_url?: string;
  /** Where the link ends after redirects, when X followed it. */
  unwound_url?: string;
  /** Set for the link X adds for an attached picture or video. */
  media_key?: string;
}

export interface XMedia {
  media_key: string;
  type?: string;
}

export interface XApiResponse<T> {
  data: T;
  includes?: { users?: Pick<XUser, "id" | "username">[]; media?: XMedia[] };
  errors?: XLookupError[];
  meta?: {
    result_count: number;
    next_token?: string;
    previous_token?: string;
  };
}

export interface XLookupError {
  value?: string;
  resource_id?: string;
  title?: string;
  detail?: string;
  type?: string;
}

export interface XApiError {
  title: string;
  detail: string;
  type: string;
  status: number;
}

// --- Constants ---

const X_API_BASE = "https://api.x.com/2";

/** How long a read of one post waits for X at most. */
export const X_POST_READ_TIMEOUT_MS = 30_000;
export const X_USER_LOOKUP_MAX_IDS = 100;
export const X_USER_LOOKUP_MAX_USERNAMES = 100;

const DEFAULT_USER_FIELDS = [
  "name",
  "username",
  "description",
  "location",
  "url",
  "profile_image_url",
  "public_metrics",
  "verified",
  "created_at",
].join(",");

// --- Core Fetch ---

/** Get decrypted credentials for an account. */
function getCredentials(accountId: string): PlatformCredentials {
  const account = getPlatformAccountById(accountId);
  if (!account?.credentialsEncrypted) {
    throw new Error("No credentials found for account");
  }
  return JSON.parse(decrypt(account.credentialsEncrypted));
}

/**
 * Authenticated fetch for X API v2 endpoints.
 * Handles token refresh, rate limit tracking, and error standardization.
 */
export async function xApiFetch<T>(
  accountId: string,
  endpoint: string,
  options: RequestInit = {},
  /** `retryUnauthorized: false` sends one request only, also when X refuses the sign-in. */
  { retryUnauthorized = true }: { retryUnauthorized?: boolean } = {}
): Promise<XApiResponse<T>> {
  // Derive endpoint pattern for rate limiting (e.g., "/2/users/:id/following")
  const endpointPath = endpoint.startsWith("http")
    ? new URL(endpoint).pathname
    : endpoint.split("?")[0];
  const endpointPattern = endpointPath.replace(/\/\d+/g, "/:id");

  // Check rate limit before making the request
  const rateCheck = checkRateLimit(accountId, endpointPattern);
  if (!rateCheck.allowed) {
    throw new RateLimitError(endpointPattern, rateCheck.retryAfter!);
  }

  let creds = getCredentials(accountId);
  const now = Math.floor(Date.now() / 1000);

  // Auto-refresh if within 5 minutes of expiry
  if (creds.expiresAt - now < 300) {
    creds = await refreshXTokenAsync(accountId);
  }

  const url = endpoint.startsWith("http") ? endpoint : `${X_API_BASE}${endpoint}`;
  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${creds.accessToken}`,
      ...options.headers,
    },
  });

  // Update rate limit state from response headers
  updateRateLimitFromHeaders(accountId, endpointPattern, res.headers);

  if (res.status === 401 && retryUnauthorized) {
    // Try one token refresh
    creds = await refreshXTokenAsync(accountId);
    const retryRes = await fetch(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${creds.accessToken}`,
        ...options.headers,
      },
    });

    updateRateLimitFromHeaders(accountId, endpointPattern, retryRes.headers);

    if (!retryRes.ok) {
      const err = await retryRes.json().catch(() => ({ detail: retryRes.statusText }));
      throw new XApiRequestError(retryRes.status, err.detail || err.title || "Request failed");
    }

    const retryContentLength = retryRes.headers.get("content-length");
    if (retryRes.status === 204 || retryContentLength === "0") {
      return { data: {} } as XApiResponse<T>;
    }

    return retryRes.json();
  }

  if (res.status === 403) {
    const err = await res.json().catch(() => ({ detail: res.statusText }));
    throw new TierRestrictedError(
      endpointPattern,
      err.detail || "This endpoint requires a higher X API tier"
    );
  }

  if (res.status === 429) {
    const resetHeader = res.headers.get("x-rate-limit-reset");
    const retryAfter = resetHeader ? parseInt(resetHeader) - now : 60;
    throw new RateLimitError(endpointPattern, retryAfter, Boolean(resetHeader));
  }

  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: res.statusText }));
    throw new XApiRequestError(res.status, err.detail || err.title || "Request failed");
  }

  // Some endpoints (e.g., media APPEND) return 2xx with no body
  const contentLength = res.headers.get("content-length");
  if (res.status === 204 || contentLength === "0") {
    return { data: {} } as XApiResponse<T>;
  }

  return res.json();
}

// --- Error Classes ---

export class XApiRequestError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "XApiRequestError";
  }
}

export class TierRestrictedError extends Error {
  constructor(
    public readonly endpoint: string,
    /** X's own words. */
    public readonly detail: string
  ) {
    super(`Endpoint ${endpoint} requires a higher X API tier. ${detail}`);
    this.name = "TierRestrictedError";
  }
}

// --- Endpoint Functions ---

/** Fetch the authenticated user's profile. */
export async function getAuthenticatedUser(accountId: string): Promise<XUser> {
  const res = await xApiFetch<XUser>(
    accountId,
    `/users/me?user.fields=${DEFAULT_USER_FIELDS}`
  );
  return res.data;
}

/** Fetch a user by their X ID. */
export async function getUserById(accountId: string, userId: string): Promise<XUser> {
  const res = await xApiFetch<XUser>(
    accountId,
    `/users/${userId}?user.fields=${DEFAULT_USER_FIELDS}`
  );
  return res.data;
}

/** Fetch a user by their username. */
export async function getUserByUsername(accountId: string, username: string): Promise<XUser> {
  const res = await xApiFetch<XUser>(
    accountId,
    `/users/by/username/${username}?user.fields=${DEFAULT_USER_FIELDS}`
  );
  return res.data;
}

/** Fetch up to 100 users by stable X account ID in one request. */
export async function getUsersByIds(
  accountId: string,
  userIds: string[],
): Promise<{ users: XUser[]; errors: XLookupError[] }> {
  if (userIds.length === 0) return { users: [], errors: [] };
  if (userIds.length > X_USER_LOOKUP_MAX_IDS) {
    throw new Error(`X user lookup accepts at most ${X_USER_LOOKUP_MAX_IDS} IDs`);
  }

  const params = new URLSearchParams({
    ids: userIds.join(","),
    "user.fields": DEFAULT_USER_FIELDS,
  });
  const res = await xApiFetch<XUser[]>(accountId, `/users?${params.toString()}`);
  return {
    users: Array.isArray(res.data) ? res.data : [],
    errors: res.errors ?? [],
  };
}

/** Fetch up to 100 users by handle in one request, for identities that never got a numeric ID. */
export async function getUsersByUsernames(
  accountId: string,
  usernames: string[],
): Promise<{ users: XUser[]; errors: XLookupError[] }> {
  if (usernames.length === 0) return { users: [], errors: [] };
  if (usernames.length > X_USER_LOOKUP_MAX_USERNAMES) {
    throw new Error(`X user lookup accepts at most ${X_USER_LOOKUP_MAX_USERNAMES} usernames`);
  }

  const params = new URLSearchParams({
    usernames: usernames.join(","),
    "user.fields": DEFAULT_USER_FIELDS,
  });
  const res = await xApiFetch<XUser[]>(accountId, `/users/by?${params.toString()}`);
  return {
    users: Array.isArray(res.data) ? res.data : [],
    errors: res.errors ?? [],
  };
}

/** Fetch followers of a user (paginated). */
export async function getFollowers(
  accountId: string,
  userId: string,
  opts?: { maxResults?: number; paginationToken?: string }
): Promise<XApiResponse<XUser[]>> {
  const params = new URLSearchParams({
    "user.fields": DEFAULT_USER_FIELDS,
    max_results: String(opts?.maxResults ?? 100),
  });
  if (opts?.paginationToken) params.set("pagination_token", opts.paginationToken);

  return xApiFetch<XUser[]>(accountId, `/users/${userId}/followers?${params.toString()}`);
}

/** Fetch users that a user is following (paginated). */
export async function getFollowing(
  accountId: string,
  userId: string,
  opts?: { maxResults?: number; paginationToken?: string }
): Promise<XApiResponse<XUser[]>> {
  const params = new URLSearchParams({
    "user.fields": DEFAULT_USER_FIELDS,
    max_results: String(opts?.maxResults ?? 100),
  });
  if (opts?.paginationToken) params.set("pagination_token", opts.paginationToken);

  return xApiFetch<XUser[]>(accountId, `/users/${userId}/following?${params.toString()}`);
}

/** Fetch tweets by a user (paginated). */
export async function getUserTweets(
  accountId: string,
  userId: string,
  opts?: { maxResults?: number; paginationToken?: string }
): Promise<XApiResponse<XTweet[]>> {
  const params = new URLSearchParams({
    "tweet.fields": "created_at,public_metrics,author_id,entities",
    expansions: "entities.mentions.username",
    max_results: String(opts?.maxResults ?? 10),
  });
  if (opts?.paginationToken) params.set("pagination_token", opts.paginationToken);

  return xApiFetch<XTweet[]>(accountId, `/users/${userId}/tweets?${params.toString()}`);
}

/** Fetch mentions of a user (paginated). */
export async function getUserMentions(
  accountId: string,
  userId: string,
  opts?: { maxResults?: number; paginationToken?: string }
): Promise<XApiResponse<XTweet[]>> {
  const params = new URLSearchParams({
    "tweet.fields": "created_at,public_metrics,author_id,entities",
    max_results: String(opts?.maxResults ?? 10),
  });
  if (opts?.paginationToken) params.set("pagination_token", opts.paginationToken);

  return xApiFetch<XTweet[]>(accountId, `/users/${userId}/mentions?${params.toString()}`);
}

/**
 * Fetch one post by its ID, with its links, attached media and full text. Sends one request. X
 * answers a post it won't show with `errors` and no `data`.
 */
export async function getTweetById(
  accountId: string,
  tweetId: string,
  timeoutMs = X_POST_READ_TIMEOUT_MS
): Promise<Partial<XApiResponse<XTweet>>> {
  const params = new URLSearchParams({
    "tweet.fields": "created_at,public_metrics,author_id,entities,attachments,note_tweet",
    expansions: "attachments.media_keys",
    "media.fields": "type",
  });
  return xApiFetch<XTweet>(
    accountId,
    `/tweets/${encodeURIComponent(tweetId)}?${params.toString()}`,
    { signal: AbortSignal.timeout(timeoutMs) },
    { retryUnauthorized: false }
  );
}

// --- Engagement Actions ---

/** Like a tweet. */
export async function likeTweet(
  accountId: string,
  userId: string,
  tweetId: string
): Promise<{ liked: boolean }> {
  assertExternalEffectAllowed("engage.x-api");
  const res = await xApiFetch<{ liked: boolean }>(accountId, `/users/${userId}/likes`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tweet_id: tweetId }),
  });
  return res.data;
}

/** Unlike a tweet. */
export async function unlikeTweet(
  accountId: string,
  userId: string,
  tweetId: string
): Promise<{ liked: boolean }> {
  assertExternalEffectAllowed("engage.x-api");
  const res = await xApiFetch<{ liked: boolean }>(accountId, `/users/${userId}/likes/${tweetId}`, {
    method: "DELETE",
  });
  return res.data;
}

/** Retweet a tweet. */
export async function retweet(
  accountId: string,
  userId: string,
  tweetId: string
): Promise<{ retweeted: boolean }> {
  assertExternalEffectAllowed("engage.x-api");
  const res = await xApiFetch<{ retweeted: boolean }>(accountId, `/users/${userId}/retweets`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tweet_id: tweetId }),
  });
  return res.data;
}

/** Unretweet a tweet. */
export async function unretweet(
  accountId: string,
  userId: string,
  tweetId: string
): Promise<{ retweeted: boolean }> {
  assertExternalEffectAllowed("engage.x-api");
  const res = await xApiFetch<{ retweeted: boolean }>(accountId, `/users/${userId}/retweets/${tweetId}`, {
    method: "DELETE",
  });
  return res.data;
}

/** Reply to a tweet. */
export async function replyToTweet(
  accountId: string,
  tweetId: string,
  text: string
): Promise<XTweet> {
  assertExternalEffectAllowed("engage.x-api");
  const res = await xApiFetch<XTweet>(accountId, `/tweets`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      text,
      reply: { in_reply_to_tweet_id: tweetId },
    }),
  });
  return res.data;
}

// --- Media Upload ---

/**
 * Upload a media file to X via the v2 chunked upload API.
 * Steps: INIT → APPEND → FINALIZE.
 * Returns the media_id string to include in tweet payloads.
 */
export async function uploadMedia(
  accountId: string,
  filePath: string,
  mimeType: string
): Promise<string> {
  assertExternalEffectAllowed("publish.x-api");
  const { readFileSync, statSync } = await import("fs");
  const fileBuffer = readFileSync(filePath);
  const totalBytes = statSync(filePath).size;

  // Determine media category from mime type
  const mediaCategory = mimeType.startsWith("video/")
    ? "tweet_video"
    : mimeType === "image/gif"
      ? "tweet_gif"
      : "tweet_image";

  // Step 1: INIT — get a media_id
  const initForm = new FormData();
  initForm.append("command", "INIT");
  initForm.append("media_type", mimeType);
  initForm.append("total_bytes", String(totalBytes));
  initForm.append("media_category", mediaCategory);

  const initRes = await xApiFetch<{ id: string }>(
    accountId,
    `https://api.x.com/2/media/upload`,
    { method: "POST", body: initForm }
  );
  const mediaId = initRes.data.id;

  // Step 2: APPEND — upload the file data in a single chunk (images are small enough)
  const blob = new Blob([fileBuffer], { type: mimeType });
  const appendForm = new FormData();
  appendForm.append("command", "APPEND");
  appendForm.append("media_id", mediaId);
  appendForm.append("segment_index", "0");
  appendForm.append("media", blob, filePath.split("/").pop() || "media");

  await xApiFetch(
    accountId,
    `https://api.x.com/2/media/upload`,
    { method: "POST", body: appendForm }
  );

  // Step 3: FINALIZE — complete the upload
  const finalizeForm = new FormData();
  finalizeForm.append("command", "FINALIZE");
  finalizeForm.append("media_id", mediaId);

  await xApiFetch(
    accountId,
    `https://api.x.com/2/media/upload`,
    { method: "POST", body: finalizeForm }
  );

  return mediaId;
}

// --- Compose Actions ---

/** Post a single tweet, optionally with media. */
export async function postTweet(
  accountId: string,
  text: string,
  mediaIds?: string[]
): Promise<XTweet> {
  assertExternalEffectAllowed("publish.x-api");
  const payload: Record<string, unknown> = { text };
  if (mediaIds && mediaIds.length > 0) {
    payload.media = { media_ids: mediaIds };
  }
  const res = await xApiFetch<XTweet>(accountId, `/tweets`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return res.data;
}

/** Post a thread (array of tweet texts), optionally with per-tweet media. */
export async function postThread(
  accountId: string,
  tweets: string[],
  tweetMediaIds?: string[][]
): Promise<{ posted: XTweet[]; error?: string }> {
  assertExternalEffectAllowed("publish.x-api");
  const posted: XTweet[] = [];

  for (let i = 0; i < tweets.length; i++) {
    try {
      const body: Record<string, unknown> = { text: tweets[i] };

      // Chain each tweet as a reply to the previous one
      if (i > 0) {
        body.reply = { in_reply_to_tweet_id: posted[i - 1].id };
      }

      // Attach media if provided for this tweet
      const ids = tweetMediaIds?.[i];
      if (ids && ids.length > 0) {
        body.media = { media_ids: ids };
      }

      const res = await xApiFetch<XTweet>(accountId, `/tweets`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      posted.push(res.data);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unknown error";
      return { posted, error: `Failed on tweet ${i + 1}: ${message}` };
    }
  }

  return { posted };
}
