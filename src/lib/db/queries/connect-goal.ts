/**
 * The LinkedIn `connect` relationship goal (#593). It is achieved when the connection is logged
 * (`log_interaction` `connection_accepted`) or seen: an existing signal writes the owner↔contact
 * `connected_to` edge (LinkedIn Connections import, LinkedIn sync). Both paths call
 * `markConnectGoalAchieved` inside the transaction that writes the record proving it: the logged
 * interaction passes its transaction's runner, and the edge projection calls it with the default
 * connection inside its own transaction (or its caller's), so the goal moves with the record.
 */

import { and, between, eq, gte, isNull, lte, ne, or } from "drizzle-orm";
import { db, type DbRunner } from "@/lib/db/client";
import { contacts, graphEdges, interactions } from "@/lib/db/schema";
import { isNotPrivateConnectionWithArchived } from "@/lib/db/private-owner-connection";
import { getOwnerContactId } from "@/lib/db/queries/contacts";
import { achieveSinglePersonGoals } from "@/lib/db/queries/goals";
import { isNotProposed } from "@/lib/db/queries/interaction-proposals";

/**
 * Move a contact's `connect` goal to achieved. Any other goal, or one already achieved, is left alone.
 * When it does achieve it, an active goal linked to this contact alone is achieved in the same write
 * (#620, `achieveSinglePersonGoals`).
 *
 * `at` is the time stored with the record that proves it. The goal gets the same one, however long a
 * write had to wait for the database: `isConnectGoalFromPrivateRecord` compares the two.
 */
export function markConnectGoalAchieved(contactId: string, at: number, runner: DbRunner = db): boolean {
  const result = runner
    .update(contacts)
    .set({ relationshipGoalStatus: "achieved", relationshipGoalUpdatedAt: at, updatedAt: at })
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
 * connection. `sharedOnly` leaves out an edge that is private to this workspace, and with an archived
 * contact a private one is left out, too, except with `evenIfArchived`.
 */
export function findOwnerConnection(
  contactId: string,
  options: { sharedOnly?: boolean; evenIfArchived?: boolean } = {},
): { source: string | null; scope: string } | null {
  const ownerId = getOwnerContactId();
  if (!ownerId || ownerId === contactId) return null;
  const notWithArchived = options.evenIfArchived ? undefined : isNotPrivateConnectionWithArchived();
  const edge = db
    .select({ source: graphEdges.source, scope: graphEdges.scope })
    .from(graphEdges)
    .where(and(isOwnerConnection(ownerId, contactId), options.sharedOnly ? eq(graphEdges.scope, "shared") : notWithArchived))
    .get();
  return edge ?? null;
}

/** Up to 0.2.45 the goal took its own time right after the record, so it can be one second later. */
const OLDER_WRITE_SECONDS = 1;

/**
 * Whether a private record achieved the contact's `connect` goal, as far as the stored times tell.
 * The goal's own date is from the write that achieved it: that of the private entry, or one between
 * the first and the last time that the private connection was seen. A goal that a person or an agent
 * marked at another time stands by itself, as does one without a date: no record wrote that.
 *
 * A mark by hand can't always be told apart, and then the goal counts as achieved by the private record:
 * - `achieved` sent again after the private record: the status is the same, so its date stays.
 * - marked in the same second in which a private entry is stored, or in the one after it.
 * - marked after a private connection was first seen, when an import or sync saw it again later.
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
      between(interactions.createdAt, at - OLDER_WRITE_SECONDS, at),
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
      lte(graphEdges.firstSeenAt, at),
      gte(graphEdges.lastSeenAt, at - OLDER_WRITE_SECONDS),
    ))
    .get() !== undefined;
}
