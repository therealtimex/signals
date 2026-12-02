import { stripSeenPostCitations } from "@/lib/persona/citations";
import { and, eq } from "drizzle-orm";
import { nicheSlugFromName } from "@/lib/db/niche-slug";
import { db } from "@/lib/db/client";
import { graphEdges, niches } from "@/lib/db/schema";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import { ensureNicheByName, getNicheBySlug } from "@/lib/db/queries/niches";
import type { ContactPersona } from "@/lib/db/types";

export const PERSONA_INTEREST_BACKFILL_SOURCE = "backfill:persona-interests";

/** True when an existing edge was written by the same projection caller/family and may be updated. */
export function isProjectionOwnedEdgeSource(
  edgeSource: string | null | undefined,
  callerSource: string,
): boolean {
  if (edgeSource == null) return false;
  if (edgeSource === callerSource) return true;
  if (callerSource.startsWith("persona:") && edgeSource.startsWith("persona:")) return true;
  if (
    callerSource === PERSONA_INTEREST_BACKFILL_SOURCE &&
    edgeSource === PERSONA_INTEREST_BACKFILL_SOURCE
  ) {
    return true;
  }
  return false;
}

export function shouldPreserveIndependentEdgeSource(
  edgeSource: string | null | undefined,
  callerSource: string,
): boolean {
  return !isProjectionOwnedEdgeSource(edgeSource, callerSource);
}

function existingBelongsToNicheEdge(contactId: string, nicheId: string) {
  return db
    .select({ source: graphEdges.source })
    .from(graphEdges)
    .where(
      and(
        eq(graphEdges.edgeType, "belongs_to_niche"),
        eq(graphEdges.srcType, "contact"),
        eq(graphEdges.srcId, contactId),
        eq(graphEdges.dstType, "niche"),
        eq(graphEdges.dstId, nicheId),
      ),
    )
    .get();
}

/**
 * A local_only niche a persona projection created (#593) may follow a shared persona back to
 * shared only when this contact held it through such a projection, and no other contact holds it
 * privately: niches are global by slug, so another contact's private niche would otherwise go
 * shared with it (#610 review).
 */
function mayPromotePrivateNiche(
  niche: { id: string; source: string | null },
  contactId: string,
  source: string,
): boolean {
  if (!isProjectionOwnedEdgeSource(niche.source, source)) return false;
  const edges = db
    .select({ srcType: graphEdges.srcType, srcId: graphEdges.srcId, scope: graphEdges.scope, source: graphEdges.source })
    .from(graphEdges)
    .where(
      and(
        eq(graphEdges.edgeType, "belongs_to_niche"),
        eq(graphEdges.dstType, "niche"),
        eq(graphEdges.dstId, niche.id),
      ),
    )
    .all();
  const isThisContact = (edge: { srcType: string; srcId: string }) => edge.srcType === "contact" && edge.srcId === contactId;
  const heldHere = edges.some((edge) => isThisContact(edge) && isProjectionOwnedEdgeSource(edge.source, source));
  const heldPrivatelyElsewhere = edges.some((edge) => !isThisContact(edge) && edge.scope === "local_only");
  return heldHere && !heldPrivatelyElsewhere;
}

/** Project persona interests into niche membership edges (additive only; inherits persona scope). */
export function projectPersonaInterestsToNiches(
  persona: ContactPersona,
  source: string,
): { edgesUpserted: number; nichesCreated: number } {
  const scope = persona.scope === "local_only" ? "local_only" : "shared";
  let interests: string[] = [];
  try {
    interests = JSON.parse(persona.interests ?? "[]") as string[];
  } catch {
    return { edgesUpserted: 0, nichesCreated: 0 };
  }

  let edgesUpserted = 0;
  let nichesCreated = 0;
  for (const interest of interests) {
    if (!interest || typeof interest !== "string") continue;
    // A seen-post citation (#593) is provenance, never part of a niche's name.
    const trimmed = stripSeenPostCitations(interest);
    if (!trimmed) continue;

    const slug = nicheSlugFromName(trimmed);
    if (!slug) continue;

    const existed = Boolean(getNicheBySlug(slug));
    let niche = ensureNicheByName(trimmed, {
      source,
      nicheType: "interest",
      scope,
    });
    if (!existed) nichesCreated++;
    // A niche an earlier private persona of this contact created (#593) follows a shared persona
    // back to shared. Never the other way, never a niche someone else made private, and never one
    // another contact still holds privately.
    if (scope === "shared" && niche.scope === "local_only" && mayPromotePrivateNiche(niche, persona.contactId, source)) {
      db.update(niches).set({ scope: "shared" }).where(eq(niches.id, niche.id)).run();
      niche = { ...niche, scope: "shared" };
    }

    const existingEdge = existingBelongsToNicheEdge(persona.contactId, niche.id);
    const preserveIndependentSource =
      existingEdge != null &&
      shouldPreserveIndependentEdgeSource(existingEdge.source, source);

    upsertGraphEdge({
      srcType: "contact",
      srcId: persona.contactId,
      dstType: "niche",
      dstId: niche.id,
      edgeType: "belongs_to_niche",
      weight: preserveIndependentSource ? undefined : (persona.confidence ?? undefined),
      scope: preserveIndependentSource ? undefined : scope,
      source: preserveIndependentSource ? undefined : source,
    });
    edgesUpserted++;
  }

  return { edgesUpserted, nichesCreated };
}
