import type { PublishJobPayload, PublishJobKind, PublishPlatformTarget } from "@/lib/publish/types";
import type { RepostOf } from "@/lib/writing/repost-source";

export const PUBLISH_JOB_KINDS = ["original", "repost", "quote"] as const;

export const PUBLISH_PLATFORM_TARGETS = ["x", "linkedin", "facebook"] as const;

export function normalizePublishJobKind(value: unknown): PublishJobKind {
  if (value === "repost" || value === "quote") return value;
  return "original";
}

export function isPublishPlatformTarget(value: string): value is PublishPlatformTarget {
  return (PUBLISH_PLATFORM_TARGETS as readonly string[]).includes(value);
}

export function resolveSourcePostUrl(input: {
  sourcePostUrl?: string | null;
  sourcePostId?: string | null;
  platform?: PublishPlatformTarget;
}): string | null {
  const url = input.sourcePostUrl?.trim();
  if (url) return url;

  const postId = input.sourcePostId?.trim();
  if (!postId) return null;

  switch (input.platform) {
    case "x":
      return `https://x.com/i/status/${postId}`;
    case "linkedin":
      return `https://www.linkedin.com/feed/update/urn:li:activity:${postId}`;
    case "facebook":
      return postId.startsWith("http") ? postId : `https://www.facebook.com/${postId}`;
    default:
      return null;
  }
}

export type PublishPayloadValidationResult =
  | { ok: true; payload: PublishJobPayload }
  | { ok: false; error: string; errorCode: string };

export function validatePublishJobPayload(input: {
  text?: string;
  threadTexts?: string[];
  mediaAssetIds?: string[];
  platforms: PublishPlatformTarget[];
  title?: string;
  kind?: PublishJobKind;
  sourcePostUrl?: string;
  sourcePostId?: string;
  /** The post of an approved LinkedIn repost, from the item and never from the caller. */
  approvedRepost?: RepostOf;
  composedAt?: number;
}): PublishPayloadValidationResult {
  const repost = input.approvedRepost;
  const kind = repost ? "quote" : normalizePublishJobKind(input.kind);
  const sourcePostUrl = repost ? repost.url : input.sourcePostUrl?.trim();
  const sourcePostId = repost ? undefined : input.sourcePostId?.trim();
  const text = input.text ?? "";
  const mediaAssetIds = input.mediaAssetIds ?? [];
  const platforms = [...new Set(input.platforms)];

  if (input.threadTexts?.some((entry) => !entry.trim())) {
    return {
      ok: false,
      error: "threadTexts entries must not be blank",
      errorCode: "invalid_request",
    };
  }
  const threadTexts = input.threadTexts?.map((entry) => entry.trim());
  if ((threadTexts?.length ?? 0) > 24 || threadTexts?.some((entry) => entry.length > 4_000)) {
    return {
      ok: false,
      error: "threadTexts supports at most 24 entries of at most 4,000 characters each",
      errorCode: "invalid_request",
    };
  }
  if (
    threadTexts?.length &&
    (kind !== "original" || platforms.length !== 1 || platforms[0] !== "x")
  ) {
    return {
      ok: false,
      error: "threadTexts is supported only for original X publish jobs",
      errorCode: "invalid_request",
    };
  }

  if (platforms.length === 0) {
    return { ok: false, error: "At least one publish platform is required", errorCode: "invalid_request" };
  }

  if (!platforms.every(isPublishPlatformTarget)) {
    return { ok: false, error: "Unsupported publish platform", errorCode: "invalid_target" };
  }

  if (kind === "original") {
    if (!text.trim()) {
      return { ok: false, error: "text is required for original publish jobs", errorCode: "invalid_request" };
    }
  } else {
    const sourceUrl = resolveSourcePostUrl({
      sourcePostUrl,
      sourcePostId,
      platform: platforms[0],
    });
    if (!sourceUrl) {
      return {
        ok: false,
        error: "sourcePostUrl or sourcePostId is required for repost/quote jobs",
        errorCode: "invalid_request",
      };
    }
    if (kind === "quote" && !text.trim()) {
      return {
        ok: false,
        error: "text is required for quote-post jobs",
        errorCode: "invalid_request",
      };
    }
    if (platforms.length !== 1 || platforms[0] !== (repost ? "linkedin" : "x")) {
      return {
        ok: false,
        error: kind === "quote" && platforms.includes("linkedin")
          ? "A LinkedIn repost with own words needs a linkedin/quote draft that the person approved (signals-writing). Other repost and quote jobs are supported on X only"
          : "Repost and quote jobs are supported on X only in v1",
        errorCode: "invalid_request",
      };
    }
  }

  const payload: PublishJobPayload = {
    kind,
    text,
    ...(threadTexts?.length ? { threadTexts } : {}),
    mediaAssetIds,
    platforms,
    composedAt: input.composedAt ?? Math.floor(Date.now() / 1000),
    ...(input.title ? { title: input.title } : {}),
    ...(sourcePostUrl ? { sourcePostUrl } : {}),
    ...(sourcePostId ? { sourcePostId } : {}),
    ...(repost ? { sourcePost: { author: repost.author, opening: repost.opening } } : {}),
  };

  return { ok: true, payload };
}
