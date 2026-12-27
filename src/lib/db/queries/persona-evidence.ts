import { createHash } from "node:crypto";
import { and, asc, count, desc, eq, inArray, isNotNull, ne, notInArray, sql } from "drizzle-orm";
import { worksAtLinkedSql } from "@/lib/db/works-at-current";
import { db } from "@/lib/db/client";
import {
  contactIdentities,
  contacts,
  contentItems,
  contentPosts,
  graphEdges,
  identityMetrics,
  interactions,
  niches,
  orgs,
} from "@/lib/db/schema";
import type { IdentityMetric } from "@/lib/db/types";
import { pickCurrentEmployerCandidate, resolveContactCareerSummary } from "@/lib/db/queries/contact-employments";
import { resolveContactProfile } from "@/lib/db/queries/resolve-contact-profile";
import { PersonaEvidenceError } from "@/lib/db/queries/persona-errors";
import { isNotProposed } from "@/lib/db/queries/interaction-proposals";
import { SEEN_POST_INTERACTION_TYPE, toSeenPost } from "@/lib/db/queries/seen-posts";
import { accountLabelForModel, contactNameForModel, NAME_NOT_KNOWN } from "@/lib/privacy/contact-labels";

export const MAX_EVIDENCE_CHARS = 24_000;
export const MAX_PERSONA_CONTENT_ITEMS = 20;
export const MAX_PERSONA_INTERACTIONS = 20;
export const MAX_PERSONA_CONTENT_BODY_CHARS = 500;
export const MAX_PERSONA_SEEN_POSTS = 10;

export type PersonaEvidence = {
  contact: {
    name: string;
    title: string | null;
    company: string | null;
    location: string | null;
    bio: string | null;
  };
  identities: Array<{
    platform: string;
    platformHandle: string | null;
    displayName: string | null;
    bio: string | null;
    isVerified: boolean | null;
    followersCount: number | null;
    followingCount: number | null;
    postsCount: number | null;
    platformCreatedAt: number | null;
    engagementRate: number | null;
    metricSnapshotAt: number | null;
  }>;
  content: Array<{
    contentType: string;
    direction?: "inbound" | "outbound";
    title: string | null;
    body: string;
    publishedAt: number;
  }>;
  interactions: Array<{
    interactionType: string;
    direction: string | null;
    summary: string | null;
    isMeaningful: boolean;
    occurredAt: number;
  }>;
  org: {
    name: string;
    orgType: string;
    domain: string | null;
    description: string | null;
  } | null;
  niches: Array<{
    name: string;
    nicheType: string;
    weight: number | null;
  }>;
  /**
   * Posts seen on the contact (`log_seen_post`, #593), any scope. Present only when there is at
   * least one, so a contact without seen posts keeps its evidence hash. `ref` is the citation the
   * persona uses: "(seen post sp1)".
   */
  seenPosts?: Array<{
    ref: string;
    url: string;
    excerpt: string;
    seenAt: number;
    platform: string | null;
  }>;
};

export type PersonaScope = "shared" | "local_only";

export type PersonaSeenPostSource = { ref: string; id: string; url: string; scope: PersonaScope };

export type PersonaEvidenceProvenance = {
  identityIds: string[];
  metricSnapshotAt: Record<string, number>;
  contentItemIds: string[];
  interactionWindow: { sharedCount: number; from: number; to: number } | null;
  orgIds: string[];
  nicheSlugs: string[];
  evidenceHash: string;
  assembledAt: number;
  /**
   * The scope the persona must be stored with: the most restrictive of its evidence (#593, option
   * A). Only seen posts can be local_only, so it is "shared" unless a private seen post is used.
   * Absent on provenance recorded before it existed; read it as "shared".
   */
  scope?: PersonaScope;
  /** The seen posts the evidence includes, by citation ref. */
  seenPosts?: PersonaSeenPostSource[];
};

export type PersonaEvidenceBundle = {
  evidence: PersonaEvidence;
  provenance: PersonaEvidenceProvenance;
};

type InternalContentRow = PersonaEvidence["content"][number] & { id: string };

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

export function hashPersonaEvidence(evidence: PersonaEvidence): string {
  return createHash("sha256").update(canonicalJson(evidence)).digest("hex");
}

function truncateBody(body: string | null | undefined): string {
  const text = body?.trim() ?? "";
  if (text.length <= MAX_PERSONA_CONTENT_BODY_CHARS) return text;
  return text.slice(0, MAX_PERSONA_CONTENT_BODY_CHARS);
}

function trimEvidenceToBudget(evidence: PersonaEvidence): PersonaEvidence {
  const trimmed: PersonaEvidence = {
    ...evidence,
    content: [...evidence.content],
    interactions: [...evidence.interactions],
  };

  while (JSON.stringify(trimmed).length > MAX_EVIDENCE_CHARS && trimmed.content.length > 0) {
    trimmed.content.pop();
  }
  while (JSON.stringify(trimmed).length > MAX_EVIDENCE_CHARS && trimmed.interactions.length > 0) {
    trimmed.interactions.pop();
  }
  if (evidence.seenPosts) {
    trimmed.seenPosts = [...evidence.seenPosts];
    while (JSON.stringify(trimmed).length > MAX_EVIDENCE_CHARS && trimmed.seenPosts.length > 0) {
      trimmed.seenPosts.pop();
    }
    if (trimmed.seenPosts.length === 0) delete trimmed.seenPosts;
  }
  return trimmed;
}

function latestMetricsForIdentities(identityIds: string[]): Map<string, IdentityMetric> {
  if (identityIds.length === 0) return new Map();

  const rows = db
    .select()
    .from(identityMetrics)
    .where(inArray(identityMetrics.contactIdentityId, identityIds))
    .orderBy(desc(identityMetrics.snapshotAt))
    .all();

  const latest = new Map<string, IdentityMetric>();
  for (const row of rows) {
    if (!latest.has(row.contactIdentityId)) {
      latest.set(row.contactIdentityId, row);
    }
  }
  return latest;
}

function primarySharedOrg(contactId: string): { id: string; name: string; orgType: string; domain: string | null; description: string | null } | null {
  const edges = db
    .select({ orgId: graphEdges.dstId })
    .from(graphEdges)
    .where(
      and(
        eq(graphEdges.edgeType, "works_at"),
        eq(graphEdges.srcType, "contact"),
        eq(graphEdges.srcId, contactId),
        eq(graphEdges.dstType, "org"),
        eq(graphEdges.scope, "shared"),
        // Only a current employer grounds the persona; a former one is history, not a fallback.
        worksAtLinkedSql,
      ),
    )
    // Among several current employers, the one contact.company names; then the most recently
    // seen, then a stable id order.
    .orderBy(desc(graphEdges.lastSeenAt), asc(graphEdges.id))
    .all();
  const edge = pickCurrentEmployerCandidate(contactId, edges, (row) => row.orgId);
  if (!edge) return null;

  const org = db.select().from(orgs).where(eq(orgs.id, edge.orgId)).get();
  if (!org || org.scope !== "shared") return null;

  return {
    id: org.id,
    name: org.name,
    orgType: org.orgType,
    domain: org.domain,
    description: org.description,
  };
}

function sharedNichesForContact(contactId: string): Array<{ slug: string; name: string; nicheType: string; weight: number | null }> {
  const edges = db
    .select({ nicheId: graphEdges.dstId, weight: graphEdges.weight, source: graphEdges.source })
    .from(graphEdges)
    .where(
      and(
        eq(graphEdges.edgeType, "belongs_to_niche"),
        eq(graphEdges.srcType, "contact"),
        eq(graphEdges.srcId, contactId),
        eq(graphEdges.dstType, "niche"),
        eq(graphEdges.scope, "shared"),
      ),
    )
    .all();

  // Persona-generation side effects are outputs, not independent input evidence.
  const inputEdges = edges.filter((edge) => !edge.source?.startsWith("persona:"));
  if (inputEdges.length === 0) return [];

  const nicheById = new Map(
    db
      .select()
      .from(niches)
      .where(inArray(niches.id, inputEdges.map((edge) => edge.nicheId)))
      .all()
      .map((niche) => [niche.id, niche]),
  );

  // Keep the edge order: the evidence hash depends on it.
  const results: Array<{ slug: string; name: string; nicheType: string; weight: number | null }> = [];
  for (const edge of inputEdges) {
    const niche = nicheById.get(edge.nicheId);
    if (!niche || niche.scope !== "shared") continue;
    results.push({
      slug: niche.slug,
      name: niche.name,
      nicheType: niche.nicheType,
      weight: edge.weight ?? null,
    });
  }
  return results;
}

function sharedInteractionCount(contactId: string): number {
  return (
    db
      .select({ value: count() })
      .from(interactions)
      .where(and(
        eq(interactions.contactId, contactId),
        eq(interactions.scope, "shared"),
        ne(interactions.interactionType, SEEN_POST_INTERACTION_TYPE),
        isNotProposed(),
      ))
      .get()?.value ?? 0
  );
}

function assertEvidenceSufficiency(
  identityCount: number,
  contentCount: number,
  sharedInteractions: number,
  seenPostCount: number,
): void {
  if (identityCount >= 1 || contentCount >= 1 || seenPostCount >= 1 || sharedInteractions >= 3) return;
  throw new PersonaEvidenceError(
    "Insufficient evidence to generate a persona — connect a platform identity, sync public posts, log a seen post, or log shared interactions",
  );
}

/** The contact's seen posts, newest first, with their citation refs. */
function seenPostsForContact(contactId: string) {
  return db
    .select()
    .from(interactions)
    .where(and(eq(interactions.contactId, contactId), eq(interactions.interactionType, SEEN_POST_INTERACTION_TYPE)))
    .orderBy(desc(interactions.occurredAt), asc(sql`rowid`))
    .limit(MAX_PERSONA_SEEN_POSTS)
    .all()
    .map((row, index) => ({ ref: `sp${index + 1}`, ...toSeenPost(row) }));
}

/**
 * Allowlist projection for persona synthesis — shared-scope surfaces, plus the contact's seen posts
 * of any scope (#593). A private (local_only) seen post makes the bundle, and so the persona,
 * local_only: `provenance.scope`.
 */
export function assemblePersonaEvidence(contactId: string): PersonaEvidenceBundle {
  const contact = db.select().from(contacts).where(eq(contacts.id, contactId)).get();
  if (!contact) {
    throw new Error(`Contact not found: ${contactId}`);
  }

  const identityRows = db
    .select()
    .from(contactIdentities)
    .where(and(eq(contactIdentities.contactId, contactId), eq(contactIdentities.isActive, 1)))
    .all();

  const metricByIdentity = latestMetricsForIdentities(identityRows.map((row) => row.id));

  const identities = identityRows.map((identity) => {
    const latest = metricByIdentity.get(identity.id);
    return {
      platform: identity.platform,
      // A Google account's handle is the contact's email address (#67).
      platformHandle: accountLabelForModel(identity.platform, identity.platformHandle),
      displayName: accountLabelForModel(identity.platform, identity.displayName),
      bio: identity.bio,
      isVerified: identity.isVerified,
      followersCount: latest?.followersCount ?? identity.followersCount,
      followingCount: latest?.followingCount ?? identity.followingCount,
      postsCount: latest?.postsCount ?? identity.postsCount,
      platformCreatedAt: identity.platformCreatedAt,
      engagementRate: latest?.engagementRate ?? null,
      metricSnapshotAt: latest?.snapshotAt ?? null,
    };
  });

  const contentRows = db
    .select({
      id: contentItems.id,
      contentType: contentItems.contentType,
      direction: contentItems.direction,
      title: contentItems.title,
      body: contentItems.body,
      publishedAt: contentPosts.publishedAt,
    })
    .from(contentItems)
    .innerJoin(contentPosts, eq(contentPosts.contentItemId, contentItems.id))
    .where(
      and(
        eq(contentItems.contactId, contactId),
        notInArray(contentItems.contentType, ["email", "dm"]),
        isNotNull(contentPosts.publishedAt),
      ),
    )
    .orderBy(desc(contentPosts.publishedAt))
    .limit(MAX_PERSONA_CONTENT_ITEMS)
    .all();

  const internalContent: InternalContentRow[] = contentRows
    .filter((row) => row.publishedAt !== null)
    .map((row) => ({
      id: row.id,
      contentType: row.contentType,
      // An outbound post mentioning a contact is not their own statement.
      ...(row.direction ? { direction: row.direction } : {}),
      title: row.title,
      body: truncateBody(row.body),
      publishedAt: row.publishedAt!,
    }));

  const interactionRows = db
    .select()
    .from(interactions)
    .where(and(
      eq(interactions.contactId, contactId),
      eq(interactions.scope, "shared"),
      ne(interactions.interactionType, SEEN_POST_INTERACTION_TYPE),
      isNotProposed(),
    ))
    .orderBy(desc(interactions.occurredAt))
    .limit(MAX_PERSONA_INTERACTIONS)
    .all();
  const seenPostRows = seenPostsForContact(contactId);

  const sharedCount = sharedInteractionCount(contactId);
  assertEvidenceSufficiency(identityRows.length, internalContent.length, sharedCount, seenPostRows.length);

  const orgRecord = primarySharedOrg(contactId);
  const nicheRows = sharedNichesForContact(contactId);
  const career = resolveContactCareerSummary(contactId);
  const profile = resolveContactProfile({ identities: identityRows });

  const evidenceDraft: PersonaEvidence = {
    contact: {
      name: contactNameForModel(contact.name) ?? NAME_NOT_KNOWN,
      title: career.title,
      company: career.company,
      location: profile.location,
      bio: profile.bio,
    },
    identities,
    content: internalContent.map(({ id: _id, ...row }) => row),
    interactions: interactionRows.map((row) => ({
      interactionType: row.interactionType,
      direction: row.direction,
      summary: row.summary,
      isMeaningful: row.isMeaningful,
      occurredAt: row.occurredAt,
    })),
    org: orgRecord
      ? {
          name: orgRecord.name,
          orgType: orgRecord.orgType,
          domain: orgRecord.domain,
          description: orgRecord.description,
        }
      : null,
    niches: nicheRows.map((row) => ({
      name: row.name,
      nicheType: row.nicheType,
      weight: row.weight,
    })),
    ...(seenPostRows.length > 0
      ? {
          seenPosts: seenPostRows.map((row) => ({
            ref: row.ref,
            url: row.url,
            excerpt: row.excerpt,
            seenAt: row.seenAt,
            platform: row.platform,
          })),
        }
      : {}),
  };

  const trimmed = trimEvidenceToBudget(evidenceDraft);
  const trimmedContentIds = internalContent.slice(0, trimmed.content.length).map((row) => row.id);
  const trimmedInteractions = interactionRows.slice(0, trimmed.interactions.length);
  const usedSeenPosts: PersonaSeenPostSource[] = seenPostRows
    .slice(0, trimmed.seenPosts?.length ?? 0)
    .map((row) => ({ ref: row.ref, id: row.id, url: row.url, scope: row.scope }));
  const scope: PersonaScope = usedSeenPosts.some((post) => post.scope === "local_only") ? "local_only" : "shared";

  const interactionWindow =
    trimmedInteractions.length > 0
      ? {
          sharedCount,
          from: Math.min(...trimmedInteractions.map((row) => row.occurredAt)),
          to: Math.max(...trimmedInteractions.map((row) => row.occurredAt)),
        }
      : sharedCount > 0
        ? { sharedCount, from: 0, to: 0 }
        : null;

  const metricSnapshotAt: Record<string, number> = {};
  for (const identity of identityRows) {
    const snapshotAt = identities.find((_, index) => identityRows[index]?.id === identity.id)?.metricSnapshotAt;
    if (snapshotAt != null) {
      metricSnapshotAt[identity.id] = snapshotAt;
    }
  }

  const assembledAt = Math.floor(Date.now() / 1000);

  return {
    evidence: trimmed,
    provenance: {
      identityIds: identityRows.map((row) => row.id),
      metricSnapshotAt,
      contentItemIds: trimmedContentIds,
      interactionWindow,
      orgIds: orgRecord ? [orgRecord.id] : [],
      nicheSlugs: nicheRows.map((row) => row.slug),
      evidenceHash: hashPersonaEvidence(trimmed),
      assembledAt,
      scope,
      ...(usedSeenPosts.length > 0 ? { seenPosts: usedSeenPosts } : {}),
    },
  };
}

export function renderPersonaEvidencePrompt(evidence: PersonaEvidence): string {
  return JSON.stringify(evidence);
}
