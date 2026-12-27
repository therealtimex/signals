/**
 * Posts the agent saw on a contact (#593 decision 2): the URL, an excerpt of at most
 * SEEN_POST_EXCERPT_MAX characters, and when it was seen. Stored in the existing interactions
 * model as `post_seen`, private (`local_only`) by default.
 *
 * `post_seen` is deliberately not in INTERACTION_TYPES: `log_interaction` and the timeline
 * composer can't create one without its URL. A seen post isn't an exchange with the contact,
 * so it doesn't move the contact's last-interaction time.
 */

import { and, eq, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import { interactions } from "@/lib/db/schema";
import type { Interaction } from "@/lib/db/types";
import { platformFromPlatformUrl } from "@/lib/platforms/content-platform";

export const SEEN_POST_INTERACTION_TYPE = "post_seen" as const;
export const SEEN_POST_EXCERPT_MAX = 500;

export type SeenPost = {
  id: string;
  contactId: string;
  url: string;
  excerpt: string;
  seenAt: number;
  scope: "shared" | "local_only";
  platform: string | null;
};

export type LogSeenPostInput = {
  contactId: string;
  url: string;
  excerpt: string;
  seenAt?: number;
  scope?: "shared" | "local_only";
  source?: string;
};

/** Cap at `max` characters, cutting at the last word boundary and marking the cut with an ellipsis. */
export function capExcerpt(text: string, max = SEEN_POST_EXCERPT_MAX): { excerpt: string; truncated: boolean } {
  const clean = text.trim().replace(/\s+/g, " ");
  if (clean.length <= max) return { excerpt: clean, truncated: false };
  let head = clean.slice(0, max - 1);
  // A cut between the two halves of a surrogate pair (an emoji) would store half of it.
  if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
  const boundary = head.lastIndexOf(" ");
  return { excerpt: `${(boundary > max / 2 ? head.slice(0, boundary) : head).trimEnd()}…`, truncated: true };
}

export function toSeenPost(row: Interaction): SeenPost {
  const metadata = JSON.parse(row.metadata || "{}") as { url?: unknown };
  const url = typeof metadata.url === "string" ? metadata.url : "";
  return {
    id: row.id,
    contactId: row.contactId,
    url,
    excerpt: row.summary ?? "",
    seenAt: row.occurredAt,
    scope: row.scope === "shared" ? "shared" : "local_only",
    // Signals stored short links without a platform before #817; the address still tells it.
    platform: row.platform ?? platformFromPlatformUrl(url),
  };
}

function findSeenPost(contactId: string, url: string): Interaction | undefined {
  return db
    .select()
    .from(interactions)
    .where(
      and(
        eq(interactions.contactId, contactId),
        eq(interactions.interactionType, SEEN_POST_INTERACTION_TYPE),
        sql`json_extract(${interactions.metadata}, '$.url') = ${url}`,
      ),
    )
    .get();
}

/** Record a seen post once per contact and URL; a repeat returns the first record unchanged. */
export function logSeenPost(input: LogSeenPostInput): { seenPost: SeenPost; created: boolean; excerptTruncated: boolean } {
  const existing = findSeenPost(input.contactId, input.url);
  if (existing) return { seenPost: toSeenPost(existing), created: false, excerptTruncated: false };

  const { excerpt, truncated } = capExcerpt(input.excerpt);
  const id = nanoid();
  db.insert(interactions)
    .values({
      id,
      contactId: input.contactId,
      interactionType: SEEN_POST_INTERACTION_TYPE,
      direction: null,
      summary: excerpt,
      isMeaningful: false,
      occurredAt: input.seenAt ?? Math.floor(Date.now() / 1000),
      scope: input.scope ?? "local_only",
      source: input.source ?? "agent",
      platform: platformFromPlatformUrl(input.url),
      metadata: JSON.stringify(truncated ? { url: input.url, excerptTruncated: true } : { url: input.url }),
    })
    .run();
  const row = db.select().from(interactions).where(eq(interactions.id, id)).get()!;
  return { seenPost: toSeenPost(row), created: true, excerptTruncated: truncated };
}
