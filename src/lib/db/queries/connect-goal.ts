/**
 * The LinkedIn `connect` relationship goal (#593). It is achieved when the connection is logged
 * (`log_interaction` `connection_accepted`) or seen: an existing signal writes the owner↔contact
 * `connected_to` edge (LinkedIn Connections import, LinkedIn sync). Both paths call
 * `markConnectGoalAchieved` inside the transaction that writes the record proving it: the logged
 * interaction passes its transaction's runner, and the edge projection calls it with the default
 * connection inside its own transaction (or its caller's), so the goal moves with the record.
 */

import { and, eq, isNull, ne, or } from "drizzle-orm";
import { db, type DbRunner } from "@/lib/db/client";
import { contacts, graphEdges } from "@/lib/db/schema";
import { getOwnerContactId } from "@/lib/db/queries/contacts";
import { achieveSinglePersonGoals } from "@/lib/db/queries/goals";

/**
 * Move a contact's `connect` goal to achieved. Any other goal, or one already achieved, is left alone.
 * When it does achieve it, an active goal linked to this contact alone is achieved in the same write
 * (#620, `achieveSinglePersonGoals`).
 */
export function markConnectGoalAchieved(contactId: string, runner: DbRunner = db): boolean {
  const now = Math.floor(Date.now() / 1000);
  const result = runner
    .update(contacts)
    .set({ relationshipGoalStatus: "achieved", relationshipGoalUpdatedAt: now, updatedAt: now })
    .where(
      and(
        eq(contacts.id, contactId),
        eq(contacts.relationshipGoal, "connect"),
        or(isNull(contacts.relationshipGoalStatus), ne(contacts.relationshipGoalStatus, "achieved")),
      ),
    )
    .run();
  if (result.changes === 0) return false;
  achieveSinglePersonGoals(contactId, runner);
  return true;
}

/**
 * The source of the owner↔contact `connected_to` edge, or null when no signal shows a 1st-degree
 * connection. `sharedOnly` leaves out an edge that is private to this workspace.
 */
export function findOwnerConnection(
  contactId: string,
  options: { sharedOnly?: boolean } = {},
): { source: string | null; scope: string } | null {
  const ownerId = getOwnerContactId();
  if (!ownerId || ownerId === contactId) return null;
  const edge = db
    .select({ source: graphEdges.source, scope: graphEdges.scope })
    .from(graphEdges)
    .where(
      and(
        eq(graphEdges.edgeType, "connected_to"),
        eq(graphEdges.srcType, "contact"),
        eq(graphEdges.dstType, "contact"),
        options.sharedOnly ? eq(graphEdges.scope, "shared") : undefined,
        or(
          and(eq(graphEdges.srcId, ownerId), eq(graphEdges.dstId, contactId)),
          and(eq(graphEdges.srcId, contactId), eq(graphEdges.dstId, ownerId)),
        ),
      ),
    )
    .get();
  return edge ?? null;
}
