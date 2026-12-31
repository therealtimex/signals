import { and, eq, or, SQL } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import { isNotPrivateConnectionWithArchived } from "@/lib/db/private-owner-connection";
import {
  contacts,
  contentItems,
  contactIdentities,
  events,
  goals,
  graphEdges,
  interactions,
  launches,
  niches,
  orgIdentities,
  orgs,
  variants,
  workflowRuns,
} from "@/lib/db/schema";
import { fillPrivateEntry } from "@/lib/db/queries/private-entries";
import type { GraphEdge, GraphNodeType } from "@/lib/db/types";

const LOCAL_ONLY_EDGE_TYPES = new Set(["relationship"]);

export type SerializedGraphEdge = Omit<GraphEdge, "propertiesPrivate"> & {
  propertiesPrivate?: string | null;
};

export type UpsertGraphEdgeInput = {
  srcType: GraphNodeType;
  srcId: string;
  dstType: GraphNodeType;
  dstId: string;
  edgeType: string;
  /** On an existing edge, these three keep their value when left out, and `null` empties them. */
  weight?: number | null;
  properties?: string | null;
  propertiesPrivate?: string | null;
  scope?: "shared" | "local_only";
  /**
   * For a caller who isn't shown private edges: a private edge stays private and only gets empty
   * values filled. The names of the sent values that were left as they were are added to the list.
   */
  keepPrivate?: string[];
  /** With `keepPrivate`: the edge is private with one of its ends, so its values are kept whatever scope it has. */
  hasPrivateEnd?: boolean;
  source?: string | null;
  /** Backfills preserve the writer of an existing edge and leave identical rows untouched. */
  backfill?: boolean;
};

export type GraphQueryOptions = {
  includeLocalOnly?: boolean;
  edgeTypes?: string[];
  direction?: "outgoing" | "incoming" | "both";
};

function nowUnix(): number {
  return Math.floor(Date.now() / 1000);
}

/** Conservative default scope by edge type (ADR-022-2). */
export function defaultScopeForEdgeType(edgeType: string): "shared" | "local_only" {
  return LOCAL_ONLY_EDGE_TYPES.has(edgeType) ? "local_only" : "shared";
}

/**
 * An edge that describes a personal relationship: once private, no write makes it shared. For other
 * edge types the scope is the writer's, except with `keepPrivate`.
 */
function nextEdgeScope(stored: GraphEdge["scope"], input: UpsertGraphEdgeInput) {
  const staysPrivate = LOCAL_ONLY_EDGE_TYPES.has(input.edgeType) || input.keepPrivate !== undefined;
  return stored === "local_only" && staysPrivate ? stored : (input.scope ?? stored);
}

/** The values to write on a stored edge: all that were sent, or with `keepPrivate` those that fill a gap. */
function keepPrivateValues(
  stored: GraphEdge,
  { weight, properties, propertiesPrivate, source, keepPrivate, hasPrivateEnd }: UpsertGraphEdgeInput,
): Partial<Pick<UpsertGraphEdgeInput, "weight" | "properties" | "propertiesPrivate" | "source">> {
  const sent = { weight, properties, propertiesPrivate, source };
  if (!keepPrivate || (stored.scope !== "local_only" && !hasPrivateEnd)) return sent;
  const { fields, kept } = fillPrivateEntry<GraphEdge>(stored, sent);
  keepPrivate.push(...kept);
  return fields;
}

function hasPrivateReverse(input: UpsertGraphEdgeInput): boolean {
  if (!LOCAL_ONLY_EDGE_TYPES.has(input.edgeType)) return false;
  return Boolean(
    db
      .select({ id: graphEdges.id })
      .from(graphEdges)
      .where(
        and(
          eq(graphEdges.edgeType, input.edgeType),
          eq(graphEdges.srcType, input.dstType),
          eq(graphEdges.srcId, input.dstId),
          eq(graphEdges.dstType, input.srcType),
          eq(graphEdges.dstId, input.srcId),
          eq(graphEdges.scope, "local_only"),
        ),
      )
      .get(),
  );
}

/** Strip private fields unless explicitly requested. */
export function serializeGraphEdge(
  edge: GraphEdge,
  opts?: { includeLocalOnly?: boolean },
): SerializedGraphEdge {
  const { propertiesPrivate, ...rest } = edge;
  if (opts?.includeLocalOnly) {
    return { ...rest, propertiesPrivate };
  }
  return rest;
}

function scopeCondition(includeLocalOnly?: boolean): SQL | undefined {
  if (includeLocalOnly) return undefined;
  return eq(graphEdges.scope, "shared");
}

function nodeTable(type: GraphNodeType) {
  switch (type) {
    case "contact":
      return contacts;
    case "org":
      return orgs;
    case "niche":
      return niches;
    case "launch":
      return launches;
    case "variant":
      return variants;
    case "content":
      return contentItems;
    case "goal":
      return goals;
    case "workflow_run":
      return workflowRuns;
    case "platform_identity":
      return contactIdentities;
    case "org_identity":
      return orgIdentities;
    case "interaction":
      return interactions;
    case "event":
      // Without this case `nodeExists` is false for every event, and the boot integrity repair
      // deletes each event edge as a missing endpoint.
      return events;
    default:
      return null;
  }
}

/** Validate polymorphic edge endpoints exist in their typed tables. */
export function nodeExists(type: GraphNodeType, id: string): boolean {
  const table = nodeTable(type);
  if (!table) return false;
  const row = db.select({ id: table.id }).from(table).where(eq(table.id, id)).get();
  return Boolean(row);
}

export function validateEdgeEndpoints(
  srcType: GraphNodeType,
  srcId: string,
  dstType: GraphNodeType,
  dstId: string,
): void {
  if (!nodeExists(srcType, srcId)) {
    throw new Error(`Graph edge source not found: ${srcType}:${srcId}`);
  }
  if (!nodeExists(dstType, dstId)) {
    throw new Error(`Graph edge destination not found: ${dstType}:${dstId}`);
  }
}

/**
 * Upsert by natural key (edge_type + src + dst). A conflict bumps last_seen_at, except for a
 * `backfill` write that would change nothing: that leaves the stored row alone.
 */
export function upsertGraphEdge(input: UpsertGraphEdgeInput): GraphEdge {
  validateEdgeEndpoints(input.srcType, input.srcId, input.dstType, input.dstId);

  const now = nowUnix();

  const existing = db
    .select()
    .from(graphEdges)
    .where(
      and(
        eq(graphEdges.edgeType, input.edgeType),
        eq(graphEdges.srcType, input.srcType),
        eq(graphEdges.srcId, input.srcId),
        eq(graphEdges.dstType, input.dstType),
        eq(graphEdges.dstId, input.dstId),
      ),
    )
    .get();

  if (existing) {
    const nextValues = keepPrivateValues(existing, input);
    const weight = nextValues.weight === undefined ? existing.weight : nextValues.weight;
    const properties = nextValues.properties === undefined ? existing.properties : nextValues.properties;
    const propertiesPrivate =
      nextValues.propertiesPrivate === undefined ? existing.propertiesPrivate : nextValues.propertiesPrivate;
    const nextScope = nextEdgeScope(existing.scope, input);
    const source = input.backfill ? existing.source : (nextValues.source ?? existing.source);
    if (input.backfill && weight === existing.weight && properties === existing.properties &&
        propertiesPrivate === existing.propertiesPrivate && nextScope === existing.scope) return existing;
    db.update(graphEdges)
      .set({
        weight,
        properties,
        propertiesPrivate,
        scope: nextScope,
        source,
        lastSeenAt: now,
        updatedAt: now,
      })
      .where(eq(graphEdges.id, existing.id))
      .run();
    return db.select().from(graphEdges).where(eq(graphEdges.id, existing.id)).get()!;
  }

  // A relationship is one, whichever of its two ends the edge starts at.
  const scope = hasPrivateReverse(input) ? "local_only" : (input.scope ?? defaultScopeForEdgeType(input.edgeType));
  const id = nanoid();
  db.insert(graphEdges)
    .values({
      id,
      srcType: input.srcType,
      srcId: input.srcId,
      dstType: input.dstType,
      dstId: input.dstId,
      edgeType: input.edgeType,
      weight: input.weight ?? null,
      properties: input.properties ?? "{}",
      propertiesPrivate: input.propertiesPrivate ?? null,
      scope,
      source: input.source ?? null,
      firstSeenAt: now,
      lastSeenAt: now,
    })
    .run();

  return db.select().from(graphEdges).where(eq(graphEdges.id, id)).get()!;
}

/** Query edges touching a node (1-hop). */
export function getNeighbors(
  nodeType: GraphNodeType,
  nodeId: string,
  opts?: GraphQueryOptions,
): SerializedGraphEdge[] {
  const conditions: SQL[] = [isNotPrivateConnectionWithArchived(nodeId)];
  const scope = scopeCondition(opts?.includeLocalOnly);
  if (scope) conditions.push(scope);

  if (opts?.edgeTypes?.length) {
    const typeFilters = opts.edgeTypes.map((edgeType) => eq(graphEdges.edgeType, edgeType));
    conditions.push(or(...typeFilters)!);
  }

  const direction = opts?.direction ?? "both";
  const rows: GraphEdge[] = [];

  if (direction === "outgoing" || direction === "both") {
    rows.push(
      ...db
        .select()
        .from(graphEdges)
        .where(
          and(
            eq(graphEdges.srcType, nodeType),
            eq(graphEdges.srcId, nodeId),
            ...(conditions.length ? [and(...conditions)] : []),
          ),
        )
        .all(),
    );
  }

  if (direction === "incoming" || direction === "both") {
    rows.push(
      ...db
        .select()
        .from(graphEdges)
        .where(
          and(
            eq(graphEdges.dstType, nodeType),
            eq(graphEdges.dstId, nodeId),
            ...(conditions.length ? [and(...conditions)] : []),
          ),
        )
        .all(),
    );
  }

  const seen = new Set<string>();
  return rows
    .filter((edge) => {
      if (seen.has(edge.id)) return false;
      seen.add(edge.id);
      return true;
    })
    .map((edge) => serializeGraphEdge(edge, { includeLocalOnly: opts?.includeLocalOnly }));
}

/**
 * Filter physical edge rows by endpoint and optional edge types with privacy defaults.
 * A contact-pair filter containing connected_to returns every stored orientation that
 * passes the scope filter, including both rows when canonical and legacy reverse coexist.
 * It does not promise one row per relationship; other edge types keep literal endpoints.
 */
export function queryGraphEdges(params: {
  srcType?: GraphNodeType;
  srcId?: string;
  dstType?: GraphNodeType;
  dstId?: string;
  edgeTypes?: string[];
  includeLocalOnly?: boolean;
}): SerializedGraphEdge[] {
  const conditions: SQL[] = [];
  const scope = scopeCondition(params.includeLocalOnly);
  if (scope) conditions.push(scope);

  if (params.srcType) conditions.push(eq(graphEdges.srcType, params.srcType));
  if (params.dstType) conditions.push(eq(graphEdges.dstType, params.dstType));
  if (params.srcId && params.dstId && params.edgeTypes?.includes("connected_to")) {
    // A connection pair is symmetric, including legacy rows stored in reverse. Other
    // edge types keep literal endpoints, as do node queries' explicit direction filters.
    conditions.push(or(
      and(eq(graphEdges.srcId, params.srcId), eq(graphEdges.dstId, params.dstId)),
      and(
        eq(graphEdges.edgeType, "connected_to"),
        eq(graphEdges.srcType, "contact"), eq(graphEdges.dstType, "contact"),
        eq(graphEdges.srcId, params.dstId), eq(graphEdges.dstId, params.srcId),
      ),
    )!);
  } else {
    if (params.srcId) conditions.push(eq(graphEdges.srcId, params.srcId));
    if (params.dstId) conditions.push(eq(graphEdges.dstId, params.dstId));
  }

  if (params.edgeTypes?.length) {
    const typeFilters = params.edgeTypes.map((edgeType) => eq(graphEdges.edgeType, edgeType));
    conditions.push(or(...typeFilters)!);
  }

  const rows = db
    .select()
    .from(graphEdges)
    .where(conditions.length ? and(...conditions) : undefined)
    .all();

  return rows.map((edge) =>
    serializeGraphEdge(edge, { includeLocalOnly: params.includeLocalOnly }),
  );
}
