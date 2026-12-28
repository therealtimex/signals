export type PublishPlatformTarget = "x" | "linkedin" | "facebook";

export type PublishJobKind = "original" | "repost" | "quote";

export type PublishJobStatus =
  | "queued"
  | "publishing"
  | "completed"
  | "partial"
  | "failed"
  | "superseded";

export type PublishTargetStatus =
  | "pending"
  | "publishing"
  | "published"
  | "failed"
  | "skipped";

export interface PublishJobPayload {
  /** Defaults to "original" when omitted (legacy jobs). */
  kind?: PublishJobKind;
  text: string;
  /** Ordered continuation units for an X thread; unit 0 remains in text. */
  threadTexts?: string[];
  mediaAssetIds: string[];
  platforms: PublishPlatformTarget[];
  /** Required for repost/quote jobs when sourcePostId is absent. */
  sourcePostUrl?: string;
  /** Platform-native post id; resolved to a URL per platform when sourcePostUrl is absent. */
  sourcePostId?: string;
  /** The reposted LinkedIn post as the person approved it. Set by Signals alone. */
  sourcePost?: { author: string; opening: string };
  title?: string;
  composedAt: number;
}

export interface PublishJobTarget {
  platform: PublishPlatformTarget;
  targetId?: string;
  expectedHandle?: string | null;
  sessionName?: string;
  status: PublishTargetStatus;
  platformPostId?: string;
  platformUrl?: string;
  handle?: string;
  error?: string;
  errorCode?: string;
  startedAt?: number;
  completedAt?: number;
  /** The one run of the script that may post a LinkedIn repost. While it is here, the repost may be out. */
  repostRun?: { id: string; takenAt: number };
  /** Another attempt whose post is recorded for this profile. Signals ended this target then. */
  alreadyPublished?: { jobId: string; platformUrl?: string; /** This target's job had another text or other media. */ otherContent?: true };
  /** The first result, when the post was reported as published after this target had failed. */
  earlierResult?: { status: "failed"; error?: string; errorCode?: string; completedAt?: number };
}

export type PublishLaunchErrorCode =
  | "standalone"
  | "permission_required"
  | "rtx_unavailable"
  | "launch_failed"
  | "terminal_dispatch_required";

export const PUBLISH_JOB_STALE_MS = 30 * 60 * 1000;
