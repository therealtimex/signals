import { z } from "zod";
import {
  getContentItem,
  getContentPostByPlatformId,
  PublishedPostRefusedError,
  recordPublishedPost,
} from "@/lib/db/queries/content";
import { db } from "@/lib/db/client";
import { getMediaAsset } from "@/lib/db/queries/media";
import { publishVariantForContentItem } from "@/lib/db/queries/variants";
import {
  applyPublishJobTargets,
  getPublishJobById,
  listPublishJobsForContentItem,
  recordPublishJobTargets,
  syncItemStatusFromJob,
} from "@/lib/db/queries/publish-jobs";
import { resolveMediaPaths } from "@/lib/browser/publishers/publish-utils";
import { ensureSessionPlatformAccount } from "@/lib/publish/ensure-platform-account";
import { getPlatformAccountById } from "@/lib/db/queries/platform-accounts";
import {
  ensureBrowserConnection,
  registerPlatformTarget,
  resolveDefaultTarget,
  resolveTargetById,
} from "@/lib/db/queries/platform-targets";
import { renewSessionLease } from "@/lib/leases/session-lease";
import {
  defaultTargetCapabilities,
  defaultTargetKind,
  normalizePlatformTargetIdentity,
} from "@/lib/platforms/target-identity";
import { PlatformTargetError } from "@/lib/platforms/target-errors";
import { buildPlatformPostUrl } from "@/lib/platforms/content-platform";
import { RTX_PUBLISH_SESSION_NAME } from "@/lib/publish/constants";
import { normalizePublishJobKind, resolveSourcePostUrl } from "@/lib/publish/payload";
import { PUBLISH_PLATFORM_TARGETS } from "@/lib/publish/payload";
import { hasMovedOn, isAnotherPost } from "@/lib/publish/item-status";
import { isEndedBySignals, isUnconfirmedRepost } from "@/lib/publish/job-state";
import { endOtherAttempts } from "@/lib/publish/other-attempts";
import { isLinkedInRepost, REPOST_ADAPTER, whyNotNewRepost, whyNotStarted } from "@/lib/publish/linkedin-repost";
import type { PublishJobStatus, PublishJobTarget, PublishPlatformTarget } from "@/lib/publish/types";
import type { PublishErrorCode } from "@/lib/browser/publishers/types";
import {
  finalizeChatLinkedTerminalSession,
  formatDeferredTerminalTeardownNote,
} from "@/lib/rtx/resource-teardown";
import { postPublishCompletionThreadMessage } from "@/lib/rtx/publish-completion-thread";
import { checkPublishedPost, PostCheckError } from "@/lib/publish/check-published-post";
import { whyNotPublishedByJob, whyPublishedEarlier } from "@/lib/publish/imported-copy";
import { PRIVATE_LAUNCH_ITEM, privateFlag } from "@/lib/agent-tools/private-data";
import { AgentToolError } from "@/lib/agent-tools/types";
import { listPrivateLaunchItemIds } from "@/lib/db/queries/private-entries";

export const getPublishJobSchema = z.object({
  jobId: z.string().min(1),
  includeLocalOnly: privateFlag(
    "Default false: contentItem of a private launch comes without its title. The job's own text is always there.",
  ),
});

export const updatePublishJobSchema = z.object({
  jobId: z.string().min(1),
  platform: z.enum(PUBLISH_PLATFORM_TARGETS).optional(),
  status: z.enum(["publishing", "failed"]),
  note: z.string().optional(),
  error: z.string().optional(),
  errorCode: z.string().optional(),
  targetId: z.string().min(1).optional(),
  leaseId: z.string().min(1).optional(),
  adapter: z.enum([REPOST_ADAPTER]).optional().describe(
    "What the publish skill can do, as that skill says it. Send it only when the skill you follow tells you to.",
  ),
});

export const completePublishSchema = z.object({
  jobId: z.string().min(1),
  platform: z.enum(PUBLISH_PLATFORM_TARGETS),
  targetId: z.string().min(1).optional(),
  leaseId: z.string().min(1).optional(),
  success: z.boolean(),
  handle: z.string().optional(),
  platformPostId: z.string().optional(),
  platformUrl: z.string().optional(),
  error: z.string().optional(),
  errorCode: z
    .enum([
      "session_expired",
      "captcha",
      "upload_failed",
      "timeout",
      "wrong_account",
      "source_unavailable",
      "verify_uncertain",
      "unknown",
    ])
    .optional(),
});

export const checkPublishedPostSchema = z.object({
  contentItemId: z.string().min(1),
  platformPostId: z
    .string()
    .min(1)
    .optional()
    .describe("The X post ID. Needed only when the content item was published more than once on X."),
});

export async function handleCheckPublishedPost(input: z.infer<typeof checkPublishedPostSchema>) {
  try {
    return await checkPublishedPost(input, "agent");
  } catch (error) {
    if (error instanceof PostCheckError) {
      throw new AgentToolError(error.code, error.message, error.details);
    }
    throw error;
  }
}

function isTerminalTarget(status: PublishJobTarget["status"]): boolean {
  return status === "published" || status === "failed" || status === "skipped";
}

function isTerminalPublishJob(status: PublishJobStatus): boolean {
  return status === "completed" || status === "partial" || status === "failed";
}

type CompletePublishInput = z.infer<typeof completePublishSchema>;

function normalizeCompletePublishInput(input: CompletePublishInput): CompletePublishInput {
  if (input.success) return input;
  return {
    ...input,
    error: input.error ?? "Publish failed",
    errorCode: (input.errorCode ?? "unknown") as PublishErrorCode,
  };
}

function targetMatchesResult(
  target: PublishJobTarget,
  input: CompletePublishInput
): boolean {
  const normalized = normalizeCompletePublishInput(input);
  if (target.platform !== normalized.platform) return false;
  if (normalized.targetId && target.targetId !== normalized.targetId) return false;
  if (!normalized.success) {
    return target.error === normalized.error && target.errorCode === normalized.errorCode;
  }
  return (
    target.platformPostId === normalized.platformPostId &&
    target.platformUrl === normalized.platformUrl &&
    target.handle === normalized.handle
  );
}

function persistJobTargets(
  jobId: string,
  targets: PublishJobTarget[],
  recordOnly: boolean
) {
  return recordOnly
    ? recordPublishJobTargets(jobId, targets)
    : applyPublishJobTargets(jobId, targets, { driveItemStatus: true });
}

export async function handleGetPublishJob(input: z.infer<typeof getPublishJobSchema>) {
  const job = getPublishJobById(input.jobId);
  if (!job) {
    return { error: `Publish job not found: ${input.jobId}` };
  }

  const item = getContentItem(job.contentItemId);
  const followsLaunch = !input.includeLocalOnly && listPrivateLaunchItemIds([job.contentItemId]).has(job.contentItemId);
  const media = (job.payloadParsed.mediaAssetIds ?? []).map((assetId) => {
    const asset = getMediaAsset(assetId);
    if (!asset) return { assetId, path: null, mimeType: null };
    const paths = resolveMediaPaths([assetId]);
    return {
      assetId,
      path: paths[0] ?? null,
      mimeType: asset.mimeType,
    };
  });

  return {
    jobId: job.id,
    status: job.status,
    stale: job.stale ?? false,
    contentItem: {
      id: job.contentItemId,
      title: followsLaunch ? null : item?.title ?? null,
      status: item?.status ?? null,
      ...(followsLaunch ? PRIVATE_LAUNCH_ITEM : {}),
    },
    payload: {
      kind: normalizePublishJobKind(job.payloadParsed.kind),
      text: job.payloadParsed.text,
      ...(job.payloadParsed.threadTexts?.length
        ? { threadTexts: job.payloadParsed.threadTexts }
        : {}),
      platforms: job.payloadParsed.platforms,
      media,
      ...(job.payloadParsed.sourcePostUrl
        ? { sourcePostUrl: job.payloadParsed.sourcePostUrl }
        : {}),
      ...(job.payloadParsed.sourcePostId
        ? { sourcePostId: job.payloadParsed.sourcePostId }
        : {}),
      ...(resolveSourcePostUrl({
        sourcePostUrl: job.payloadParsed.sourcePostUrl,
        sourcePostId: job.payloadParsed.sourcePostId,
        platform: job.payloadParsed.platforms[0],
      })
        ? {
            resolvedSourcePostUrl: resolveSourcePostUrl({
              sourcePostUrl: job.payloadParsed.sourcePostUrl,
              sourcePostId: job.payloadParsed.sourcePostId,
              platform: job.payloadParsed.platforms[0],
            }),
          }
        : {}),
      ...(job.payloadParsed.sourcePost ? { sourcePost: job.payloadParsed.sourcePost } : {}),
    },
    targets: job.targetsParsed,
    prepareRequired: true,
    browserSessionName: RTX_PUBLISH_SESSION_NAME,
    rtxWorkspaceSlug: job.rtxWorkspaceSlug,
    rtxThreadSlug: job.rtxThreadSlug,
  };
}

export async function handleUpdatePublishJob(input: z.infer<typeof updatePublishJobSchema>) {
  const job = getPublishJobById(input.jobId);
  if (!job) {
    return { error: `Publish job not found: ${input.jobId}` };
  }

  if (input.status === "publishing" && isLinkedInRepost(job.payloadParsed)) {
    const refusal = whyNotStarted(job, input);
    if (refusal) return refusal;
  }

  if (input.leaseId) {
    try {
      renewSessionLease(input.leaseId);
    } catch (error) {
      if (error instanceof PlatformTargetError) {
        return { error: error.message, code: error.code, details: error.details };
      }
      throw error;
    }
  }

  const recordOnly = job.status === "superseded";
  const now = Math.floor(Date.now() / 1000);
  const targets = job.targetsParsed.map((target) => {
    if (input.targetId && target.targetId !== input.targetId) return target;
    if (!input.targetId && input.platform && target.platform !== input.platform) return target;
    if (isTerminalTarget(target.status)) return target;

    if (input.status === "publishing") {
      return {
        ...target,
        status: "publishing" as const,
        startedAt: target.startedAt ?? now,
      };
    }

    return {
      ...target,
      status: "failed" as const,
      error: input.error ?? input.note ?? "Publish skipped",
      errorCode: input.errorCode ?? "unknown",
      completedAt: now,
    };
  });

  const updated = persistJobTargets(job.id, targets, recordOnly);
  return updated
    ? {
        jobId: updated.id,
        status: updated.status,
        targets: updated.targetsParsed,
        ...(recordOnly ? { superseded: true, recorded: true } : {}),
      }
    : { error: "Failed to update publish job" };
}

export async function handleCompletePublish(input: z.infer<typeof completePublishSchema>) {
  const normalized = normalizeCompletePublishInput(input);
  const job = getPublishJobById(normalized.jobId);
  if (!job) {
    return { error: `Publish job not found: ${input.jobId}` };
  }

  const recordOnly = job.status === "superseded";
  let leaseStale = false;
  if (normalized.leaseId) {
    try {
      renewSessionLease(normalized.leaseId);
    } catch {
      leaseStale = true;
    }
  }

  const existingTarget = normalized.targetId
    ? job.targetsParsed.find((target) => target.targetId === normalized.targetId)
    : job.targetsParsed.find((target) => target.platform === normalized.platform);
  if (!existingTarget) {
    return {
      error: normalized.targetId
        ? `Target ${normalized.targetId} is not a target for this job`
        : `Platform ${normalized.platform} is not a target for this job`,
      ...(leaseStale ? { leaseStale: true } : {}),
    };
  }
  if (existingTarget.platform !== normalized.platform) {
    return {
      error: `Target ${existingTarget.targetId ?? normalized.targetId} belongs to ${existingTarget.platform}, not ${normalized.platform}`,
      ...(leaseStale ? { leaseStale: true } : {}),
    };
  }

  const isRepost = isLinkedInRepost(job.payloadParsed);
  // A report that the post is published counts also after the target had failed (#832). For a LinkedIn
  // repost, the job needs a recorded run of the publish script (#563).
  const isLate = normalized.success
    && (isRepost ? isUnconfirmedRepost(existingTarget) : existingTarget.status === "failed");
  // Signals ended this target, not its agent, so the agent's own report is the first one.
  const isFirstReport = isEndedBySignals(existingTarget);
  // Without a targetId such a report doesn't name one of two profiles of a platform.
  const isNamed = !!normalized.targetId
    || job.targetsParsed.filter(({ platform }) => platform === normalized.platform).length === 1;
  if (isTerminalTarget(existingTarget.status) && !(isNamed && (isLate || isFirstReport))) {
    if (targetMatchesResult(existingTarget, normalized)) {
      return {
        jobId: job.id,
        status: job.status,
        targets: job.targetsParsed,
        idempotent: true,
        ...(recordOnly ? { superseded: true } : {}),
        ...(leaseStale ? { leaseStale: true } : {}),
      };
    }
    return {
      error: `Target for ${normalized.platform} is already terminal with a different result` +
        (isNamed ? "" : ". This job has several targets of that platform: send the targetId of the one you mean"),
      ...(leaseStale ? { leaseStale: true } : {}),
    };
  }

  const now = Math.floor(Date.now() / 1000);
  let targets: PublishJobTarget[];
  let recordPost: (() => string) | undefined;

  if (normalized.success) {
    if (!normalized.handle?.trim() || !normalized.platformPostId?.trim()) {
      return { error: "handle and platformPostId are required on success" };
    }
    const repostProblem = isRepost ? whyNotNewRepost(job.payloadParsed, existingTarget, normalized) : null;
    if (repostProblem) return { error: repostProblem, ...(leaseStale ? { leaseStale: true } : {}) };

    if (!recordOnly) {
      const { platform, platformPostId, handle } = normalized;
      recordPost = () => {
        let actingTarget = resolveTargetById(
          normalized.targetId ?? existingTarget.targetId ?? ""
        );
        if (!actingTarget) actingTarget = resolveDefaultTarget(normalized.platform);
        if (!actingTarget) {
          const account = ensureSessionPlatformAccount(
            normalized.platform as PublishPlatformTarget,
            handle
          );
          const connection = ensureBrowserConnection({
            sessionName: existingTarget.sessionName ?? RTX_PUBLISH_SESSION_NAME,
            kind: "shared",
            source: "complete-publish-fallback",
          });
          const identity = normalizePlatformTargetIdentity(
            normalized.platform,
            handle
          );
          actingTarget = registerPlatformTarget({
            connectionId: connection.id,
            platform: normalized.platform,
            kind: defaultTargetKind(normalized.platform),
            externalId: identity.externalId,
            name: handle,
            handle: identity.handle,
            platformAccountId: account.id,
            capabilities: defaultTargetCapabilities(normalized.platform),
            source: "complete-publish-fallback",
          });
        }
        const account =
          (actingTarget.platformAccountId
            ? getPlatformAccountById(actingTarget.platformAccountId)
            : undefined) ??
          ensureSessionPlatformAccount(
            normalized.platform as PublishPlatformTarget,
            handle
          );
        const { id: targetId } = actingTarget;

        // A repost reports the post it repeats, which can already be here under its own item.
        const repeatsKnownPost =
          normalizePublishJobKind(job.payloadParsed.kind) === "repost" &&
          !!getContentPostByPlatformId(platformPostId, account.id);
        if (!repeatsKnownPost) {
          recordPublishedPost(
            {
              contentItemId: job.contentItemId,
              platformAccountId: account.id,
              targetId,
              platformPostId,
              platformUrl:
                normalized.platformUrl?.trim() || buildPlatformPostUrl(platform, platformPostId) || null,
              publishedAt: now,
              status: "published",
            },
            (post, item) =>
              whyNotPublishedByJob(
                post, item, { createdAt: job.createdAt, payload: job.payloadParsed },
                [handle, existingTarget.expectedHandle]
              ),
            (post) => whyPublishedEarlier(post, job, isLate)
          );
        }
        return targetId;
      };
    }

    targets = job.targetsParsed.map((target) =>
      target === existingTarget
        ? {
            ...target,
            status: "published" as const,
            handle: normalized.handle,
            targetId: normalized.targetId ?? target.targetId,
            platformPostId: normalized.platformPostId,
            platformUrl:
              normalized.platformUrl?.trim() ||
              buildPlatformPostUrl(normalized.platform, normalized.platformPostId) ||
              undefined,
            completedAt: now,
            ...(isLate
              ? {
                  error: undefined,
                  errorCode: undefined,
                  alreadyPublished: undefined,
                  earlierResult: {
                    status: "failed" as const,
                    error: target.error,
                    errorCode: target.errorCode,
                    completedAt: target.completedAt,
                  },
                }
              : {}),
          }
        : target
    );
  } else {
    targets = job.targetsParsed.map((target) =>
      target === existingTarget
        ? {
            ...target,
            status: "failed" as const,
            error: normalized.error,
            errorCode: normalized.errorCode as PublishErrorCode,
            completedAt: now,
          }
        : target
    );
  }

  // The post, its variant and the job change together, so a callback can always be repeated.
  let updated: ReturnType<typeof persistJobTargets>;
  try {
    updated = db.transaction(() => {
      const postedAs = recordPost?.();
      const changed = recordOnly
        ? recordPublishJobTargets(job.id, targets)
        : applyPublishJobTargets(job.id, targets, { driveItemStatus: false });
      if (!changed) return null;
      const published = changed.targetsParsed[job.targetsParsed.indexOf(existingTarget)];
      const ended = normalized.success
        ? endOtherAttempts(changed, { ...published, targetId: published.targetId ?? postedAs })
        : [];
      if (recordOnly) {
        // A replaced attempt says nothing about the post itself, only the attempts that it ended do.
        if (ended.length > 0) syncItemStatusFromJob(ended[0]);
        return changed;
      }
      if (postedAs !== undefined) {
        const item = getContentItem(job.contentItemId);
        const jobs = listPublishJobsForContentItem(job.contentItemId);
        // A variant whose text or profile was changed since isn't the one that was published.
        const isOther = isLate || ended.length > 0 ? !!item && isAnotherPost(item, changed, jobs) : hasMovedOn(changed, jobs);
        if (!isOther) {
          publishVariantForContentItem(job.contentItemId, { platform: normalized.platform, publishedAt: now, targetId: postedAs });
        }
      }
      syncItemStatusFromJob(changed);
      return changed;
    });
  } catch (error) {
    if (!(error instanceof PublishedPostRefusedError)) throw error;
    return {
      error:
        `Post ${normalized.platformPostId} can't be recorded for this publish job. ${error.message} ` +
        "Nothing was changed. Check the reported post ID.",
      ...(leaseStale ? { leaseStale: true } : {}),
    };
  }

  let resourceTeardownNote = "";
  let terminalSessionTeardown:
    | { scheduled: true; sessionId: string }
    | { scheduled: false }
    | undefined;
  let browserSessionTeardown:
    | Awaited<ReturnType<typeof finalizeChatLinkedTerminalSession>>["browserSessionTeardown"]
    | undefined;
  let completionThreadMessage:
    | Awaited<ReturnType<typeof postPublishCompletionThreadMessage>>
    | undefined;

  if (updated && !recordOnly && isTerminalPublishJob(updated.status as PublishJobStatus)) {
    const [resourceTeardown, postedCompletion] = await Promise.all([
      finalizeChatLinkedTerminalSession({
        terminalSessionId: updated.rtxRuntimeSessionId,
      }),
      postPublishCompletionThreadMessage(updated),
    ]);
    browserSessionTeardown = resourceTeardown.browserSessionTeardown;
    completionThreadMessage = postedCompletion;
    const scheduled = resourceTeardown.terminalSessionTeardown;
    terminalSessionTeardown = scheduled.sessionId
      ? { scheduled: true, sessionId: scheduled.sessionId }
      : { scheduled: false };
    resourceTeardownNote = formatDeferredTerminalTeardownNote({
      terminal: scheduled,
      browser: browserSessionTeardown,
    });
    if (completionThreadMessage.posted && resourceTeardownNote) {
      resourceTeardownNote = `${resourceTeardownNote.trim()} Completion summary posted to thread.`;
    } else if (completionThreadMessage.posted) {
      resourceTeardownNote = "Completion summary posted to thread.";
    }
  }

  return updated
    ? {
        jobId: updated.id,
        status: updated.status,
        targets: updated.targetsParsed,
        ...(terminalSessionTeardown ? { terminalSessionTeardown } : {}),
        ...(browserSessionTeardown ? { browserSessionTeardown } : {}),
        ...(completionThreadMessage?.posted ? { completionThreadMessage } : {}),
        ...(resourceTeardownNote ? { message: resourceTeardownNote.trim() } : {}),
        ...(recordOnly ? { superseded: true, recorded: true } : {}),
        ...(leaseStale ? { leaseStale: true } : {}),
      }
    : { error: "Failed to complete publish" };
}
