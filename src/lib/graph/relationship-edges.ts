import { db, sqlite } from "@/lib/db/client";
import { and, eq, or } from "drizzle-orm";
import { graphEdges } from "@/lib/db/schema";
import { markConnectGoalAchieved } from "@/lib/db/queries/connect-goal";
import { getOwnerContactId } from "@/lib/db/queries/contacts";
import { upsertGraphEdge, type UpsertGraphEdgeInput } from "@/lib/db/queries/graph";
import { writeUnlessArchived } from "@/lib/db/write-unless-archived";

/** Pipeline source tags for audience graph edges (surgical delete / re-sync). */
export type AudienceEdgeSource =
  | "sync:x"
  | "import:x_archive"
  | "sync:linkedin"
  | "import:linkedin_csv";

function shouldSkipEdge(ownerId: string, contactId: string): boolean {
  return ownerId === contactId;
}

/** Owner follows contact (`follows`, owner → contact). An archived contact gets no link. */
export function projectOwnerFollowsContact(
  contactId: string,
  source: AudienceEdgeSource,
): void {
  const ownerId = getOwnerContactId();
  if (!ownerId || shouldSkipEdge(ownerId, contactId)) return;

  writeUnlessArchived(contactId, () => upsertGraphEdge({
    srcType: "contact",
    srcId: ownerId,
    dstType: "contact",
    dstId: contactId,
    edgeType: "follows",
    scope: "shared",
    source,
  }));
}

/** Contact follows owner (`follows`, contact → owner). An archived contact gets no link. */
export function projectContactFollowsOwner(
  contactId: string,
  source: AudienceEdgeSource,
): void {
  const ownerId = getOwnerContactId();
  if (!ownerId || shouldSkipEdge(ownerId, contactId)) return;

  writeUnlessArchived(contactId, () => upsertGraphEdge({
    srcType: "contact",
    srcId: contactId,
    dstType: "contact",
    dstId: ownerId,
    edgeType: "follows",
    scope: "shared",
    source,
  }));
}

/** Symmetric contact connection. This writes evidence only; it never changes a goal. */
export function upsertContactConnection(
  firstId: string,
  secondId: string,
  options: Omit<UpsertGraphEdgeInput, "srcType" | "srcId" | "dstType" | "dstId" | "edgeType">
    & { preservePrivate?: boolean } = {},
) {
  const { preservePrivate = false, ...edgeOptions } = options;
  const [srcId, dstId] = firstId < secondId ? [firstId, secondId] : [secondId, firstId];
  const pairCondition = and(
    eq(graphEdges.edgeType, "connected_to"),
    eq(graphEdges.srcType, "contact"), eq(graphEdges.dstType, "contact"),
    or(
      and(eq(graphEdges.srcId, srcId), eq(graphEdges.dstId, dstId)),
      and(eq(graphEdges.srcId, dstId), eq(graphEdges.dstId, srcId)),
    ),
  );
  const write = () => {
    // Old rows may point the other way. A scope-less retry must not make that private
    // relationship visible. Imports/sync also keep the existing private row in place.
    const privateEdge = edgeOptions.scope === undefined || preservePrivate
      ? db.select({ srcId: graphEdges.srcId, dstId: graphEdges.dstId })
        .from(graphEdges).where(and(pairCondition, eq(graphEdges.scope, "local_only"))).get()
      : undefined;
    const keptPrivateRow = preservePrivate ? privateEdge : undefined;
    // Explicit narrowing covers every stored orientation without deleting legacy evidence.
    if (edgeOptions.scope === "local_only") {
      db.update(graphEdges).set({ scope: "local_only", updatedAt: Math.floor(Date.now() / 1000) })
        .where(pairCondition).run();
    }
    return upsertGraphEdge({
      ...edgeOptions,
      srcType: "contact", srcId: keptPrivateRow?.srcId ?? srcId,
      dstType: "contact", dstId: keptPrivateRow?.dstId ?? dstId, edgeType: "connected_to",
      scope: privateEdge ? "local_only" : edgeOptions.scope,
      // A connection that this call makes private was shared before, so its values are stored.
      keepPrivate: privateEdge ? edgeOptions.keepPrivate : undefined,
    });
  };
  return sqlite.inTransaction ? write() : db.transaction(() => write());
}

/**
 * First-degree import/sync signal: default shared, retain private pairs, achieve connect goal. An
 * archived contact gets no link, and its goal stays as it is, except with `evenIfArchived`.
 */
export function projectOwnerConnectedTo(
  contactId: string,
  source: AudienceEdgeSource,
  scope: "shared" | "local_only" = "shared",
  { evenIfArchived = false } = {},
) {
  const ownerId = getOwnerContactId();
  if (!ownerId || shouldSkipEdge(ownerId, contactId)) return;

  // A 1st-degree connection seen by an existing signal (LinkedIn import or sync) achieves a
  // `connect` goal (#593), in the same transaction as the edge. A caller already inside one
  // (better-sqlite3 can't nest BEGIN) gets both writes in its own.
  const write = () => {
    const edge = upsertContactConnection(ownerId, contactId, { scope, source, preservePrivate: true });
    markConnectGoalAchieved(contactId, edge.lastSeenAt);
    return edge;
  };
  if (!evenIfArchived) return writeUnlessArchived(contactId, write);
  return sqlite.inTransaction ? write() : db.transaction(() => write());
}

/** X archive follower / following flags → owner-adjacent `follows` edges. */
export function projectXArchiveRelationships(
  contactId: string,
  flags: { follower: boolean; following: boolean },
): void {
  if (flags.following) {
    projectOwnerFollowsContact(contactId, "import:x_archive");
  }
  if (flags.follower) {
    projectContactFollowsOwner(contactId, "import:x_archive");
  }
}
