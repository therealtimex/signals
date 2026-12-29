import { and, eq, not, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { graphEdges } from "@/lib/db/schema";
import type { GraphEdge } from "@/lib/db/types";

type Edge = Pick<GraphEdge, "edgeType" | "scope" | "srcType" | "dstType">;

/**
 * Archiving a contact removes its links, except a private connection with a person. Whether that is the
 * owner doesn't matter, because somebody else can be marked as the owner later.
 */
export function isPrivateConnection({ edgeType, scope, srcType, dstType }: Edge): boolean {
  return edgeType === "connected_to" && scope === "local_only" && srcType === "contact" && dstType === "contact";
}

/**
 * For readers of links that take no other notice of archived contacts: leaves out a private connection
 * with one, by the rule of `isContactArchived`. `askedFor` is the contact whose links are read: an
 * archived contact shows its own.
 */
export function isNotPrivateConnectionWithArchived(askedFor = ""): SQL {
  return sql`NOT (${graphEdges.edgeType} = 'connected_to' AND ${graphEdges.scope} = 'local_only' AND EXISTS (
    SELECT 1 FROM contacts AS c WHERE c.id IN (${graphEdges.srcId}, ${graphEdges.dstId}) AND c.id <> ${askedFor}
    AND CASE WHEN json_valid(c.metadata) THEN json_extract(c.metadata, '$.archived') = 1
      AND json_type(c.metadata, '$.archived') <> 'true' END))`;
}

/** The IDs of the private connections that a contact kept when it was archived. */
export function listKeptConnections(contactId: string): string[] {
  return db.select().from(graphEdges)
    .where(and(not(isNotPrivateConnectionWithArchived()), or(eq(graphEdges.srcId, contactId), eq(graphEdges.dstId, contactId))))
    .all().flatMap((edge) => (isPrivateConnection(edge) ? [edge.id] : []));
}
