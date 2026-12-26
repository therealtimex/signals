/**
 * What is different for the publish job of a LinkedIn repost with own words (#563). LinkedIn gives no
 * certain answer about a repost, and an older publish skill would post the text without the reposted
 * post. So such a job starts only with a skill that can do it and the lease of its profile, and once it
 * may be out, the same item is never sent again.
 */
import { listPublishJobsForContentItem, type PublishJobView } from "@/lib/db/queries/publish-jobs";
import { resolveTargetById } from "@/lib/db/queries/platform-targets";
import { getSessionLeaseById, isSessionLeaseCurrent } from "@/lib/leases/session-lease";
import type { PublishErrorCode } from "@/lib/browser/publishers/types";
import type { PublishJobPayload, PublishJobTarget } from "@/lib/publish/types";
import { linkedInPostAddress, type RepostOf } from "@/lib/writing/repost-source";

/** What a publish skill says it can do. It names the ability, not a version. */
export const REPOST_ADAPTER = "linkedin-quote";

/** The script reports these only when it has clicked nothing that can post. */
const NOTHING_POSTED: ReadonlySet<string> = new Set([
  "session_expired", "captcha", "wrong_account", "source_unavailable",
] satisfies PublishErrorCode[]);

export function isLinkedInRepost(payload: PublishJobPayload): boolean {
  return payload.kind === "quote" && payload.platforms.includes("linkedin");
}

function postId(address: string | null | undefined): string | null {
  return /:(\d+)\/$/.exec(linkedInPostAddress(address) ?? "")?.[1] ?? null;
}

/** What a caller sends instead of the approved repost, or null. Leaving it out is right: Signals adds it. */
export function whyNotApprovedRepost(
  input: { kind?: string; sourcePostUrl?: string; sourcePostId?: string; mediaAssetIds?: string[] },
  repostOf: RepostOf,
): string | null {
  if (input.kind && input.kind !== "quote") return `This item is a LinkedIn repost with own words, so its kind is "quote", not "${input.kind}"`;
  if (input.mediaAssetIds?.length) return "A LinkedIn repost can't have images or videos of its own";
  const isOther = (input.sourcePostUrl?.trim() && linkedInPostAddress(input.sourcePostUrl.trim()) !== repostOf.url)
    || (input.sourcePostId?.trim() && input.sourcePostId.trim() !== postId(repostOf.url));
  return isOther ? "The source post isn't the one that was approved. Leave it out: Signals takes it from the approved item" : null;
}

function mayBeOut(target: PublishJobTarget): boolean {
  if (target.status === "published") return true;
  if (target.status === "failed" && target.errorCode === "verify_uncertain") return true;
  return target.startedAt !== undefined && !(target.status === "failed" && NOTHING_POSTED.has(target.errorCode ?? ""));
}

/** Why this item can't be sent again, or null. */
export function whyNotSentAgain(contentItemId: string): string | null {
  const targets = listPublishJobsForContentItem(contentItemId).flatMap((job) => job.targetsParsed).filter(mayBeOut);
  if (targets.length === 0) return null;
  // Only an uncertain result can be put right later.
  const report = targets.some(({ errorCode }) => errorCode === "verify_uncertain")
    ? " If the repost is there, report its link for that job with complete_publish."
    : "";
  return `An earlier publish job of this repost may have posted it, so Signals doesn't send it again. Look at the profile's activity on LinkedIn first.${report} If the repost isn't there, make a new draft and get a new approval`;
}

type Refusal = { error: string; code: string; details?: Record<string, unknown> };

/** Why the job can't start, or null. */
export function whyNotStarted(
  job: PublishJobView,
  input: { adapter?: string; targetId?: string; leaseId?: string },
): Refusal | null {
  if (input.adapter !== REPOST_ADAPTER) {
    return {
      error: "This job is a LinkedIn repost with own words, and the publish skill that asks for it doesn't say that it can do that. An older one would post the text without the reposted post. Update the signals-publish skill of this workspace and follow it. Nothing was started.",
      code: "PUBLISH_SKILL_OUTDATED",
    };
  }
  if (job.status !== "queued" && job.status !== "publishing") {
    return { error: `This publish job is ${job.status}, so it can't start. Nothing was changed.`, code: "PUBLISH_JOB_ENDED" };
  }
  const target = job.targetsParsed.find((entry) => entry.platform === "linkedin" && (!input.targetId || entry.targetId === input.targetId));
  const lease = input.leaseId ? getSessionLeaseById(input.leaseId) : undefined;
  const actingId = target?.targetId ? resolveTargetById(target.targetId)?.id : undefined;
  if (!lease || !isSessionLeaseCurrent(lease.leaseId) || !actingId || lease.targetId !== actingId || lease.intent !== "publish") {
    return {
      error: "A LinkedIn repost starts only with the current lease of the job's profile. Call prepare_platform_target for the job's targetId with intent publish, then send its leaseId. Nothing was started.",
      code: "LEASE_REQUIRED",
      ...(target?.targetId ? { details: { targetId: target.targetId } } : {}),
    };
  }
  return null;
}

/** Why a reported post can't be the new repost, or null. */
export function whyNotNewRepost(payload: PublishJobPayload, platformPostId: string | undefined, platformUrl: string | undefined): string | null {
  const id = postId(platformUrl?.trim());
  if (!id || id !== platformPostId?.trim()) {
    return "A LinkedIn repost needs platformUrl with the address of the new post on linkedin.com, and platformPostId with the number in it. Nothing was changed.";
  }
  return id === postId(payload.sourcePostUrl)
    ? "That is the reposted post, not the new one. Nothing was changed. Report the address of the repost on the profile's activity."
    : null;
}
