import { getContentItem } from "@/lib/db/queries/content";
import { endPublishJobTargets, listPublishJobsForContentItem, type PublishJobView } from "@/lib/db/queries/publish-jobs";
import { isSameContent } from "@/lib/publish/job-content";
import { ALREADY_PUBLISHED, isTerminalTarget } from "@/lib/publish/job-state";
import { isLinkedInRepost } from "@/lib/publish/linkedin-repost";
import { isSameProfile } from "@/lib/publish/reported-targets";
import type { PublishJobTarget } from "@/lib/publish/types";
import { readContentWritingState } from "@/lib/writing/content-writing";

/** Names the post that is recorded for a profile, for the person and for the agent of the attempt that ended. */
function reasonOf(platformUrl: string | undefined, isSame: boolean, isForEditor: boolean): string {
  const recorded = `An agent reported this post as published${platformUrl ? `: ${platformUrl}` : ""}.`;
  if (isSame) return recorded;
  return `${recorded} This attempt has another text or other media. ` +
    (isForEditor ? "To send that, open the post in the editor and send it from there." : "To send that, ask your agent.");
}

/** Whether the editor has all of an attempt: the writing workflow, quotes and threads have more than text and media. */
function isForEditor({ contentItemId, payloadParsed: { kind = "original", threadTexts } }: PublishJobView): boolean {
  const item = getContentItem(contentItemId);
  return !!item && readContentWritingState(item).kind === "absent" && kind === "original" && !threadTexts?.length;
}

/**
 * Ends what other attempts have open for the profile of a post that is now recorded as published. Belongs into
 * the transaction that records it. Returns the attempts that changed, newest first; the caller sets the post's status.
 * LinkedIn reposts have their own rules (#563).
 */
export function endOtherAttempts(job: PublishJobView, published: PublishJobTarget): PublishJobView[] {
  if (isLinkedInRepost(job.payloadParsed)) return [];
  const now = Math.floor(Date.now() / 1000);
  return listPublishJobsForContentItem(job.contentItemId).flatMap((other) => {
    if (other.id === job.id || other.status === "superseded" || isLinkedInRepost(other.payloadParsed)) return [];
    const isMeant = (target: PublishJobTarget) => !isTerminalTarget(target.status) && isSameProfile(target, published);
    if (!other.targetsParsed.some(isMeant)) return [];
    const isSame = isSameContent(other.payloadParsed, job.payloadParsed);
    const error = reasonOf(published.platformUrl, isSame, isForEditor(other));
    const targets = other.targetsParsed.map((target): PublishJobTarget => isMeant(target)
      ? {
          ...target, status: "failed", error, errorCode: ALREADY_PUBLISHED, completedAt: now,
          alreadyPublished: {
            jobId: job.id,
            ...(published.platformUrl ? { platformUrl: published.platformUrl } : {}),
            ...(isSame ? {} : { otherContent: true as const }),
          },
        }
      : target);
    return endPublishJobTargets(other.id, targets) ?? [];
  });
}
