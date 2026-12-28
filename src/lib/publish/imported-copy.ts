import type { ContentItem, ContentPost } from "@/lib/db/types";
import { listPublishJobsForContentItem } from "@/lib/db/queries/publish-jobs";
import type { XLinkEntity } from "@/lib/platforms/x/client";
import { hasSentText } from "@/lib/platforms/x/post-compare";
import { plainHandle, sentByJob, xUserOf } from "@/lib/publish/check-published-post";
import { isSameContent } from "@/lib/publish/job-content";
import type { PublishJobPayload } from "@/lib/publish/types";

/** How far the clocks of X and of this computer may be apart, in seconds. */
const CLOCK_ALLOWANCE = 5 * 60;

/**
 * Why a post the content item already has can't be the one this job published, or null. A job that
 * was interrupted after its post was saved reports that post again, and that is fine. `isLate`: the
 * job had failed, so it can name the post that another attempt with the same content has reported.
 */
export function whyPublishedEarlier(
  post: ContentPost,
  job: { id: string; createdAt: number; payloadParsed: PublishJobPayload },
  isLate = false
): string | null {
  const reports = listPublishJobsForContentItem(post.contentItemId).filter(
    ({ id, targetsParsed }) =>
      id !== job.id &&
      targetsParsed.some((target) => target.status === "published" && target.platformPostId === post.platformPostId)
  );
  if (isLate && reports.length > 0 && reports.every((other) => isSameContent(other.payloadParsed, job.payloadParsed))) return null;
  if (reports.length > 0) return "An earlier publish job of this content already reported it.";
  return post.publishedAt !== null && post.publishedAt < job.createdAt - CLOCK_ALLOWANCE
    ? "It was published before this publish job was created."
    : null;
}

function storedLinks(item: ContentItem): XLinkEntity[] {
  try {
    const { urls } = JSON.parse(item.platformData ?? "{}") as { urls?: unknown };
    return Array.isArray(urls) ? (urls as XLinkEntity[]) : [];
  } catch {
    return [];
  }
}

/**
 * Why an imported post can't be the one this job published, or null when everything says it is.
 * What isn't known counts against it: joining the two deletes the imported entry for good.
 */
export function whyNotPublishedByJob(
  post: ContentPost,
  item: ContentItem,
  job: { createdAt: number; payload: PublishJobPayload },
  /** The profile that published, as the publisher reports it and as the job expected it. */
  handles: (string | null | undefined)[]
): string | null {
  // The feed it came from says nothing: a post that names its own author can come in as a mention.
  const xUser = xUserOf(item);
  if (!xUser) {
    return (
      "It isn't known as a post of the connected X user: someone else wrote it, " +
      "or it was imported from an X archive or by an earlier version."
    );
  }
  const names = handles.map(plainHandle).filter((handle) => handle !== null);
  if (names.length === 0) return "The report doesn't say which X user published.";
  const other = names.find((handle) => handle !== xUser);
  if (other) return `It is a post of @${xUser}, and this job publishes as @${other}.`;
  if (post.publishedAt === null) return "Signals doesn't know when it was published.";
  if (post.publishedAt < job.createdAt - CLOCK_ALLOWANCE) {
    return "It was published before this publish job was created.";
  }
  const imported = {
    id: post.platformPostId ?? "",
    text: item.body ?? "",
    entities: { urls: storedLinks(item) },
  };
  return hasSentText(imported, sentByJob(job.payload)) ? null : "Its text isn't the text of this publish job.";
}
