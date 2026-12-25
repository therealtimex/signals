import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { contentActivities } from "@/lib/db/schema";
import type { ContentActivity } from "@/lib/db/types";

/** A look at a published post on its platform. It says nothing about a contact. */
export const POST_CHECK_ACTIVITY = "post_check";

/** The recorded checks of a content item's posts, newest first. */
export function listPostCheckActivities(contentItemId: string): ContentActivity[] {
  return db
    .select()
    .from(contentActivities)
    .where(
      and(
        eq(contentActivities.contentItemId, contentItemId),
        eq(contentActivities.activityType, POST_CHECK_ACTIVITY),
      ),
    )
    .orderBy(desc(contentActivities.occurredAt), sql`${contentActivities}.rowid DESC`)
    .all();
}

export function listContentActivitiesByContentPost(contentPostId: string): ContentActivity[] {
  return db
    .select()
    .from(contentActivities)
    .where(eq(contentActivities.contentPostId, contentPostId))
    .orderBy(desc(contentActivities.occurredAt))
    .all();
}

export function getContentActivityByEngagementId(
  engagementId: string,
): ContentActivity | undefined {
  return db
    .select()
    .from(contentActivities)
    .where(eq(contentActivities.engagementId, engagementId))
    .get();
}
