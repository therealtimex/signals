import { getContentItem } from "@/lib/db/queries/content";
import { listAttachmentsForParent } from "@/lib/db/queries/media-attachments";
import type { PublishJobView } from "@/lib/db/queries/publish-jobs";
import type { ContentItem } from "@/lib/db/types";
import type { PublishJobPayload } from "@/lib/publish/types";
import { parseTemplateConfig } from "@/lib/workflows/template-config";
import { deriveWritingPublishText, readContentWritingState } from "@/lib/writing/content-writing";

const sameParts = (one: unknown[], other: unknown[]) =>
  JSON.stringify(one.map((part) => String(part).trim())) === JSON.stringify(other.map((part) => String(part).trim()));

/** Whether two jobs post the same: text, further posts, media and source post. */
export function isSameContent(one: PublishJobPayload, other: PublishJobPayload): boolean {
  const parts = ({ kind, text, threadTexts, sourcePostUrl, sourcePostId }: PublishJobPayload) =>
    [kind ?? "original", sourcePostUrl ?? "", sourcePostId ?? "", text, ...(threadTexts ?? [])];
  return sameParts(parts(one), parts(other)) && sameParts(one.mediaAssetIds ?? [], other.mediaAssetIds ?? []);
}

/**
 * Whether the text or media that a post has now is something else than the job had. The editor doesn't store the images
 * in the order in which it sends them, so their order counts only where asked, and for a writing item.
 */
export function hasOtherContent(item: ContentItem, job: PublishJobView, { inOrder = false } = {}): boolean {
  const state = readContentWritingState(item);
  if (state.kind === "invalid") return false;
  const { text, threadTexts = [], mediaAssetIds = [] } = job.payloadParsed;
  if (state.kind === "valid") {
    const now = deriveWritingPublishText(state.writing, item);
    return !sameParts([now.text, ...(now.threadTexts ?? [])], [text, ...threadTexts])
      || !sameParts(state.writing.media?.assetIds ?? [], mediaAssetIds);
  }
  // Not every other draft stores its further posts and its images. What it doesn't store can't be compared.
  const stored = parseTemplateConfig(item.platformData).threadTexts;
  const ordered = (ids: string[]) => (inOrder ? ids : [...ids].sort());
  const images = listAttachmentsForParent("content_item", item.id)
    .flatMap(({ role, mediaAssetId }) => (role === "attachment" ? [mediaAssetId] : []));
  return !sameParts([item.body ?? "", ...(Array.isArray(stored) ? stored : threadTexts)], [text, ...threadTexts])
    || (images.length > 0 && !sameParts(ordered(images), ordered(mediaAssetIds)));
}

/**
 * Whether the post is something else than the job had. A failed post is sent as the job has it. A draft can be
 * worked on, so it goes out only while it is the same.
 */
export function differsFromJob(job: PublishJobView): boolean {
  const item = getContentItem(job.contentItemId);
  return !!item && item.status !== "failed" && hasOtherContent(item, job, { inOrder: true });
}
