import { getContentItem } from "@/lib/db/queries/content";
import type { PublishJobView } from "@/lib/db/queries/publish-jobs";
import type { ContentItem } from "@/lib/db/types";
import { hasOtherContent, isSameContent } from "@/lib/publish/job-content";
import { deriveItemStatusFromJob, isTerminalTarget, type ItemStatusFromJob } from "@/lib/publish/job-state";
import { isPublishPlatformTarget } from "@/lib/publish/payload";
import { isPublishedEverywhere, isSameProfile } from "@/lib/publish/reported-targets";
import type { PublishJobStatus } from "@/lib/publish/types";
import { readContentWritingState } from "@/lib/writing/content-writing";

const statusOf = (job: PublishJobView) => deriveItemStatusFromJob(job.status as PublishJobStatus, job.targetsParsed);
const isActive = ({ status }: PublishJobView) => status === "queued" || status === "publishing";

/** Whether a person or the writing workflow works on the post. */
const isInHand = (item: ContentItem | undefined) =>
  !!item && ["draft", "review", "approved", "scheduled"].includes(item.status);
const canBeChanged = (item: ContentItem | undefined): item is ContentItem => isInHand(item) || item?.status === "failed";

/**
 * Whether a post is meant only for profiles that the job didn't have, and for which no post with the job's content is
 * recorded. A writing item names its profile. Any other post names platforms, which count only while a person works on
 * it. `jobs` are all jobs of the post. Asked only of a post that has the job's text and media, see `isAnotherPost`.
 */
function isForAnotherProfile(item: ContentItem, job: PublishJobView, jobs: PublishJobView[]): boolean {
  const state = readContentWritingState(item);
  const platforms = new Set((item.platformTarget ?? "").split(",").filter(isPublishPlatformTarget));
  const covered = [
    ...job.targetsParsed,
    ...jobs.flatMap(({ payloadParsed, targetsParsed }) =>
      isSameContent(payloadParsed, job.payloadParsed) ? targetsParsed.filter(({ status }) => status === "published") : []),
  ];
  if (state.kind === "valid") {
    const { targetId } = state.writing;
    return !!targetId && !covered.some((target) => isSameProfile(target, { platform: target.platform, targetId }));
  }
  return isInHand(item) && platforms.size > 0 && !covered.some(({ platform }) => platforms.has(platform));
}

/** Whether a post is something else now than the job had: another text, other media or another profile. */
export function isAnotherPost(item: ContentItem, job: PublishJobView, jobs: PublishJobView[]): boolean {
  return hasOtherContent(item, job) || isForAnotherProfile(item, job, jobs);
}

/**
 * Whether a person or the writing workflow has changed a post since this job. Such a post is something of its own
 * again: when the job ends, it keeps its status and its approval.
 */
export function hasMovedOn(job: PublishJobView, jobs: PublishJobView[]): boolean {
  const item = getContentItem(job.contentItemId);
  return canBeChanged(item) && isAnotherPost(item, job, jobs);
}

/**
 * The status that a post gets when one of its jobs has changed, or null when it keeps its own. `jobs` are all jobs
 * of the post, newest first. A job that is replaced doesn't count.
 */
export function itemStatusAfter(changed: PublishJobView, jobs: PublishJobView[]): ItemStatusFromJob | "approved" {
  const item = getContentItem(changed.contentItemId);
  // While an agent publishes, the post shows that. Between two targets it leaves a draft alone that was changed since.
  const shown = (job: PublishJobView) => {
    const isBetween = !job.targetsParsed.some(({ status }) => status === "publishing");
    return isBetween && isInHand(item) && hasMovedOn(job, jobs) ? null : statusOf(job);
  };
  const own = statusOf(changed);
  if (own === null) return null;
  if (isActive(changed)) return shown(changed);
  const counting = jobs.filter(({ status }) => status !== "superseded");
  const running = counting.find((job) => job.id !== changed.id && isActive(job) && !job.stale);
  if (running) return shown(running);

  const last = counting[0] ?? changed;
  const isLast = last.id === changed.id;
  if (own === "published" && isLast) return hasMovedOn(changed, jobs) ? null : own;

  const lastStatus = statusOf(last);
  if (lastStatus === "failed") {
    const same = counting.filter((job) => isSameContent(job.payloadParsed, last.payloadParsed));
    if (isPublishedEverywhere(last, same)) return hasMovedOn(last, jobs) ? null : "published";
    const ended = last.targetsParsed.flatMap(({ alreadyPublished }) => alreadyPublished ?? []);
    if (isInHand(item) && ended.length > 0) return null;
    // A report on an earlier text ended this attempt. That takes no approval away.
    const keepsApproval = ended.some(({ otherContent }) => otherContent) && item && item.status !== "failed";
    if (keepsApproval && readContentWritingState(item).kind === "valid") return "approved";
    // No agent took the last job, and the send that made it is about to give the post its status back.
    if (!isLast && item?.status === "queued" && last.targetsParsed.some(({ status }) => !isTerminalTarget(status))) return null;
  }
  return isInHand(item) && (!isLast || hasMovedOn(last, jobs)) ? null : lastStatus;
}
