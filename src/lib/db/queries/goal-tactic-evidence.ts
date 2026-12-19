import { and, desc, eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { interactions } from "@/lib/db/schema";
import { SEEN_POST_INTERACTION_TYPE, toSeenPost } from "@/lib/db/queries/seen-posts";
import type {
  GoalInteractionEvidence,
  GoalSeenPostEvidence,
} from "@/lib/personas/goal-tactics";

const GOAL_TACTIC_EVIDENCE_ROWS = 30;
const GOAL_TACTIC_SEEN_POSTS = 5;
const GOAL_TACTIC_INTERACTIONS = 12;

export type GoalTacticEvidence = {
  seenPosts: GoalSeenPostEvidence[];
  interactions: GoalInteractionEvidence[];
};

/** Recent evidence a relationship tactic may use, newest first. Seen posts are split from exchanges. */
export function getGoalTacticEvidence(
  contactId: string,
  options: { includeLocalOnly?: boolean } = {},
): GoalTacticEvidence {
  const rows = db
    .select()
    .from(interactions)
    .where(and(
      eq(interactions.contactId, contactId),
      options.includeLocalOnly ? undefined : eq(interactions.scope, "shared"),
    ))
    .orderBy(desc(interactions.occurredAt), desc(interactions.id))
    .limit(GOAL_TACTIC_EVIDENCE_ROWS)
    .all();

  const seenPosts = rows
    .filter((row) =>
      row.interactionType === SEEN_POST_INTERACTION_TYPE
      && (options.includeLocalOnly || row.scope === "shared"),
    )
    .slice(0, GOAL_TACTIC_SEEN_POSTS)
    .map((row, index) => ({ ref: `sp${index + 1}`, ...toSeenPost(row) }));
  const exchanges = rows
    .filter((row) =>
      row.interactionType !== SEEN_POST_INTERACTION_TYPE
      && (options.includeLocalOnly || row.scope === "shared"),
    )
    .slice(0, GOAL_TACTIC_INTERACTIONS)
    .map((row) => ({
      interactionType: row.interactionType,
      direction: row.direction,
      occurredAt: row.occurredAt,
      platform: row.platform,
      scope: row.scope,
    }));

  return { seenPosts, interactions: exchanges };
}
