import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import { listPostCheckActivities, POST_CHECK_ACTIVITY } from "@/lib/db/queries/content-activities";
import {
  getContentItem,
  getLatestEngagementMetrics,
  upsertEngagementMetrics,
} from "@/lib/db/queries/content";
import { getMediaAsset } from "@/lib/db/queries/media";
import { getPlatformAccountById, listPlatformAccounts } from "@/lib/db/queries/platform-accounts";
import { listPublishJobsForContentItem } from "@/lib/db/queries/publish-jobs";
import { contentActivities, contentPosts, platformTargets } from "@/lib/db/schema";
import { ENGAGEMENT_METRIC_KEYS } from "@/lib/db/simulation-validation";
import type { ContentItem, ContentPost, PlatformAccount } from "@/lib/db/types";
import { buildPlatformPostUrl } from "@/lib/platforms/content-platform";
import { checkRateLimit, RateLimitError } from "@/lib/platforms/rate-limiter";
import {
  getTweetById,
  TierRestrictedError,
  X_POST_READ_TIMEOUT_MS,
  XApiRequestError,
  type XLookupError,
  type XTweet,
} from "@/lib/platforms/x/client";
import { getXCredentials, RefreshNeededError } from "@/lib/platforms/x/auth";
import { comparePostPage } from "@/lib/platforms/x/post-page";
import { extractTweetMetrics, X_USER_KEY } from "@/lib/platforms/x/mappers";
import {
  comparePost,
  type CheckFinding,
  type PostComparison,
  type PostLink,
  type SentPost,
} from "@/lib/platforms/x/post-compare";
import { normalizePublishJobKind } from "@/lib/publish/payload";
import { readPostInBrowser } from "@/lib/publish/read-post-in-browser";
import type { PublishJobPayload } from "@/lib/publish/types";
import { isRtxEmbedded } from "@/lib/rtx/env";
import { parseTemplateConfig } from "@/lib/workflows/template-config";

/** The numbers a check reports, by the name X's own page uses, and X's counter for each. */
const NUMBERS = {
  likes: "like_count",
  replies: "reply_count",
  reposts: "retweet_count",
  quotes: "quote_count",
  bookmarks: "bookmark_count",
  views: "impression_count",
} as const;

export type PostNumber = keyof typeof NUMBERS;

/**
 * How long a check may take, the wait for its turn included. The command-line client gives up after
 * 60 seconds and sends the request again, and with it another read of the post.
 */
const CHECK_LIMIT_MS = 50_000;
/** What a read in the browser leaves of that. */
const TIME_TO_SAVE_MS = 5000;

export interface PostCheck {
  contentItemId: string;
  platformPostId: string;
  platformUrl: string | null;
  checkedAt: number;
  /** The account that asked X: the connected one, or the one signed in in the browser. null when none did. */
  askedAs: string | null;
  /** Where the post was looked up. Not set when it wasn't, and in checks of 0.2.46 and earlier. */
  readIn?: "api" | "browser";
  /** Whether X returned the post. */
  read: boolean;
  live: CheckFinding;
  text: CheckFinding;
  media: CheckFinding;
  links: CheckFinding;
  linkTargets: PostLink[];
  /** null for a counter X didn't report. The whole field is null when X didn't return the post. */
  numbers: Record<PostNumber, number | null> | null;
  /** The counters X left out of its answer or its page. They are unknown, not zero. */
  notReportedByX: PostNumber[];
  /** What this check leaves out, when that isn't obvious. */
  note?: string;
  /** Set when the result couldn't be stored: it is only in this answer, and so are its numbers. */
  notSaved?: true;
}

export interface CheckablePost {
  post: ContentPost;
  platformPostId: string;
  /** The profile that published, without "@"; null when Signals doesn't know it. */
  handle: string | null;
  sent: SentPost | null;
}

export class PostCheckError extends Error {
  constructor(
    readonly code: "NOT_FOUND" | "VALIDATION_ERROR",
    message: string,
    readonly details?: unknown
  ) {
    super(message);
    this.name = "PostCheckError";
  }
}

const now = () => Math.floor(Date.now() / 1000);

export const plainHandle = (handle: string | null | undefined) =>
  handle?.trim().replace(/^@/, "").toLowerCase() || null;

/** The X user whose post an item is, as a sync or a reply through the X API stored it. */
export function xUserOf(item: ContentItem | undefined): string | null {
  const user = parseTemplateConfig(item?.platformData)[X_USER_KEY];
  return typeof user === "string" ? plainHandle(user) : null;
}

/** What a publish job told the publisher to send. */
export function sentByJob(payload: PublishJobPayload): SentPost {
  return {
    text: payload.text,
    mediaTypes: payload.mediaAssetIds.map((id) => getMediaAsset(id)?.mimeType ?? null),
    isThread: !!payload.threadTexts?.length,
    quotedPostId:
      normalizePublishJobKind(payload.kind) === "quote"
        ? payload.sourcePostId ?? /\/status\/(\d+)/.exec(payload.sourcePostUrl ?? "")?.[1]
        : null,
  };
}

/**
 * The X posts Signals published for a content item. A repost isn't one: the post it reports is
 * someone else's or an earlier one. An earlier one of the same item stays, with the job that sent it
 * or, like a reply from the dashboard, without one.
 */
export function listCheckablePosts(contentItemId: string): CheckablePost[] {
  const jobs = listPublishJobsForContentItem(contentItemId);
  const xUser = xUserOf(getContentItem(contentItemId));
  return db
    .select()
    .from(contentPosts)
    .where(eq(contentPosts.contentItemId, contentItemId))
    .all()
    .flatMap((post) => {
      const { platformPostId } = post;
      if (post.status !== "published" || !platformPostId) return [];
      if (getPlatformAccountById(post.platformAccountId)?.platform !== "x") return [];
      const reports = jobs.flatMap((job) =>
        job.targetsParsed.flatMap((target) =>
          target.platform === "x" && target.status === "published" && target.platformPostId === platformPostId
            ? [{ payload: job.payloadParsed, target, createdAt: job.createdAt }]
            : []
        )
      );
      const reported = reports.find(({ payload }) => normalizePublishJobKind(payload.kind) !== "repost");
      // A repost job stores its post with the time of the report. One that is older was here before.
      const isFromRepost = reports.some(({ createdAt }) => post.publishedAt !== null && post.publishedAt >= createdAt);
      if (!reported && isFromRepost) return [];
      const target = post.targetId
        ? db.select().from(platformTargets).where(eq(platformTargets.id, post.targetId)).get()
        : undefined;
      return [
        {
          post,
          platformPostId,
          handle: plainHandle(reported?.target.handle) ?? plainHandle(target?.handle) ?? xUser,
          sent: reported ? sentByJob(reported.payload) : null,
        },
      ];
    });
}

/** Why the X API can't be asked. `reconnect`: the account is connected, but its sign-in is of no use. */
interface NoApi {
  why: string;
  reconnect?: true;
}

/** The connected account that published the post, or why it can't be asked. */
function accountThatPublished({ handle }: CheckablePost): PlatformAccount | NoApi {
  const connected = listPlatformAccounts().filter((a) => a.platform === "x" && a.credentialsEncrypted);
  if (connected.length === 0) return { why: "X isn't connected, so Signals can't read the post." };
  // The account row of the post proves nothing: connecting X as another user keeps the row.
  const account = handle
    ? connected.find((candidate) => plainHandle(candidate.displayName) === handle)
    : undefined;
  if (!account) {
    const others = connected.map((candidate) => candidate.displayName).join(", ");
    return {
      why: handle
        ? `The post was published by @${handle}, but the connected X account is ${others}.`
        : `Signals doesn't know which X account published the post. The connected one is ${others}.`,
    };
  }
  if (account.status === "needs_reauth") {
    return { why: `${account.displayName} has to be connected to X again.`, reconnect: true };
  }
  return account;
}

/** X's answer for a post it won't show, or null when the errors are about something else. */
function refusedToShow(errors: XLookupError[]): XLookupError | null {
  return (
    errors.find((error) =>
      /resource-not-found|not-authorized-for-resource/.test(error.type ?? "") ||
      /^(not found|authorization) error$/i.test(error.title ?? "")
    ) ?? null
  );
}

function explainFailure(error: unknown, limitMs = X_POST_READ_TIMEOUT_MS): string {
  if (error instanceof RateLimitError) {
    if (!error.isRetryAfterKnown) return "X's limit for reading posts is reached. Try again later.";
    const minutes = Math.max(1, Math.ceil(error.retryAfter / 60));
    return `X's limit for reading posts is reached. Try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`;
  }
  if (error instanceof TierRestrictedError) return `X refused to read the post: ${error.detail}`;
  if (error instanceof XApiRequestError) {
    return error.status === 401
      ? "X refused the sign-in of the connected account. Connect X again in Settings if this stays."
      : `X answered with an error (${error.status}): ${error.message}`;
  }
  if (error instanceof Error && error.message.startsWith("Token refresh failed")) {
    return "X refused the sign-in of the connected account. Connect X again in Settings if this stays.";
  }
  if (error instanceof Error && error.name === "TimeoutError") {
    return `X didn't answer within ${Math.round(limitMs / 1000)} seconds.`;
  }
  return "Signals couldn't read the post from X.";
}

const notChecked = (detail: string): CheckFinding => ({ state: "not_checked", detail });

function reportNumbers(tweet: XTweet): Pick<PostCheck, "numbers" | "notReportedByX"> {
  const numbers = Object.fromEntries(
    Object.entries(NUMBERS).map(([name, counter]) => {
      const value = tweet.public_metrics?.[counter];
      return [name, typeof value === "number" ? value : null];
    })
  ) as Record<PostNumber, number | null>;
  return { numbers, notReportedByX: (Object.keys(numbers) as PostNumber[]).filter((name) => numbers[name] === null) };
}

/**
 * Ends the wait for X, the sign-in renewal before the read included. The renewal itself goes on: X
 * hands out a renewed sign-in only once, so a late one still has to be saved, and until then no
 * other check may start a second renewal.
 */
function withinLimit<T>(accountId: string, answer: Promise<T>, limitMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const settled = () => unanswered.delete(accountId);
      unanswered.add(accountId);
      answer.then(settled, settled);
      reject(new DOMException("X didn't answer", "TimeoutError"));
    }, limitMs);
  });
  return Promise.race([answer, limit]).finally(() => clearTimeout(timer));
}

/** The stored sign-in if it has to be renewed before a read, null if it is good, or why it can't be used. */
function signInToRenew(account: PlatformAccount): { signIn: string | null } | string {
  try {
    getXCredentials(account.id);
    return { signIn: null };
  } catch (error) {
    if (error instanceof RefreshNeededError) return { signIn: account.credentialsEncrypted };
    return error instanceof Error && error.message.startsWith("X client credentials not configured")
      ? "The sign-in to X has to be renewed, and the X client ID and secret for that are missing. Check the X connection in Settings."
      : `Signals can't use the stored sign-in of ${account.displayName}. Connect X again in Settings.`;
  }
}

/** What a check leaves behind for those that wait for it. */
interface Outcome {
  /** X didn't answer in time. */
  silent: boolean;
  /** The stored sign-in whose renewal ended without a new one: X may have used up its key. */
  lostSignIn: string | null;
}
const NOTHING_LEFT: Outcome = { silent: false, lostSignIn: null };

interface ReadResult {
  check: PostCheck;
  tweet: XTweet | null;
  outcome?: Outcome;
}

/** The wait for the earlier checks with the same account. */
interface Before extends Outcome {
  ended: boolean;
  waitedMs: number;
}

async function readPost(
  checkable: CheckablePost,
  before: Before = { ...NOTHING_LEFT, ended: true, waitedMs: 0 }
): Promise<ReadResult> {
  const { post, platformPostId, sent } = checkable;
  const base = {
    contentItemId: post.contentItemId,
    platformPostId,
    platformUrl: post.platformUrl ?? buildPlatformPostUrl("x", platformPostId),
    ...(sent?.isThread ? { note: "Only the first post of the thread was checked." } : {}),
  };
  const unread = (live: CheckFinding, askedAs: string | null, readIn: PostCheck["readIn"] = askedAs ? "api" : undefined) => {
    const why = notChecked(readIn ? "The post wasn't read." : "Signals didn't ask X.");
    return {
      tweet: null,
      check: {
        ...base, checkedAt: now(), askedAs, ...(readIn ? { readIn } : {}), read: false, live, text: why, media: why, links: why,
        linkTargets: [], numbers: null, notReportedByX: [],
      },
    };
  };

  const readWithoutApi = async ({ why, reconnect }: NoApi): Promise<ReadResult> => {
    const { handle } = checkable;
    if (!isRtxEmbedded() || !handle || !/^\w+$/.test(handle) || !/^\d+$/.test(platformPostId)) {
      return unread(notChecked(why), null);
    }
    const limitMs = Math.max(1000, CHECK_LIMIT_MS - TIME_TO_SAVE_MS - before.waitedMs);
    const seen = await readPostInBrowser({ handle, id: platformPostId }, post.targetId, limitMs);
    const askedAs = seen.account ? `@${seen.account}` : null;
    const notes: (string | false | undefined)[] = [base.note, reconnect && why];
    let result: ReadResult;
    if (seen.state === "unread") {
      result = unread(notChecked(seen.reason), askedAs, seen.isOpened ? "browser" : undefined);
    } else if (seen.state === "missing") {
      const detail = `X's page tells ${askedAs} that post ${platformPostId} doesn't exist. A deleted post and one that X hides look the same.`;
      result = unread({ state: "not_right", detail }, askedAs, "browser");
    } else {
      notes.push(
        !seen.isEnglish && "X's page isn't in English, so Signals didn't read the numbers.",
        seen.rounded.length > 0 && `X's page shows these numbers only rounded: ${seen.rounded.join(", ")}.`
      );
      result = {
        tweet: seen.tweet,
        check: {
          ...base, checkedAt: now(), askedAs, readIn: "browser", read: true,
          live: { state: "right", detail: `X's page shows the post to ${askedAs}.` },
          ...comparePostPage(seen, sent),
          ...reportNumbers(seen.tweet),
        },
      };
    }
    const note = notes.filter(Boolean).join(" ");
    return { ...result, check: { ...result.check, ...(note ? { note } : {}) } };
  };

  const account = accountThatPublished(checkable);
  if ("why" in account) return readWithoutApi(account);

  if (!before.ended) {
    return unread(notChecked("Other checks with this X account are still running. Try again in a minute."), null);
  }

  const known = checkRateLimit(account.id, "/tweets/:id");
  if (!known.allowed) {
    return unread(notChecked(explainFailure(new RateLimitError("/tweets/:id", known.retryAfter!))), null);
  }

  if (unanswered.has(account.id)) {
    return unread(notChecked("X still hasn't answered an earlier check. Try again in a few minutes."), null);
  }

  if (before.silent) {
    return unread(notChecked("X didn't answer the check before this one. Try again in a minute."), null);
  }

  if (before.lostSignIn && before.lostSignIn === account.credentialsEncrypted) {
    return unread(
      notChecked("The check before this one got no answer when it renewed the sign-in. Try again in a minute."),
      null
    );
  }

  const renewal = signInToRenew(account);
  if (typeof renewal === "string") return readWithoutApi({ why: renewal, reconnect: true });

  const askedAs = account.displayName;
  let answer: Awaited<ReturnType<typeof getTweetById>>;
  let compared: PostComparison | null = null;
  // The wait ends after 30 seconds, so at least 20 are left; a computer that slept can say less.
  const limitMs = Math.max(1000, Math.min(X_POST_READ_TIMEOUT_MS, CHECK_LIMIT_MS - before.waitedMs));
  try {
    answer = await withinLimit(account.id, getTweetById(account.id, platformPostId, limitMs), limitMs);
    if (answer?.data?.id === platformPostId && typeof answer.data.text === "string") {
      compared = comparePost(answer.data, answer.includes?.media ?? [], sent);
    }
  } catch (error) {
    const stored = getPlatformAccountById(account.id)?.credentialsEncrypted;
    return {
      ...unread(notChecked(explainFailure(error, limitMs)), askedAs),
      outcome: {
        silent: error instanceof Error && error.name === "TimeoutError",
        lostSignIn: renewal.signIn === stored ? renewal.signIn : null,
      },
    };
  }
  const tweet = answer?.data;
  if (!tweet || !compared) {
    const refusal = refusedToShow(answer?.errors ?? []);
    if (!refusal) return unread(notChecked("X answered without the post and without saying why."), askedAs);
    return unread(
      {
        state: "not_right",
        detail:
          `X didn't show post ${platformPostId} to ${askedAs}. Its answer: ${refusal.title ?? refusal.detail}. ` +
          "X answers like this for a deleted post, for a protected account and for a post this account can't see.",
      },
      askedAs
    );
  }
  return {
    tweet,
    check: {
      ...base,
      checkedAt: now(),
      askedAs,
      readIn: "api",
      read: true,
      live: { state: "right", detail: `X shows the post to ${askedAs}.` },
      ...compared,
      ...reportNumbers(tweet),
    },
  };
}

/** Waits for the earlier checks, but not too long. `earlier` gives what they left behind. */
function waitFor(earlier: Promise<Outcome>): Promise<Before> {
  const start = performance.now();
  const waited = () => Math.round(performance.now() - start);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<Before>((resolve) => {
    timer = setTimeout(() => resolve({ ...NOTHING_LEFT, ended: false, waitedMs: waited() }), X_POST_READ_TIMEOUT_MS);
  });
  return Promise.race([earlier.then((left) => ({ ...left, ended: true, waitedMs: waited() })), limit])
    .finally(() => clearTimeout(timer));
}

/**
 * Read the post when the earlier checks with the same X account are done. X takes a refresh token
 * only once, so two checks at once must not both renew the sign-in. The later one looks the account
 * up again when its turn comes and finds the renewed sign-in. If the renewal ended without an
 * answer, the checks that waited for it don't send its key again; one that starts later does. The
 * same holds for a read that X didn't answer: those that waited don't ask a silent X once more.
 */
function readInTurn(checkable: CheckablePost): Promise<ReadResult> {
  const account = accountThatPublished(checkable);
  if ("why" in account) return readPost(checkable);
  const earlier = turns.get(account.id);
  const read = earlier
    ? waitFor(earlier).then((before) => readPost(checkable, before))
    : readPost(checkable);
  // A check that gave up waiting doesn't open the way for the next one.
  const turn: Promise<Outcome> = Promise.allSettled([earlier, read]).then(([before, own]) => {
    if (turns.get(account.id) === turn) turns.delete(account.id);
    const left = (before.status === "fulfilled" && before.value) || NOTHING_LEFT;
    if (own.status !== "fulfilled") return left;
    return {
      // Only a check that asked X's API knows whether it answers again.
      silent: own.value.check.readIn === "api" ? own.value.outcome?.silent ?? false : left.silent,
      lostSignIn: own.value.outcome?.lostSignIn ?? left.lostSignIn,
    };
  });
  turns.set(account.id, turn);
  return read;
}

/** Add the numbers X sent, unless a sync read the same ones in this very second. */
function saveNumbers(contentPostId: string, tweet: XTweet): void {
  const metrics = extractTweetMetrics(tweet);
  if (!metrics) return;
  const last = getLatestEngagementMetrics(contentPostId);
  if (
    last && last.snapshotAt >= now() &&
    ENGAGEMENT_METRIC_KEYS.every(
      (key) => metrics[key] === undefined || (metrics[key] === last[key] && last.readAt?.[key] === last.snapshotAt)
    )
  ) {
    return;
  }
  upsertEngagementMetrics(contentPostId, metrics, { readNow: true });
}

function summarize(check: PostCheck): string {
  const parts = (["text", "media", "links"] as const).map(
    (part) => `${part} ${check[part].state.replace("_", " ")}`
  );
  return check.read ? `Post is on X; ${parts.join(", ")}` : check.live.detail;
}

/**
 * Keep every attempt, also a failed one. The row names the content item and not the post:
 * content_activities would otherwise keep the post from being deleted.
 */
function saveCheck(contentPostId: string, check: PostCheck, tweet: XTweet | null, source: string): void {
  db.transaction(() => {
    if (!db.select().from(contentPosts).where(eq(contentPosts.id, contentPostId)).get()) {
      throw new PostCheckError("NOT_FOUND", "The content item was deleted during the check.");
    }
    // A row has no place for "unknown": what is missing would become an earlier number or 0. X's page
    // never has the quotes and can lack others, so only a page with all the others gives a row.
    const hasNumbers = check.readIn !== "browser" || check.notReportedByX.every((name) => name === "quotes");
    if (tweet && hasNumbers) saveNumbers(contentPostId, tweet);
    db.insert(contentActivities)
      .values({
        id: nanoid(),
        activityType: POST_CHECK_ACTIVITY,
        summary: summarize(check),
        occurredAt: check.checkedAt,
        source,
        contentItemId: check.contentItemId,
        platform: "x",
        metadata: JSON.stringify(check),
      })
      .run();
  });
}

/**
 * The result, stored if that works. An error here would make the command-line client send the
 * request again, and with it another read of the post, so the caller gets the result all the same.
 */
function keepCheck(contentPostId: string, { check, tweet }: ReadResult, source: string): PostCheck {
  try {
    saveCheck(contentPostId, check, tweet, source);
    return check;
  } catch (error) {
    if (error instanceof PostCheckError) throw error;
    console.error("Post check not saved:", error);
    const note = "Signals couldn't save this result, so the content page doesn't show it.";
    return { ...check, note: check.note ? `${check.note} ${note}` : note, notSaved: true };
  }
}

/** Routes are bundled apart from each other, so running checks are shared through the process. */
const shared = globalThis as typeof globalThis & {
  __signalsPostChecks?: Map<string, Promise<PostCheck>>;
  __signalsUnansweredX?: Set<string>;
  __signalsPostCheckTurns?: Map<string, Promise<Outcome>>;
};
/** Accounts with a read that X hasn't answered although its check has given up. */
const unanswered = (shared.__signalsUnansweredX ??= new Set());
/** For each account, the end of its last check in line, with what it left behind. */
const turns = (shared.__signalsPostCheckTurns ??= new Map());

/**
 * Read one published X post once and compare it with what Signals sent. Changes nothing on X. A
 * second call while a check of the same post is running gets that check's result.
 */
export async function checkPublishedPost(
  input: { contentItemId: string; platformPostId?: string },
  source: "manual" | "agent"
): Promise<PostCheck> {
  if (!getContentItem(input.contentItemId)) {
    throw new PostCheckError("NOT_FOUND", `Content item not found: ${input.contentItemId}`);
  }
  const posts = listCheckablePosts(input.contentItemId);
  const platformPostIds = posts.map((post) => post.platformPostId);
  const matching = input.platformPostId
    ? posts.filter((post) => post.platformPostId === input.platformPostId)
    : posts;
  if (matching.length === 0) {
    throw new PostCheckError(
      "VALIDATION_ERROR",
      input.platformPostId && posts.length
        ? `This content item has no published X post ${input.platformPostId}.`
        : "Only an X post that was published from Signals can be checked, and not a repost.",
      { platformPostIds }
    );
  }
  if (matching.length > 1) {
    throw new PostCheckError(
      "VALIDATION_ERROR",
      "This content item was published more than once on X. Pass platformPostId.",
      { platformPostIds }
    );
  }

  const [checkable] = matching;
  const running = (shared.__signalsPostChecks ??= new Map());
  const started = running.get(checkable.post.id);
  if (started) return started;
  const check = readInTurn(checkable)
    .then((result) => keepCheck(checkable.post.id, result, source))
    .finally(() => running.delete(checkable.post.id));
  running.set(checkable.post.id, check);
  return check;
}

/** The checks of a content item's post, newest first. */
export function listPostChecks(contentItemId: string, platformPostId: string): PostCheck[] {
  return listPostCheckActivities(contentItemId).flatMap((row) => {
    try {
      const check = JSON.parse(row.metadata ?? "") as PostCheck;
      return check.platformPostId === platformPostId ? [check] : [];
    } catch {
      return [];
    }
  });
}
