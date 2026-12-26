import { isPlatform, type Platform } from "@/lib/db/platforms";
import { PLATFORM_SHORT_LABELS } from "@/lib/platforms/capabilities";

/** Minimal content shape needed to tell which platform a content item belongs to. */
export interface ContentPlatformSource {
  platformTarget?: string | null;
  post?: ContentPostLinkSource | null;
  platformData?: string | null;
}

/** Stored or derivable permalink fields for a published platform post. */
export interface ContentPostLinkSource {
  platformUrl?: string | null;
  platformPostId?: string | null;
  platformData?: string | null;
}

/** The address as stored when it is a full http(s) one, else null. */
export function webAddress(value: string | null | undefined): string | null {
  const address = value?.trim();
  return address && /^https?:\/\//i.test(address) && URL.canParse(address) ? address : null;
}

/**
 * Extract platformUrl and/or platformPostId from platformData JSON if present. Of several
 * addresses, the first http(s) one counts.
 */
export function extractLinkSourceFromPlatformData(
  platformData: string | Record<string, unknown> | null | undefined
): ContentPostLinkSource | null {
  if (!platformData) return null;
  try {
    const parsed =
      typeof platformData === "string"
        ? (JSON.parse(platformData) as Record<string, unknown>)
        : platformData;
    if (!parsed || typeof parsed !== "object") return null;

    const addresses = [parsed.platformUrl, parsed.url, parsed.tweetUrl].flatMap((value) =>
      typeof value === "string" && value.trim() ? [value.trim()] : []
    );
    const platformUrl = addresses.find((value) => webAddress(value)) ?? addresses[0] ?? null;

    const platformPostId =
      typeof parsed.platformPostId === "string" && parsed.platformPostId.trim()
        ? parsed.platformPostId.trim()
        : typeof parsed.platformPostId === "number"
          ? String(parsed.platformPostId)
          : typeof parsed.tweetId === "string" && parsed.tweetId.trim()
            ? parsed.tweetId.trim()
            : typeof parsed.tweetId === "number"
              ? String(parsed.tweetId)
              : typeof parsed.postId === "string" && parsed.postId.trim()
                ? parsed.postId.trim()
                : typeof parsed.postId === "number"
                  ? String(parsed.postId)
                  : null;

    if (!platformUrl && !platformPostId) return null;
    return { platformUrl, platformPostId };
  } catch {
    return null;
  }
}

/**
 * Extract the raw platform post identifier from a source (direct or platformData).
 */
export function extractPlatformPostId(
  source: ContentPostLinkSource | null | undefined
): string | null {
  if (!source) return null;
  if (source.platformPostId?.trim()) return source.platformPostId.trim();
  if (source.platformData) {
    const fromData = extractLinkSourceFromPlatformData(source.platformData);
    if (fromData?.platformPostId) return fromData.platformPostId;
  }
  return null;
}

const PLATFORM_HOSTS: ReadonlyArray<readonly [Platform, readonly string[]]> = [
  ["x", ["x.com", "twitter.com"]],
  ["linkedin", ["linkedin.com"]],
  ["gmail", ["mail.google.com"]],
  ["facebook", ["facebook.com", "fb.com"]],
  ["instagram", ["instagram.com"]],
  ["threads", ["threads.net", "threads.com"]],
  ["bluesky", ["bsky.app"]],
];

/** Hosts that count only as they are. LinkedIn gives out `lnkd.in` addresses for its posts (#817). */
const SHORT_LINK_HOSTS: Readonly<Record<string, Platform>> = { "lnkd.in": "linkedin" };

/** `https:` or `mailto:`, but not the host and port of `x.com:443/acme`. */
const SCHEME = /^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/i;

/** The host of an address, also of one stored without its scheme (`x.com/acme/status/1`). */
function hostOf(address: string): string | null {
  const url = address.trim();
  try {
    return new URL(SCHEME.test(url) ? url : `https://${url}`).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

/**
 * Platform implied by a post permalink, or null when the host is not recognized. The address is
 * only read, never opened.
 */
export function platformFromPlatformUrl(url: string | null | undefined): Platform | null {
  const host = url ? hostOf(url) : null;
  if (!host) return null;
  if (Object.hasOwn(SHORT_LINK_HOSTS, host)) return SHORT_LINK_HOSTS[host]!;
  return PLATFORM_HOSTS.find(([, hosts]) =>
    hosts.some((candidate) => host === candidate || host.endsWith(`.${candidate}`))
  )?.[0] ?? null;
}

/**
 * The platform a content item actually lives on.
 *
 * Ordered by authority: the connected account a post was published through, then the
 * permalink host, then the first entry of the (possibly multi-value) draft target.
 * Returns unrecognized targets as-is so callers can still label them.
 */
export function resolveContentPlatform(
  item: ContentPlatformSource,
  accountPlatform?: string | null
): string | null {
  if (accountPlatform) return accountPlatform.toLowerCase();

  const fromUrl =
    platformFromPlatformUrl(item.post?.platformUrl) ??
    platformFromPlatformUrl(extractLinkSourceFromPlatformData(item.platformData)?.platformUrl);
  if (fromUrl) return fromUrl;

  const target = item.platformTarget?.split(",")[0]?.trim().toLowerCase();
  return target || null;
}

/** Short platform name for UI copy; "Platform" when the platform is unknown. */
export function getPlatformLabel(platform: string | null | undefined): string {
  if (!platform) return "Platform";
  if (isPlatform(platform)) return PLATFORM_SHORT_LABELS[platform];
  return platform;
}

/**
 * Build a canonical permalink from a platform id and post id when the stored URL is missing.
 * Returns null for platforms where the URL shape is unknown or needs more context.
 */
export function buildPlatformPostUrl(
  platform: string | null | undefined,
  platformPostId: string | null | undefined
): string | null {
  const id = platformPostId?.trim();
  if (!id || !platform) return null;

  switch (platform.toLowerCase()) {
    case "x":
      return `https://x.com/i/status/${id}`;
    case "linkedin":
      return `https://www.linkedin.com/feed/update/urn:li:activity:${id}`;
    case "facebook":
      return id.startsWith("http") ? id : `https://www.facebook.com/${id}`;
    default:
      return null;
  }
}

/**
 * Resolve the outbound permalink for a content post.
 * Prefers the stored URL; falls back to a canonical URL derived from platformPostId or platformData.
 * A stored address that isn't http(s) counts as missing.
 */
export function resolveContentPostUrl(
  platform: string | null | undefined,
  source: ContentPostLinkSource | null | undefined
): string | null {
  if (!source) return null;

  const fromData = extractLinkSourceFromPlatformData(source.platformData);
  return (
    webAddress(source.platformUrl) ??
    webAddress(buildPlatformPostUrl(platform, source.platformPostId)) ??
    webAddress(fromData?.platformUrl) ??
    webAddress(buildPlatformPostUrl(platform, fromData?.platformPostId))
  );
}

export type EngagementMetricKey =
  | "likes"
  | "replies"
  | "comments"
  | "retweets"
  | "quotes"
  | "shares";

export interface EngagementMetric {
  key: EngagementMetricKey;
  label: string;
  value: number;
}

const METRIC_LABELS: Record<EngagementMetricKey, string> = {
  likes: "Likes",
  replies: "Replies",
  comments: "Comments",
  retweets: "Retweets",
  quotes: "Quotes",
  shares: "Shares",
};

/** Canonical display order used when a platform has no declared metric set. */
const METRIC_ORDER: readonly EngagementMetricKey[] = [
  "likes",
  "replies",
  "comments",
  "retweets",
  "quotes",
  "shares",
];

const X_METRICS: readonly EngagementMetricKey[] = ["likes", "replies", "retweets", "quotes"];

/** Counters a platform reports when it declares nothing more specific. */
export const SOCIAL_METRIC_KEYS: readonly EngagementMetricKey[] = ["likes", "comments", "shares"];

const SOCIAL_METRICS = SOCIAL_METRIC_KEYS;

/** Metrics each platform reports. Platforms without post engagement map to an empty set. */
const PLATFORM_METRICS: Partial<Record<Platform, readonly EngagementMetricKey[]>> = {
  x: X_METRICS,
  linkedin: SOCIAL_METRICS,
  facebook: SOCIAL_METRICS,
  instagram: SOCIAL_METRICS,
  threads: SOCIAL_METRICS,
  bluesky: SOCIAL_METRICS,
  gmail: [],
};

/**
 * The counters a platform declares, with their labels, independent of any snapshot.
 *
 * Returns `undefined` for a platform with no declared set, so callers pick their own fallback:
 * the content views fall back to whatever the snapshot carries, analytics to the social set.
 * This is the single owner of the platform -> counter mapping; other surfaces derive from it.
 */
export function getEngagementMetricSpecs(
  platform: string | null | undefined
): { key: EngagementMetricKey; label: string }[] | undefined {
  const declared = platform && isPlatform(platform) ? PLATFORM_METRICS[platform] : undefined;
  if (!declared) return undefined;
  return declared.map((key) => ({ key, label: METRIC_LABELS[key] }));
}

/** Label for a counter key, so derived registries do not restate them. */
export function getEngagementMetricLabel(key: EngagementMetricKey): string {
  return METRIC_LABELS[key];
}

/** Engagement snapshot JSON as stored on a content post; null when absent or malformed. */
export function parseEngagementSnapshot(
  value: string | null | undefined
): Record<string, unknown> | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The counters to show for a content item: its newest snapshot or, for a post without one, the
 * numbers stored with the post. Replies are stored in the `comments` column.
 */
export function resolveEngagementSnapshot(item: {
  post?: { engagementSnapshot?: string | null } | null;
  metrics?: { comments: number } | null;
}): Record<string, unknown> | null {
  if (item.metrics) return { ...item.metrics, replies: item.metrics.comments };
  return parseEngagementSnapshot(item.post?.engagementSnapshot);
}

/**
 * Engagement counters worth rendering for a platform.
 *
 * Known platforms get their own counters (zero-filled, so a fresh post still shows the
 * shape of its metrics). Unknown platforms fall back to whatever the snapshot actually
 * carries rather than inventing X-shaped zeros.
 */
export function getEngagementMetrics(
  platform: string | null | undefined,
  snapshot: Record<string, unknown> | null | undefined
): EngagementMetric[] {
  if (!snapshot) return [];

  const declared = platform && isPlatform(platform) ? PLATFORM_METRICS[platform] : undefined;
  const keys = declared ?? METRIC_ORDER.filter((key) => typeof snapshot[key] === "number");

  return keys.map((key) => ({
    key,
    label: METRIC_LABELS[key],
    value: typeof snapshot[key] === "number" ? (snapshot[key] as number) : 0,
  }));
}
