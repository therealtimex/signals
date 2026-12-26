/**
 * The LinkedIn `connect` relationship goal (#593). It is achieved when the connection is logged
 * (`log_interaction` `connection_accepted`) or seen: an existing signal writes the owner↔contact
 * `connected_to` edge (LinkedIn Connections import, LinkedIn sync). Both paths call
 * `markConnectGoalAchieved` inside the transaction that writes the record proving it: the logged
 * interaction passes its transaction's runner, and the edge projection calls it with the default
 * connection inside its own transaction (or its caller's), so the goal moves with the record.
 */

import { and, eq, gte, isNull, lte, ne, or, sql } from "drizzle-orm";
import { db, type DbRunner } from "@/lib/db/client";
import { contacts, graphEdges, interactions } from "@/lib/db/schema";
import { getOwnerContactId } from "@/lib/db/queries/contacts";
import { achieveSinglePersonGoals } from "@/lib/db/queries/goals";
import { isNotProposed } from "@/lib/db/queries/interaction-proposals";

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

function isOwnerConnection(ownerId: string, contactId: string) {
  return and(
    eq(graphEdges.edgeType, "connected_to"),
    eq(graphEdges.srcType, "contact"),
    eq(graphEdges.dstType, "contact"),
    or(
      and(eq(graphEdges.srcId, ownerId), eq(graphEdges.dstId, contactId)),
      and(eq(graphEdges.srcId, contactId), eq(graphEdges.dstId, ownerId)),
    ),
  );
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
    .where(and(isOwnerConnection(ownerId, contactId), options.sharedOnly ? eq(graphEdges.scope, "shared") : undefined))
    .get();
  return edge ?? null;
}

/** An entry or a connection and the goal that it achieves are written together, at most a second apart. */
const SAME_WRITE_SECONDS = 2;

/**
 * Whether a private record achieved the contact's `connect` goal, as far as the stored times tell.
 * The goal's own date is from the write that achieved it: that of the private entry, or one between
 * the first and the last time that the private connection was seen. A goal that a person or an agent
 * marked at another time stands by itself, as does one without a date: no record wrote that.
 *
 * One case can't be told apart: a goal marked by hand after a private connection was first seen, when
 * an import or sync saw that connection again later. It counts as achieved by the private record.
 */
export function isConnectGoalFromPrivateRecord(
  contact: { id: string; relationshipGoalUpdatedAt: number | null },
  runner: DbRunner = db,
): boolean {
  const at = contact.relationshipGoalUpdatedAt;
  if (at === null) return false;
  const entry = runner
    .select({ id: interactions.id })
    .from(interactions)
    .where(and(
      eq(interactions.contactId, contact.id),
      eq(interactions.scope, "local_only"),
      eq(interactions.interactionType, "connection_accepted"),
      isNotProposed(),
      sql`abs(${interactions.createdAt} - ${at}) <= ${SAME_WRITE_SECONDS}`,
    ))
    .get();
  if (entry) return true;
  const ownerId = getOwnerContactId();
  if (!ownerId || ownerId === contact.id) return false;
  return runner
    .select({ id: graphEdges.id })
    .from(graphEdges)
    .where(and(
      isOwnerConnection(ownerId, contact.id),
      eq(graphEdges.scope, "local_only"),
      lte(graphEdges.firstSeenAt, at + SAME_WRITE_SECONDS),
      gte(graphEdges.lastSeenAt, at - SAME_WRITE_SECONDS),
    ))
    .get() !== undefined;
}
