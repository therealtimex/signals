import { getContentItem, updateContentItem } from "@/lib/db/queries/content";
import { listAttachmentsForParent } from "@/lib/db/queries/media-attachments";
import {
  getPublishJobById,
  listPublishJobsForContentItem,
  type PublishJobView,
} from "@/lib/db/queries/publish-jobs";
import { assertExternalEffectAllowed } from "@/lib/instance/guard";
import { isLinkedInRepost, whyNotSentAgain } from "@/lib/publish/linkedin-repost";
import { isPublishedEverywhere, targetsNotPublished } from "@/lib/publish/reported-targets";
import { sendContentToAgent, type SendToAgentResult } from "@/lib/publish/send-to-agent";
import { parseTemplateConfig } from "@/lib/workflows/template-config";
import { deriveWritingPublishText, readContentWritingState } from "@/lib/writing/content-writing";

function refused(error: string, errorCode: string, httpStatus = 409): SendToAgentResult {
  return { success: false, error, errorCode, httpStatus };
}

/** Why this job isn't the one to send again, or null. */
function whyNotThisJob(job: PublishJobView): SendToAgentResult | null {
  const jobs = listPublishJobsForContentItem(job.contentItemId);
  const running = jobs.find(({ status }) => status === "queued" || status === "publishing");
  if (running) {
    return running.stale
      ? refused("The last attempt hasn't reported anything for a long time.", "retry_stalled")
      : refused("This post is already being sent.", "retry_in_progress");
  }
  if (job.status !== "failed") {
    return refused("This publish job didn't fail, so there is nothing to send again.", "retry_not_failed");
  }
  if (isPublishedEverywhere(job, jobs)) {
    return refused("An agent reported this post as published.", "retry_published");
  }
  // Said before anybody asks for a new approval, which wouldn't let this repost out either (#563).
  const mayBeOut = isLinkedInRepost(job.payloadParsed) ? whyNotSentAgain(job.contentItemId) : null;
  if (mayBeOut) return refused(mayBeOut, "repost_may_be_out");
  return jobs[0].id === job.id
    ? null
    : refused("This post was sent again after this publish job failed.", "retry_outdated");
}

const sameParts = (one: unknown[], other: unknown[]) =>
  JSON.stringify(one.map((part) => String(part).trim())) === JSON.stringify(other.map((part) => String(part).trim()));

/**
 * Whether the post is something else than the job had. A failed post is sent as the job has it. A draft can be
 * worked on, so it goes out only while it is the same.
 */
function differsFromJob(job: PublishJobView): boolean {
  const item = getContentItem(job.contentItemId);
  const state = item ? readContentWritingState(item) : null;
  if (!item || item.status === "failed" || state?.kind === "invalid") return false;
  const { text, threadTexts = [], mediaAssetIds = [] } = job.payloadParsed;
  if (state?.kind === "valid") {
    const now = deriveWritingPublishText(state.writing, item);
    return !sameParts([now.text, ...(now.threadTexts ?? [])], [text, ...threadTexts])
      || !sameParts(state.writing.media?.assetIds ?? [], mediaAssetIds);
  }
  // Not every other draft stores its further posts and its images. What it doesn't store can't be compared.
  const stored = parseTemplateConfig(item.platformData).threadTexts;
  const images = listAttachmentsForParent("content_item", item.id)
    .flatMap(({ role, mediaAssetId }) => (role === "attachment" ? [mediaAssetId] : []));
  return !sameParts([item.body ?? "", ...(Array.isArray(stored) ? stored : threadTexts)], [text, ...threadTexts])
    || (images.length > 0 && !sameParts(images, mediaAssetIds));
}

/**
 * Sends a failed publish job again, as a new job (#823). Everything that is posted comes from the failed job
 * itself, so no page can leave out the quoted post, the further posts of a thread or the profile. Nothing goes to
 * a profile for which Signals had already recorded an agent's report that the post is published, also on an
 * earlier attempt.
 */
export async function retryPublishJob(
  input: { jobId: string; signalsBaseUrl?: string },
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<SendToAgentResult> {
  assertExternalEffectAllowed("publish.dispatch", env);
  const job = getPublishJobById(input.jobId);
  if (!job) return refused("Publish job not found", "not_found", 404);
  const refusal = whyNotThisJob(job);
  if (refusal) return refusal;
  if (differsFromJob(job)) {
    return refused("The text or images of this draft aren't what this publish job had.", "retry_text_changed");
  }

  const { contentItemId, payloadParsed: payload } = job;
  const targets = targetsNotPublished(job, listPublishJobsForContentItem(contentItemId));
  // A platform that is named without a target would go to its default profile.
  const platforms = targets.length === job.targetsParsed.length
    ? payload.platforms
    : [...new Set(targets.map(({ platform }) => platform))];
  const before = getContentItem(contentItemId);
  const result = await sendContentToAgent(
    {
      contentItemId,
      platforms,
      targets: targets.flatMap(({ targetId }) => (targetId ? [{ targetId }] : [])),
      text: payload.text,
      threadTexts: payload.threadTexts,
      mediaAssetIds: payload.mediaAssetIds ?? [],
      kind: payload.kind,
      sourcePostUrl: payload.sourcePostUrl,
      sourcePostId: payload.sourcePostId,
      signalsBaseUrl: input.signalsBaseUrl,
    },
    env,
    fetchImpl,
  );
  // A first send that no agent takes leaves a draft to edit. After a retry the post stays failed: the editor
  // knows only the text and the images, so from there a quote would go out as a post of its own.
  if (
    !result.success &&
    before?.status === "failed" &&
    getContentItem(contentItemId)?.status === "draft"
  ) {
    updateContentItem(contentItemId, { status: "failed" });
  }
  // Nothing in the platform settings helps when the approval was for another profile than the failed job's.
  return !result.success && result.errorCode === "invalid_target" && before && readContentWritingState(before).kind !== "absent"
    ? { ...result, errorCode: "writing_artifact_stale" }
    : result;
}
