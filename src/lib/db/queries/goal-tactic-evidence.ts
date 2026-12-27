import { and, desc, eq, ne, type SQL } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { interactions } from "@/lib/db/schema";
import { isNotProposed } from "@/lib/db/queries/interaction-proposals";
import { SEEN_POST_INTERACTION_TYPE, toSeenPost } from "@/lib/db/queries/seen-posts";
import type {
  GoalInteractionEvidence,
  GoalSeenPostEvidence,
} from "@/lib/personas/goal-tactics";

const GOAL_TACTIC_SEEN_POSTS = 5;
const GOAL_TACTIC_INTERACTIONS = 12;

export type GoalTacticEvidence = {
  seenPosts: GoalSeenPostEvidence[];
  interactions: GoalInteractionEvidence[];
};

/**
 * Recent evidence a relationship tactic may use, newest first. Seen posts and exchanges are read
 * separately, each with its own limit, so many exchanges can't push out the posts (or the reverse).
 */
export function getGoalTacticEvidence(
  contactId: string,
  options: { includeLocalOnly?: boolean } = {},
): GoalTacticEvidence {
  const newest = (type: SQL, limit: number) => db
    .select()
    .from(interactions)
    .where(and(
      eq(interactions.contactId, contactId),
      type,
      isNotProposed(),
      options.includeLocalOnly ? undefined : eq(interactions.scope, "shared"),
    ))
    .orderBy(desc(interactions.occurredAt), desc(interactions.id))
    .limit(limit)
    .all();

  return {
    seenPosts: newest(eq(interactions.interactionType, SEEN_POST_INTERACTION_TYPE), GOAL_TACTIC_SEEN_POSTS)
      .map((row, index) => ({ ref: `sp${index + 1}`, ...toSeenPost(row) })),
    interactions: newest(ne(interactions.interactionType, SEEN_POST_INTERACTION_TYPE), GOAL_TACTIC_INTERACTIONS)
      .map((row) => ({
        interactionType: row.interactionType,
        direction: row.direction,
        occurredAt: row.occurredAt,
        platform: row.platform,
        scope: row.scope,
      })),
  };
}
