import type { ContentItem, ContentPost, PlatformAccount } from "@/lib/db/types";
import type { XLinkEntity } from "@/lib/platforms/x/client";
import { hasSentText } from "@/lib/platforms/x/post-compare";
import { plainHandle, sentByJob } from "@/lib/publish/check-published-post";
import type { PublishJobPayload } from "@/lib/publish/types";

/** How far the clocks of X and of this computer may be apart, in seconds. */
const CLOCK_ALLOWANCE = 5 * 60;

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
  account: PlatformAccount,
  /** Every name the job has for the profile that published. */
  handles: (string | null | undefined)[]
): string | null {
  if (item.origin !== "authored" || item.direction !== "outbound") {
    return "Signals didn't import it as one of the connected account's own posts.";
  }
  const own = plainHandle(account.displayName);
  const other = handles.map(plainHandle).find((handle) => handle && handle !== own);
  if (other) return `It is a post of ${account.displayName}, and this job publishes as @${other}.`;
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
