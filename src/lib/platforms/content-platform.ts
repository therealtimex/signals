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

/** Views are stored as impressions. No platform declares them; they are shown where they are known. */
type ShownCounterKey = EngagementMetricKey | "impressions";

export interface EngagementMetric {
  key: ShownCounterKey;
  label: string;
  /** null: no reading of it is stored. */
  value: number | null;
}

/** The columns of a snapshot row that hold a counter. */
type StoredCounter =
  | "likes" | "comments" | "shares" | "impressions" | "clicks" | "bookmarks" | "quotes" | "retweets";

/**
 * When the counters of a snapshot row were read: a time in Unix seconds, null for a value stored
 * without one, and no key for a counter without a stored reading, whose 0 says nothing.
 */
export type CounterTimes = Partial<Record<StoredCounter, number | null>>;

interface StoredNumbers {
  comments: number;
  /** null or missing: nothing is known about the times of this row. */
  readAt?: CounterTimes | null;
}

const columnOf = (key: ShownCounterKey): StoredCounter => (key === "replies" ? "comments" : key);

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
 * The numbers stored with a post itself. Zeros and nothing else on a post published here are a
 * placeholder from the moment it was published, so they count as none.
 */
export function readNumbersOfPost(post: {
  engagementSnapshot?: string | null;
  status?: string | null;
}): Record<string, unknown> {
  const stored = parseEngagementSnapshot(post.engagementSnapshot) ?? {};
  const isPlaceholder = post.status === "published" && !Object.values(stored).some((value) => typeof value === "number" && value !== 0);
  return isPlaceholder ? {} : stored;
}

/**
 * The counters to show for a content item: its newest snapshot or, for a post without one, the
 * numbers stored with the post. A counter without a stored reading is left out. Replies are stored in the
 * `comments` column.
 */
export function resolveEngagementSnapshot(item: {
  post?: { engagementSnapshot?: string | null; status?: string | null } | null;
  metrics?: StoredNumbers | null;
}): Record<string, unknown> | null {
  if (!item.metrics) return item.post ? readNumbersOfPost(item.post) : null;
  const { readAt, ...row } = item.metrics;
  const shown: Record<string, unknown> = { ...row, replies: row.comments };
  if (readAt) {
    for (const key of [...METRIC_ORDER, "impressions"] as const) {
      if (readAt[columnOf(key)] === undefined) delete shown[key];
    }
  }
  // Rows always hold a number of views. Without a time of reading, 0 is more likely none.
  if (shown.impressions === 0 && typeof readAt?.impressions !== "number") delete shown.impressions;
  return shown;
}

/**
 * Engagement counters worth rendering for a platform.
 *
 * Known platforms get their own counters, with null for one without a stored reading, so a fresh
 * post still shows the shape of its metrics. Unknown platforms fall back to whatever the
 * snapshot actually carries. With `views`, the views follow where they are known.
 */
export function getEngagementMetrics(
  platform: string | null | undefined,
  snapshot: Record<string, unknown> | null | undefined,
  { views = false } = {}
): EngagementMetric[] {
  if (!snapshot) return [];

  const declared = platform && isPlatform(platform) ? PLATFORM_METRICS[platform] : undefined;
  const keys = declared ?? METRIC_ORDER.filter((key) => typeof snapshot[key] === "number");

  const metrics: EngagementMetric[] = keys.map((key) => ({
    key,
    label: METRIC_LABELS[key],
    value: typeof snapshot[key] === "number" ? snapshot[key] : null,
  }));
  if (views && metrics.length > 0 && typeof snapshot.impressions === "number") {
    metrics.push({ key: "impressions", label: "Views", value: snapshot.impressions });
  }
  return metrics;
}

const UNKNOWN_TIME = "no time of reading known";

/**
 * Says when the shown counters were read, the ones that differ from the newest by name. Without a
 * time for any of them, it says when they were saved.
 */
export function describeReading(
  shown: EngagementMetric[],
  row: { snapshotAt: number; readAt?: CounterTimes | null } | null | undefined,
  formatDate: (unix: number) => string
): string | null {
  const known = shown.filter(({ value }) => value !== null);
  if (!row || known.length === 0) return null;
  const timed = known
    .map(({ key, label }) => ({ label, at: row.readAt?.[columnOf(key)] ?? null }))
    .sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  if (timed[0].at === null) return `Numbers saved ${formatDate(row.snapshotAt)}`;
  const groups = new Map<string, string[]>();
  for (const { label, at } of timed) {
    const when = at === null ? UNKNOWN_TIME : formatDate(at);
    groups.set(when, [...(groups.get(when) ?? []), label]);
  }
  return [...groups]
    .map(([when, labels], index) =>
      when === UNKNOWN_TIME ? `${labels.join(", ")}: ${when}` : `${index === 0 ? "Numbers" : labels.join(", ")} read ${when}`
    )
    .join(" · ");
}
