import { and, eq, or } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db, type DbRunner } from "@/lib/db/client";
import { graphEdges } from "@/lib/db/schema";
import type { GraphEdge } from "@/lib/db/types";
import { getOwnerContactId } from "@/lib/db/queries/contacts";
import { upsertGraphEdge } from "@/lib/db/queries/graph";

export type RelationshipStage =
  | "stranger"
  | "acquaintance"
  | "warm"
  | "close"
  | "inner_circle";

export type RelationshipProperties = {
  relationshipType?: "professional" | "personal" | "mixed";
  stage?: RelationshipStage;
  lastMeaningfulInteraction?: number | null;
  desiredDirection?: string | null;
  context?: string | null;
};

export type ContactRelationshipDTO = {
  edgeId: string;
  ownerContactId: string;
  contactId: string;
  stage: RelationshipStage | null;
  warmth: number | null;
  notes: string | null;
  relationshipType: RelationshipProperties["relationshipType"] | null;
  lastMeaningfulInteraction: number | null;
  desiredDirection: string | null;
  context: string | null;
};

function parseProperties(raw: string | null): RelationshipProperties {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as RelationshipProperties) : {};
  } catch {
    return {};
  }
}

/**
 * The edges between the owner and this contact, the one from owner to contact first. Signals writes
 * that one; a tool can have written the other direction too, and both describe one relationship.
 */
function findRelationshipEdges(ownerId: string, contactId: string): GraphEdge[] {
  return db
    .select()
    .from(graphEdges)
    .where(
      and(
        eq(graphEdges.edgeType, "relationship"),
        eq(graphEdges.srcType, "contact"),
        eq(graphEdges.dstType, "contact"),
        or(
          and(eq(graphEdges.srcId, ownerId), eq(graphEdges.dstId, contactId)),
          and(eq(graphEdges.srcId, contactId), eq(graphEdges.dstId, ownerId)),
        ),
      ),
    )
    .all()
    .sort((a, b) => Number(b.srcId === ownerId) - Number(a.srcId === ownerId));
}

/** Each field comes from the first edge that has it. */
function toRelationshipDto(ownerContactId: string, contactId: string, edges: GraphEdge[]): ContactRelationshipDTO {
  const props = edges.map((edge) => parseProperties(edge.properties));
  const first = <K extends keyof RelationshipProperties>(key: K) =>
    props.find((entry) => entry[key] != null)?.[key] ?? null;
  return {
    edgeId: edges[0].id,
    ownerContactId,
    contactId,
    stage: first("stage"),
    warmth: edges.find((edge) => edge.weight != null)?.weight ?? null,
    notes: edges.find((edge) => edge.propertiesPrivate != null)?.propertiesPrivate ?? null,
    relationshipType: first("relationshipType"),
    lastMeaningfulInteraction: first("lastMeaningfulInteraction"),
    desiredDirection: first("desiredDirection"),
    context: first("context"),
  };
}

export function getContactRelationship(contactId: string): ContactRelationshipDTO | null {
  const ownerId = getOwnerContactId();
  if (!ownerId || ownerId === contactId) return null;

  const edges = findRelationshipEdges(ownerId, contactId);
  return edges.length > 0 ? toRelationshipDto(ownerId, contactId, edges) : null;
}

/** A field that is left out keeps its value. `null`, or blank text, removes it. */
export type UpsertContactRelationshipInput = {
  contactId: string;
  stage?: RelationshipStage | null;
  warmth?: number | null;
  notes?: string | null;
  relationshipType?: RelationshipProperties["relationshipType"] | null;
  desiredDirection?: string | null;
  context?: string | null;
};

function blankToNull(value: string | null | undefined): string | null | undefined {
  return typeof value === "string" && value.trim() === "" ? null : value;
}

export function upsertContactRelationship(
  input: UpsertContactRelationshipInput,
): ContactRelationshipDTO {
  const ownerId = getOwnerContactId();
  if (!ownerId) {
    throw new Error("Owner contact is not configured");
  }
  if (ownerId === input.contactId) {
    throw new Error("Cannot create a relationship edge with yourself");
  }

  const notes = blankToNull(input.notes);
  const given = Object.entries({
    relationshipType: input.relationshipType,
    stage: input.stage,
    desiredDirection: blankToNull(input.desiredDirection),
    context: blankToNull(input.context),
  }).filter(([, value]) => value !== undefined);

  return db.transaction(
    () => {
      const edges = findRelationshipEdges(ownerId, input.contactId);
      const canonical = edges.find((edge) => edge.srcId === ownerId);

      const properties: Record<string, unknown> = { ...parseProperties(canonical?.properties ?? null) };
      properties.lastMeaningfulInteraction ??= null;
      for (const [key, value] of given) {
        if (value === null) delete properties[key];
        else properties[key] = value;
      }

      upsertGraphEdge({
        srcType: "contact",
        srcId: ownerId,
        dstType: "contact",
        dstId: input.contactId,
        edgeType: "relationship",
        weight: input.warmth,
        properties: JSON.stringify(properties),
        propertiesPrivate: notes,
        scope: "local_only",
        source: "api:relationship",
      });

      // The value just saved is the only one: an older one on the other edge would show again as soon
      // as this one is removed.
      for (const edge of edges) {
        if (edge.id === canonical?.id) continue;
        const rest: Record<string, unknown> = { ...parseProperties(edge.properties) };
        for (const [key] of given) delete rest[key];
        db.update(graphEdges)
          .set({
            ...(given.length > 0 ? { properties: JSON.stringify(rest) } : {}),
            ...(input.warmth !== undefined ? { weight: null } : {}),
            ...(notes !== undefined ? { propertiesPrivate: null } : {}),
            scope: "local_only",
            updatedAt: Math.floor(Date.now() / 1000),
          })
          .where(eq(graphEdges.id, edge.id))
          .run();
      }

      return toRelationshipDto(ownerId, input.contactId, findRelationshipEdges(ownerId, input.contactId));
    },
    { behavior: "immediate" },
  );
}

/** Bump `last_meaningful_interaction` on the owner↔contact relationship edge. */
export function touchRelationshipLastMeaningfulInteraction(
  contactId: string,
  occurredAt: number,
  runner: DbRunner = db,
): void {
  const ownerId = getOwnerContactId();
  if (!ownerId || ownerId === contactId) return;

  const existing = runner
    .select()
    .from(graphEdges)
    .where(
      and(
        eq(graphEdges.edgeType, "relationship"),
        eq(graphEdges.srcType, "contact"),
        eq(graphEdges.dstType, "contact"),
        eq(graphEdges.srcId, ownerId),
        eq(graphEdges.dstId, contactId),
      ),
    )
    .get();

  const props = parseProperties(existing?.properties ?? null);
  if (props.lastMeaningfulInteraction && props.lastMeaningfulInteraction >= occurredAt) {
    return;
  }

  const nextProps: RelationshipProperties = {
    ...props,
    lastMeaningfulInteraction: occurredAt,
  };

  if (existing) {
    runner
      .update(graphEdges)
      .set({
        properties: JSON.stringify(nextProps),
        lastSeenAt: Math.floor(Date.now() / 1000),
        updatedAt: Math.floor(Date.now() / 1000),
      })
      .where(eq(graphEdges.id, existing.id))
      .run();
    return;
  }

  const now = Math.floor(Date.now() / 1000);
  runner
    .insert(graphEdges)
    .values({
      id: nanoid(),
      srcType: "contact",
      srcId: ownerId,
      dstType: "contact",
      dstId: contactId,
      edgeType: "relationship",
      weight: null,
      properties: JSON.stringify(nextProps),
      propertiesPrivate: null,
      scope: "local_only",
      source: "interaction:meaningful",
      firstSeenAt: now,
      lastSeenAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .run();
}
