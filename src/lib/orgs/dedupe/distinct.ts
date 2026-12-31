import { and, asc, eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { graphEdges } from "@/lib/db/schema";

/** An edge between two companies that somebody found to be different ones (#747). Its `properties.reason` says why. */
const DISTINCT_EDGE_TYPE = "distinct_from";

const pairKey = (a: string, b: string) => [a, b].sort().join(" ");

function readReason(properties: string | null): string {
  try {
    const { reason } = JSON.parse(properties ?? "{}") as { reason?: unknown };
    return typeof reason === "string" ? reason.trim() : "";
  } catch {
    return "";
  }
}

/** The pairs of companies that are marked as different, with the reason or "", whichever of the two the mark starts from. A reason counts before none, and then the older one. */
export function listDistinctPairs(sharedOnly = false): { find: (a: string, b: string) => string | undefined } {
  const reasons = new Map<string, string>();
  const rows = db
    .select({ srcId: graphEdges.srcId, dstId: graphEdges.dstId, properties: graphEdges.properties })
    .from(graphEdges)
    .where(and(
      eq(graphEdges.edgeType, DISTINCT_EDGE_TYPE), eq(graphEdges.srcType, "org"), eq(graphEdges.dstType, "org"),
      sharedOnly ? eq(graphEdges.scope, "shared") : undefined,
    ))
    .orderBy(asc(graphEdges.createdAt), asc(graphEdges.id))
    .all();
  for (const { srcId, dstId, properties } of rows) {
    const key = pairKey(srcId, dstId);
    reasons.set(key, reasons.get(key) || readReason(properties));
  }
  return { find: (a, b) => reasons.get(pairKey(a, b)) };
}
