/**
 * What is different for the publish job of a LinkedIn repost with own words (#563). It starts only with a
 * publish skill that can do it and the lease of its profile. Before the first click that may post, one run
 * of the script takes the job, and gives it back only when it knows that nothing was posted. So a job
 * that is held may be out: no other run gets it, and its item isn't sent again. A dry run doesn't take it.
 */
import { createHash } from "node:crypto";
import { db } from "@/lib/db/client";
import { getContentItem } from "@/lib/db/queries/content";
import { getLaunchById } from "@/lib/db/queries/launches";
import {
  getPublishJobById, listPublishJobsForContentItem, recordPublishJobTargets, type PublishJobView,
} from "@/lib/db/queries/publish-jobs";
import { resolveTargetById } from "@/lib/db/queries/platform-targets";
import { getSessionLeaseById, isSessionLeaseCurrent } from "@/lib/leases/session-lease";
import { isSameLinkedInMember } from "@/lib/platforms/linkedin-member";
import type { PublishJobPayload, PublishJobTarget } from "@/lib/publish/types";
import { readContentWriting } from "@/lib/writing/content-writing";
import { linkedInPostAddress, repostForAgent, type RepostOf } from "@/lib/writing/repost-source";

/** What a publish skill says it can do. It names the ability, not a version. */
export const REPOST_ADAPTER = "linkedin-quote";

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

/** Why this item can't be sent again, or null. */
export function whyNotSentAgain(contentItemId: string): string | null {
  const targets = listPublishJobsForContentItem(contentItemId).flatMap((job) => job.targetsParsed);
  if (targets.some(({ status }) => status === "published")) return "This repost is already published, so Signals doesn't send it again";
  return targets.some(({ repostRun }) => repostRun)
    ? "An earlier publish job of this repost may have posted it, so Signals doesn't send it again. Look at the profile's activity on LinkedIn first. If the repost is there, report its link for that job with complete_publish. If it isn't there, store the text as a new variant, not as a change of this one, and get an approval for that"
    : null;
}

/** The answer for whoever sends the item. That isn't the agent that publishes it: a hidden source stays hidden here. */
export function withoutHiddenRepost<T extends Partial<PublishJobPayload>>(payload: T, contentItemId: string): T & { sourcePostRedacted?: true } {
  const item = payload.sourcePost ? getContentItem(contentItemId) : undefined;
  if (!item) return payload;
  const writing = readContentWriting(item);
  if (!repostForAgent(writing, writing?.launchId ? getLaunchById(writing.launchId) : null).repostOfRedacted) return payload;
  const rest = { ...payload };
  delete rest.sourcePost;
  delete rest.sourcePostUrl;
  return { ...rest, sourcePostRedacted: true };
}

type Refusal = { error: string; code: string; details?: Record<string, unknown> };

const SKILL_OUTDATED: Refusal = {
  error: "This job is a LinkedIn repost with own words, and the publish skill that asks for it doesn't say that it can do that. Update the signals-publish skill of this workspace and follow it. Nothing was started.",
  code: "PUBLISH_SKILL_OUTDATED",
};
const MAY_BE_OUT: Refusal = {
  error: "A run of the publish script has already taken a job of this repost, so it may be out. Nothing was changed. Look at the profile's activity on LinkedIn, and don't run the script again.",
  code: "REPOST_MAY_BE_OUT",
};

/** Whether a caller may read this job at the script's address: a repost only with a skill that can do it. */
export function whyNotForThisSkill(payload: PublishJobPayload, adapter: string | null | undefined): Refusal | null {
  return isLinkedInRepost(payload) && adapter !== REPOST_ADAPTER ? SKILL_OUTDATED : null;
}

function repostTarget(job: PublishJobView, targetId?: string): PublishJobTarget | undefined {
  return isLinkedInRepost(job.payloadParsed)
    ? job.targetsParsed.find((entry) => entry.platform === "linkedin" && (!targetId || entry.targetId === targetId))
    : undefined;
}

/** Only this is stored of a run's own value, so whoever reads the job can't give it back. */
function runId(run: string): string {
  return createHash("sha256").update(run).digest("hex");
}

export type RepostRunInput = { action: "take" | "give_back"; run: string; adapter?: string; targetId?: string };

/** Gives a started repost job to one run of the script, or takes it back from that run. Null when done. */
export function changeRepostRun(jobId: string, input: RepostRunInput): Refusal | null {
  return db.transaction(() => {
    const job = getPublishJobById(jobId);
    const target = job && repostTarget(job, input.targetId);
    if (!job || !target) return { error: "This isn't the publish job of a LinkedIn repost. Nothing was changed.", code: "NOT_A_REPOST_JOB" };
    const change = (repostRun: PublishJobTarget["repostRun"]) => {
      recordPublishJobTargets(jobId, job.targetsParsed.map((entry) => (entry === target ? { ...entry, repostRun } : entry)));
      return null;
    };

    if (input.action === "give_back") {
      return target.repostRun?.id === runId(input.run) && target.status !== "published"
        ? change(undefined)
        : { error: "This run doesn't hold the job. Nothing was changed.", code: "NOT_THIS_RUN" };
    }
    const outdated = whyNotForThisSkill(job.payloadParsed, input.adapter);
    if (outdated) return outdated;
    // Looks at every job of the item: a run that has this one, or another one that may be out.
    if (whyNotSentAgain(job.contentItemId)) return MAY_BE_OUT;
    if (job.status !== "publishing" || job.stale || target.status !== "publishing") {
      return { error: "This publish job isn't running, so no run can take it. Nothing was changed.", code: "PUBLISH_JOB_NOT_STARTED" };
    }
    return change({ id: runId(input.run), takenAt: Math.floor(Date.now() / 1000) });
  }, { behavior: "immediate" });
}

/** Why the job can't start, or null. */
export function whyNotStarted(
  job: PublishJobView,
  input: { adapter?: string; targetId?: string; leaseId?: string },
): Refusal | null {
  const outdated = whyNotForThisSkill(job.payloadParsed, input.adapter);
  if (outdated) return outdated;
  const target = repostTarget(job, input.targetId);
  if (target?.repostRun) return MAY_BE_OUT;
  if (job.status !== "queued" && job.status !== "publishing") {
    return { error: `This publish job is ${job.status}, so it can't start. Nothing was changed.`, code: "PUBLISH_JOB_ENDED" };
  }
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
export function whyNotNewRepost(
  payload: PublishJobPayload,
  target: PublishJobTarget,
  post: { platformPostId?: string; platformUrl?: string; handle?: string },
): string | null {
  const id = postId(post.platformUrl?.trim());
  if (!id || id !== post.platformPostId?.trim()) {
    return "A LinkedIn repost needs platformUrl with the address of the new post on linkedin.com, and platformPostId with the number in it. Nothing was changed.";
  }
  if (id === postId(payload.sourcePostUrl)) {
    return "That is the reposted post, not the new one. Nothing was changed. Report the address of the repost on the profile's activity.";
  }
  if (!target.repostRun) {
    return "No run of the publish script holds this job, so Signals records no repost for it. Nothing was changed.";
  }
  return target.status === "failed" && target.expectedHandle && !isSameLinkedInMember(target.expectedHandle, post.handle)
    ? `This job reposts as ${target.expectedHandle}, not as ${post.handle?.trim()}. Nothing was changed. Report the repost of that profile.`
    : null;
}
