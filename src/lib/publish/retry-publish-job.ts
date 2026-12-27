import { getContentItem, updateContentItem } from "@/lib/db/queries/content";
import {
  getPublishJobById,
  listPublishJobsForContentItem,
  type PublishJobView,
} from "@/lib/db/queries/publish-jobs";
import { assertExternalEffectAllowed } from "@/lib/instance/guard";
import { sendContentToAgent, type SendToAgentResult } from "@/lib/publish/send-to-agent";
import { parseTemplateConfig } from "@/lib/workflows/template-config";
import { deriveWritingPublishText, readContentWritingState } from "@/lib/writing/content-writing";

function refused(error: string, errorCode: string, httpStatus = 409): SendToAgentResult {
  return { success: false, error, errorCode, httpStatus };
}

/** Why this job isn't the one to send again, or null. */
function whyNotThisJob(job: PublishJobView): SendToAgentResult | null {
  const others = listPublishJobsForContentItem(job.contentItemId).filter(({ id }) => id !== job.id);
  if ([job, ...others].some(({ status }) => status === "queued" || status === "publishing")) {
    return refused("This post is already being sent.", "retry_in_progress");
  }
  if (job.status !== "failed") {
    return refused("This publish job didn't fail, so there is nothing to send again.", "retry_not_failed");
  }
  return others.some(({ createdAt }) => createdAt > job.createdAt)
    ? refused("This post was sent again after this publish job failed.", "retry_outdated")
    : null;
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
  // Other drafts don't store which media were sent, and not always their further posts. What isn't stored can't differ.
  const stored = parseTemplateConfig(item.platformData).threadTexts;
  return !sameParts([item.body ?? "", ...(Array.isArray(stored) ? stored : threadTexts)], [text, ...threadTexts]);
}

/**
 * Sends a failed publish job again, as a new job (#823). Everything that is posted comes from the failed job
 * itself, so no page can leave out the quoted post, the further posts of a thread or the profile.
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
    return refused("The text or media of this draft isn't what this publish job had.", "retry_text_changed");
  }

  const { contentItemId, payloadParsed: payload, targetsParsed: targets } = job;
  const before = getContentItem(contentItemId);
  const result = await sendContentToAgent(
    {
      contentItemId,
      platforms: payload.platforms,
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
    readContentWritingState(before).kind === "absent" &&
    getContentItem(contentItemId)?.status === "draft"
  ) {
    updateContentItem(contentItemId, { status: "failed" });
  }
  return result;
}
