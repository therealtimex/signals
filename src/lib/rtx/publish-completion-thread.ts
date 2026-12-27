import { getContentItem } from "@/lib/db/queries/content";
import type { PublishJobView } from "@/lib/db/queries/publish-jobs";
import { isUnconfirmedRepost } from "@/lib/publish/job-state";
import { isLinkedInRepost } from "@/lib/publish/linkedin-repost";
import type { PublishJobTarget } from "@/lib/publish/types";
import { appendRtxThreadMessage } from "@/lib/rtx/runtime-sessions";
import type { EnvLike } from "@/lib/rtx/env";

function formatTargetLine(target: PublishJobTarget, isRepost: boolean): string {
  if (target.status === "published") {
    const handle = target.handle?.trim();
    const url = target.platformUrl?.trim();
    const details = [handle, url].filter(Boolean).join(" · ");
    return `- **${target.platform}**: published${details ? ` — ${details}` : ""}`;
  }
  if (isRepost ? isUnconfirmedRepost(target) : target.status === "failed" && target.errorCode === "verify_uncertain") {
    return `- **${target.platform}**: not confirmed, it may be out — ${target.error?.trim() || "look at the profile before anything else"}`;
  }
  if (target.status === "failed") {
    return `- **${target.platform}**: failed — ${target.error?.trim() || "unknown"}`;
  }
  if (target.status === "skipped") {
    return `- **${target.platform}**: skipped`;
  }
  return `- **${target.platform}**: ${target.status}`;
}

export function formatPublishCompletionThreadMessage(
  job: PublishJobView,
  title?: string | null
): string {
  const isRepost = isLinkedInRepost(job.payloadParsed);
  const isUnconfirmed = isRepost && job.targetsParsed.some(isUnconfirmedRepost);
  const lines = [
    isUnconfirmed ? "**Publish — Not confirmed**" : "**Publish — Done**",
    "",
    `Job \`${job.id}\`${title?.trim() ? ` · "${title.trim()}"` : ""}`,
    `Status: **${job.status}**`,
    ...(job.payloadParsed.sourcePost ? [`Repost of: ${job.payloadParsed.sourcePost.author} · ${job.payloadParsed.sourcePostUrl}`] : []),
    "",
    ...job.targetsParsed.map((target) => formatTargetLine(target, isRepost)),
    ...(isUnconfirmed
      ? ["", "Look at the activity of your profile on LinkedIn: if the repost is there, give the agent its link; if not, ask for a new draft of it and approve that."]
      : []),
  ];
  return lines.join("\n");
}

export async function postPublishCompletionThreadMessage(
  job: PublishJobView,
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<{ posted: boolean; error?: string }> {
  const workspaceSlug = job.rtxWorkspaceSlug?.trim();
  const threadSlug = job.rtxThreadSlug?.trim();
  if (!workspaceSlug || !threadSlug) {
    return { posted: false };
  }

  const item = getContentItem(job.contentItemId);
  const message = formatPublishCompletionThreadMessage(job, item?.title);

  const result = await appendRtxThreadMessage(
    {
      workspaceSlug,
      threadSlug,
      message,
      reason: `Publish job ${job.id} completed`,
    },
    env,
    fetchImpl
  );

  if (!result.success) {
    return { posted: false, error: result.error };
  }

  return { posted: true };
}
