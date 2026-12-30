/**
 * Lossless contact merge (#209).
 *
 * Consolidates every graph edge that hangs off a secondary contact onto a
 * surviving primary, then tombstones the secondary. The tombstone reuses the
 * existing `metadata.archived` convention (see `archiveContact`) rather than a
 * new status column, so every reader that already hides archived contacts hides
 * merged ones too.
 *
 * Two invariants the tests pin down:
 *  - Lossless: no row that pointed at a secondary is left orphaned. It is either
 *    re-pointed at the primary or dropped *because the primary already had it*. A job at a company that
 *    was rejected for the other contact goes, and its values stay with the rejection (#747).
 *  - Idempotent: re-running the same merge is a no-op that reports
 *    `already_merged`, which is what makes the CLI batch mode safe to retry.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { mergeAvatarNotes, readAvatarEnrich } from "@/lib/avatars/avatar-search-notes";
import { db } from "@/lib/db/client";
import {
  employmentFoldUpdates,
  normalizeEmploymentTitle,
  pickEmploymentFoldTarget,
} from "@/lib/db/employment-fold";
import {
  CONTACT_MERGED_IN_KEY,
  keepContactNotes,
  LINKEDIN_ACCOUNT_LEFT_KEY,
  noteOnContact,
} from "@/lib/contacts/contact-notes";
import { noteOfFold } from "@/lib/db/import-notes";
import { recalcContactEnrichment } from "@/lib/db/contact-enrichment-recalc";
import { projectWorksAtFromEmployments } from "@/lib/db/employment-works-at-projection";
import { listKeptConnections } from "@/lib/db/private-owner-connection";
import {
  bump,
  bumpDuplicate,
  bumpRows,
  mergeNodeAttachments,
  mergeNodeEmbeddings,
  type MergeCounters as Counters,
} from "@/lib/db/merge-node-references";
import { listPrivateRows } from "@/lib/db/private-merge-rows";
import { listPrivateIds } from "@/lib/db/queries/private-entries";
import { assembleContactDto, loadContactAvatarUploadAssetId } from "@/lib/db/queries/contact-dto";
import { getContactDtoById, readSharedScores } from "@/lib/db/queries/contact-read-model";
import { isSharedEmployment, listContactEmployments } from "@/lib/db/queries/contact-employments";
import { foldGoalLink } from "@/lib/db/queries/goal-members";
import type { ContactChannel } from "@/lib/db/types";
import { supersedePersonaJobsForMergedContact } from "@/lib/db/queries/persona-jobs";
import { supersedeRunbookJobsForMergedContact } from "@/lib/db/queries/runbook-jobs";
import {
  fillContactProfileMetadata,
  parseContactMetadata,
  readContactProfile,
} from "@/lib/db/queries/resolve-contact-profile";
import { leaveOutOfMerge, type LeftOutJob } from "@/lib/orgs/rejected-links";
import { isRealName, type PersonName } from "@/lib/platforms/gmail/same-person";
import {
  contactChannels,
  contactEmailCandidates,
  contactEmployments,
  contactIdentities,
  contactPersonas,
  contactRunbooks,
  contacts,
  contentItems,
  engagements,
  graphEdges,
  interactions,
  orgActivities,
  orgs,
  simulationAgents,
  snowballCandidates,
  tasks,
  workflowEnrollments,
  workflowSteps,
} from "@/lib/db/schema";

/**
 * Tables re-pointed with a plain UPDATE — none of them has a unique index that
 * includes the contact column, so nothing can collide on the way over.
 */
const SIMPLE_REPOINTS: {
  label: string;
  /** Answers how many rows moved, without those in `uncounted`. */
  repoint: (primaryId: string, secondaryId: string, uncounted: Set<string>) => number;
}[] = [
  {
    label: "interactions",
    repoint: (primaryId, secondaryId, uncounted) =>
      db
        .update(interactions)
        .set({ contactId: primaryId })
        .where(eq(interactions.contactId, secondaryId))
        .returning({ id: interactions.id })
        .all()
        .filter(({ id }) => !uncounted.has(id)).length,
  },
  {
    label: "engagements",
    repoint: (primaryId, secondaryId) =>
      Number(
        db
          .update(engagements)
          .set({ contactId: primaryId })
          .where(eq(engagements.contactId, secondaryId))
          .run().changes ?? 0,
      ),
  },
  {
    label: "contentItems",
    repoint: (primaryId, secondaryId) =>
      Number(
        db
          .update(contentItems)
          .set({ contactId: primaryId })
          .where(eq(contentItems.contactId, secondaryId))
          .run().changes ?? 0,
      ),
  },
  {
    label: "tasks",
    repoint: (primaryId, secondaryId) =>
      Number(
        db
          .update(tasks)
          .set({ relatedContactId: primaryId })
          .where(eq(tasks.relatedContactId, secondaryId))
          .run().changes ?? 0,
      ),
  },
  {
    label: "workflowEnrollments",
    repoint: (primaryId, secondaryId) =>
      Number(
        db
          .update(workflowEnrollments)
          .set({ contactId: primaryId })
          .where(eq(workflowEnrollments.contactId, secondaryId))
          .run().changes ?? 0,
      ),
  },
  {
    label: "workflowSteps",
    repoint: (primaryId, secondaryId) =>
      Number(
        db
          .update(workflowSteps)
          .set({ contactId: primaryId })
          .where(eq(workflowSteps.contactId, secondaryId))
          .run().changes ?? 0,
      ),
  },
  {
    label: "simulationAgents",
    repoint: (primaryId, secondaryId) =>
      Number(
        db
          .update(simulationAgents)
          .set({ contactId: primaryId })
          .where(eq(simulationAgents.contactId, secondaryId))
          .run().changes ?? 0,
      ),
  },
  {
    label: "orgActivities",
    repoint: (primaryId, secondaryId, uncounted) =>
      db
        .update(orgActivities)
        .set({ contactId: primaryId })
        .where(eq(orgActivities.contactId, secondaryId))
        .returning({ id: orgActivities.id })
        .all()
        .filter(({ id }) => !uncounted.has(id)).length,
  },
  {
    // Orgs the secondary owned. Its own `orgs` row is not a reference; only owner_contact_id is.
    label: "orgs",
    repoint: (primaryId, secondaryId, uncounted) =>
      db
        .update(orgs)
        .set({ ownerContactId: primaryId })
        .where(eq(orgs.ownerContactId, secondaryId))
        .returning({ id: orgs.id })
        .all()
        .filter(({ id }) => !uncounted.has(id)).length,
  },
  {
    label: "snowballCandidates",
    repoint: (primaryId, secondaryId) =>
      Number(
        db
          .update(snowballCandidates)
          .set({ promotedContactId: primaryId })
          .where(eq(snowballCandidates.promotedContactId, secondaryId))
          .run().changes ?? 0,
      ),
  },
];

export type MergeMemberStatus = "merged" | "already_merged" | "skipped";

export interface MergeContactsOptions {
  /** Default true. Set false when the caller batches its own recalculation. */
  autoRecalculateScore?: boolean;
  /** Validate and report without writing. */
  dryRun?: boolean;
  /** Leaves private rows out of `moved` and `dropped`. */
  sharedOnly?: boolean;
  reason?: string;
  workflowRunId?: string;
}

export interface MergeContactsInput {
  primaryContactId: string;
  secondaryContactIds: string[];
  options?: MergeContactsOptions;
}

export interface MergedMember {
  contactId: string;
  name: string;
  status: MergeMemberStatus;
  detail?: string;
}

export interface MergeContactsResult {
  primaryContactId: string;
  primaryContactName: string;
  merged: MergedMember[];
  /** Rows re-pointed at the primary, per table. */
  moved: Record<string, number>;
  /** Rows dropped because the primary already held the same unique key. */
  dropped: Record<string, number>;
  /** Jobs that went because the company was rejected for the other contact (#747). Only when there are some. */
  leftOutJobs?: LeftOutJob[];
  enrichmentScore: number;
  dryRun: boolean;
}

/** For agents, and for what a run records and says in its thread: the score from shared entries. */
export function withSharedScore<T extends MergeContactsResult>(result: T): T {
  const { primaryContactId: id, enrichmentScore } = result;
  return { ...result, enrichmentScore: readSharedScores([id]).get(id) ?? enrichmentScore };
}

export class MergeContactsError extends Error {
  readonly code: "NOT_FOUND" | "INVALID_MERGE";
  constructor(code: "NOT_FOUND" | "INVALID_MERGE", message: string) {
    super(message);
    this.name = "MergeContactsError";
    this.code = code;
  }
}

function nowUnix(): number {
  return Math.floor(Date.now() / 1000);
}

function parseMetadata(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The contact this record was merged into, or null if it is still live. */
export function mergedIntoContactId(metadata: string | null | undefined): string | null {
  const value = parseMetadata(metadata).mergedIntoContactId;
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Follow a tombstone chain to the contact that is actually alive, over any number of merges in a row.
 *
 * Needed because a staged dedup file can name a primary that a *previous* run
 * already merged away; without this, replaying the file would resurrect a
 * tombstone as a merge target.
 */
export function resolveSurvivingContactId(contactId: string, maxHops = Infinity): string {
  const seen = new Set<string>();
  let current = contactId;
  while (seen.size < maxHops) {
    seen.add(current);
    const row = db
      .select({ metadata: contacts.metadata })
      .from(contacts)
      .where(eq(contacts.id, current))
      .get();
    if (!row) return current;
    const next = mergedIntoContactId(row.metadata);
    if (!next || next === current) return current;
    // In a circle nobody is alive, so the answer is the contact that was asked for.
    if (seen.has(next)) return contactId;
    current = next;
  }
  return current;
}

function normalizeTitle(title: string | null | undefined): string {
  return (title ?? "").trim().toLowerCase();
}

/**
 * `contacts.tags` is a free-form text column that the API and the create_contact
 * schema both pass through as `z.string()`, so it is not guaranteed to be JSON.
 * A parse failure here would abort the whole merge transaction, so it degrades
 * to "no tags" the same way `parseMetadata` does.
 */
function parseTags(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((tag): tag is string => typeof tag === "string")
      : [];
  } catch {
    return [];
  }
}

/**
 * Channels are unique per (contactId, channelType, valueNormalized), so a
 * secondary row whose key the primary already holds must be dropped, not moved.
 *
 * One `isPrimary` per (contact, channelType) holds on every write path
 * (ADR-092-6), and this one moves rows without going through it. So, as in
 * `mergeIdentities`, an incoming primary yields to the survivor's existing pick
 * of that type; a type the survivor has no primary for keeps the first incoming
 * one. Before #534 the flag rode along and left survivors with several primary
 * emails (repaired by `repairChannelPrimaries`).
 */
function mergeChannels(primaryId: string, secondaryId: string, counters: Counters): Map<string, string> {
  const primaryRows = db
    .select({
      id: contactChannels.id,
      channelType: contactChannels.channelType,
      valueNormalized: contactChannels.valueNormalized,
      isPrimary: contactChannels.isPrimary,
      metadata: contactChannels.metadata,
    })
    .from(contactChannels)
    .where(eq(contactChannels.contactId, primaryId))
    .all();
  // Key -> the survivor's channel with that key, so a dropped duplicate maps to the one kept.
  const primaryKeys = new Map<string, string>();
  const typesWithPrimary = new Set<string>();
  for (const row of primaryRows) {
    primaryKeys.set(`${row.channelType}:${row.valueNormalized}`, row.id);
    if (row.isPrimary) typesWithPrimary.add(row.channelType);
  }

  const rows = db
    .select({
      id: contactChannels.id,
      channelType: contactChannels.channelType,
      valueNormalized: contactChannels.valueNormalized,
      isPrimary: contactChannels.isPrimary,
      metadata: contactChannels.metadata,
    })
    .from(contactChannels)
    .where(eq(contactChannels.contactId, secondaryId))
    .orderBy(sql`rowid`)
    .all();

  const duplicates: string[] = [];
  const replacedBy = new Map<string, string>();
  const movable: string[] = [];
  const demoted: string[] = [];
  for (const row of rows) {
    const key = `${row.channelType}:${row.valueNormalized}`;
    const kept = primaryKeys.get(key);
    if (kept) {
      duplicates.push(row.id);
      replacedBy.set(row.id, kept);
      bumpDuplicate(counters, "contactChannels", row.id, kept);
      const same = primaryRows.find(({ id }) => id === kept);
      if (same?.isPrimary && row.isPrimary) {
        const metadata = noteOfFold(same.metadata, row.metadata, { same: { isPicked: true } });
        if (metadata !== same.metadata) db.update(contactChannels).set({ metadata }).where(eq(contactChannels.id, kept)).run();
      }
      continue;
    }
    primaryKeys.set(key, row.id);
    movable.push(row.id);
    if (!row.isPrimary) continue;
    if (typesWithPrimary.has(row.channelType)) {
      demoted.push(row.id);
    } else {
      typesWithPrimary.add(row.channelType);
    }
  }

  if (duplicates.length > 0) {
    db.delete(contactChannels).where(inArray(contactChannels.id, duplicates)).run();
  }
  if (movable.length > 0) {
    db.update(contactChannels)
      .set({ contactId: primaryId, updatedAt: nowUnix() })
      .where(inArray(contactChannels.id, movable))
      .run();
    bumpRows(counters, "moved", "contactChannels", movable);
  }
  if (demoted.length > 0) {
    db.update(contactChannels)
      .set({ isPrimary: false })
      .where(inArray(contactChannels.id, demoted))
      .run();
  }
  return replacedBy;
}

/** A candidate status that a probe or a person settled, as opposed to a pattern guess. */
const SETTLED_CANDIDATE_STATUSES = new Set(["verified", "invalid"]);

/**
 * Email candidates are unique per (contactId, addressNormalized), so the survivor keeps one row
 * per address. The survivor's row stays, unless only the secondary's row is settled (verified or
 * invalid) and the survivor's is still a guess (predicted or uncertain): then the settled row
 * replaces the guess, because a probe result is what the survivor lacked. A moved candidate whose
 * promoted channel `mergeChannels` dropped as a duplicate points at the survivor's channel.
 */
function mergeEmailCandidates(
  primaryId: string,
  secondaryId: string,
  replacedChannels: Map<string, string>,
  counters: Counters,
): void {
  const rows = db
    .select({
      id: contactEmailCandidates.id,
      addressNormalized: contactEmailCandidates.addressNormalized,
      status: contactEmailCandidates.status,
      promotedChannelId: contactEmailCandidates.promotedChannelId,
    })
    .from(contactEmailCandidates)
    .where(eq(contactEmailCandidates.contactId, secondaryId))
    .orderBy(sql`rowid`)
    .all();
  if (rows.length === 0) return;

  const kept = new Map(
    db
      .select({
        id: contactEmailCandidates.id,
        addressNormalized: contactEmailCandidates.addressNormalized,
        status: contactEmailCandidates.status,
      })
      .from(contactEmailCandidates)
      .where(eq(contactEmailCandidates.contactId, primaryId))
      .all()
      .map((row) => [row.addressNormalized, row] as const),
  );

  const drops: string[] = [];
  const movable: typeof rows = [];
  for (const row of rows) {
    const existing = kept.get(row.addressNormalized);
    if (existing && !(SETTLED_CANDIDATE_STATUSES.has(row.status) && !SETTLED_CANDIDATE_STATUSES.has(existing.status))) {
      drops.push(row.id);
      continue;
    }
    if (existing) drops.push(existing.id);
    kept.set(row.addressNormalized, row);
    movable.push(row);
  }

  // Drop first: a moved row takes an address whose survivor row may be among the drops.
  if (drops.length > 0) {
    db.delete(contactEmailCandidates).where(inArray(contactEmailCandidates.id, drops)).run();
    bumpRows(counters, "dropped", "contactEmailCandidates", drops);
  }
  for (const row of movable) {
    const promotedChannelId = row.promotedChannelId
      ? (replacedChannels.get(row.promotedChannelId) ?? row.promotedChannelId)
      : row.promotedChannelId;
    db.update(contactEmailCandidates)
      .set({ contactId: primaryId, promotedChannelId, updatedAt: nowUnix() })
      .where(eq(contactEmailCandidates.id, row.id))
      .run();
  }
  bumpRows(counters, "moved", "contactEmailCandidates", movable.map(({ id }) => id));
}

/**
 * Identities never collide on the way over: `idx_identity_platform_user` is
 * unique on (platform, platformUserId) alone, so a claim the primary already
 * holds could not have been attached to the secondary in the first place. That
 * uniqueness is exactly the cross-claim blocker from #209 — the secondary is
 * usually the record left with zero identities.
 *
 * Answers whether a LinkedIn account was among them.
 */
function mergeIdentities(primaryId: string, secondaryId: string, counters: Counters): boolean {
  const primaryHasPrimaryIdentity =
    db
      .select({ id: contactIdentities.id })
      .from(contactIdentities)
      .where(and(eq(contactIdentities.contactId, primaryId), eq(contactIdentities.isPrimary, 1)))
      .get() !== undefined;

  const rows = db
    .select({ id: contactIdentities.id, platform: contactIdentities.platform })
    .from(contactIdentities)
    .where(eq(contactIdentities.contactId, secondaryId))
    .all();
  if (rows.length === 0) return false;

  db.update(contactIdentities)
    .set({
      contactId: primaryId,
      // Two isPrimary identities would make `resolveContactProfile` pick
      // arbitrarily, so the incoming ones yield to the primary's existing pick.
      ...(primaryHasPrimaryIdentity ? { isPrimary: 0 } : {}),
      updatedAt: nowUnix(),
    })
    .where(eq(contactIdentities.contactId, secondaryId))
    .run();
  bump(counters.moved, "contactIdentities", rows.length);
  return rows.some(({ platform }) => platform === "linkedin");
}

/**
 * Employment has no unique index, so a naive re-point would leave the survivor
 * holding two stints at one org. That is not just noise: `resolveCurrentEmployment`
 * breaks the tie on `createdAt`, so the secondary's thinner stint (usually no
 * title, because it came from the import that could not claim the identity) would
 * win and the survivor would *lose* its title — and five enrichment points with
 * it. So a stint at an org the primary already has is folded into the existing
 * row instead of stacked beside it.
 *
 * Genuinely different stints at the same org (a promotion history: two distinct
 * non-blank titles) still move across, because that is real history.
 *
 * Stints at a *differently named* org slip past that fold — "World Labs / Stanford
 * University" and "Stanford University / World Labs" are two org rows — and then win the
 * same tie-break for the same reason. So among the stints of one kind, shared or private, a merge
 * never changes which is current unless the incoming one carries a `startedAt` proving it is the more
 * recent; otherwise it moves across as history. Neither kind ends the other. For an agent that doesn't
 * ask for private entries, only the shared ones decide the headline; a page shows the later of the two by `pickCurrentEmployment`.
 */
function mergeEmployments(primaryId: string, secondaryId: string, counters: Counters): void {
  const primaryRows = db
    .select()
    .from(contactEmployments)
    .where(eq(contactEmployments.contactId, primaryId))
    .all();

  const rows = db
    .select()
    .from(contactEmployments)
    .where(eq(contactEmployments.contactId, secondaryId))
    .all();
  if (rows.length === 0) return;

  const folded: string[] = [];
  const movable: typeof rows = [];
  const privateOrgIds = listPrivateIds("org", rows.map((row) => row.orgId));

  for (const row of rows) {
    // Shared with mergeOrgs so the two merges cannot drift (ADR-445-2).
    const sameOrg = primaryRows.filter((existing) => existing.orgId === row.orgId);
    const target = pickEmploymentFoldTarget(row, sameOrg, privateOrgIds.has(row.orgId));

    if (!target) {
      movable.push(row);
      continue;
    }

    const updates: Record<string, unknown> = employmentFoldUpdates(target, row);
    if (Object.keys(updates).length > 0) {
      updates.updatedAt = nowUnix();
      db.update(contactEmployments).set(updates).where(eq(contactEmployments.id, target.id)).run();
      Object.assign(target, updates);
    }
    folded.push(row.id);
  }

  if (folded.length > 0) {
    db.delete(contactEmployments).where(inArray(contactEmployments.id, folded)).run();
    bumpRows(counters, "dropped", "contactEmployments", folded);
  }
  if (movable.length === 0) return;

  // Read the primary's current stints after the fold, which may have set isCurrent on one.
  const primaryCurrent = primaryRows.filter((row) => row.isCurrent);

  const moved: string[] = [];
  const demoted: string[] = [];
  for (const row of movable) {
    const rivals = primaryCurrent.filter((current) => isSharedEmployment(current) === isSharedEmployment(row));
    const provesNewer = (row.startedAt ?? -1) > Math.max(-1, ...rivals.map((current) => current.startedAt ?? -1));
    if (rivals.length > 0 && row.isCurrent && !provesNewer) demoted.push(row.id);
    else moved.push(row.id);
  }

  if (moved.length > 0) {
    db.update(contactEmployments)
      .set({ contactId: primaryId, updatedAt: nowUnix() })
      .where(inArray(contactEmployments.id, moved))
      .run();
  }
  if (demoted.length > 0) {
    db.update(contactEmployments)
      .set({ contactId: primaryId, isCurrent: false, updatedAt: nowUnix() })
      .where(inArray(contactEmployments.id, demoted))
      .run();
  }
  bumpRows(counters, "moved", "contactEmployments", [...moved, ...demoted]);
}

/** Personas are versioned; only one may stay `active` after the merge. */
function mergePersonas(primaryId: string, secondaryId: string, counters: Counters): void {
  const rows = db
    .select({ id: contactPersonas.id })
    .from(contactPersonas)
    .where(eq(contactPersonas.contactId, secondaryId))
    .all();
  if (rows.length === 0) return;

  const primaryHasActive =
    db
      .select({ id: contactPersonas.id })
      .from(contactPersonas)
      .where(and(eq(contactPersonas.contactId, primaryId), eq(contactPersonas.status, "active")))
      .get() !== undefined;

  db.update(contactPersonas)
    .set({
      contactId: primaryId,
      ...(primaryHasActive ? { status: "superseded" as const, supersededAt: nowUnix() } : {}),
      updatedAt: nowUnix(),
    })
    .where(eq(contactPersonas.contactId, secondaryId))
    .run();
  bumpRows(counters, "moved", "contactPersonas", rows.map(({ id }) => id));
}

/**
 * Runbooks are versioned per goal. For a goal where both contacts have an active one, the survivor's
 * stays and the secondary's becomes history; otherwise the secondary's stays active, and reads as
 * stale because its evidence hash names the other contact. A row changes contact and status in one
 * UPDATE: moved while still active, it would break the one-active-per-goal index.
 */
function mergeRunbooks(primaryId: string, secondaryId: string, counters: Counters): void {
  const survivorGoals = db
    .select({ goal: contactRunbooks.goal })
    .from(contactRunbooks)
    .where(and(eq(contactRunbooks.contactId, primaryId), eq(contactRunbooks.status, "active")))
    .all()
    .map((row) => row.goal);
  const now = nowUnix();
  const superseded = db
    .update(contactRunbooks)
    .set({ contactId: primaryId, status: "superseded", supersededAt: now, updatedAt: now })
    .where(
      and(
        eq(contactRunbooks.contactId, secondaryId),
        eq(contactRunbooks.status, "active"),
        inArray(contactRunbooks.goal, survivorGoals),
      ),
    )
    .returning({ id: contactRunbooks.id })
    .all();
  const moved = db
    .update(contactRunbooks)
    .set({ contactId: primaryId, updatedAt: now })
    .where(eq(contactRunbooks.contactId, secondaryId))
    .returning({ id: contactRunbooks.id })
    .all();
  bumpRows(counters, "moved", "contactRunbooks", [...superseded, ...moved].map(({ id }) => id));
}

/**
 * Graph edges are unique on (edgeType, srcType, srcId, dstType, dstId). Moving a
 * contact endpoint can therefore collide with an edge the primary already has,
 * and can also fold an edge between the two duplicates into a self-loop.
 * When a goal was linked to both duplicates, by `targets` (#620) or as members (#628), the one
 * link left keeps the narrower scope: a private link on either side keeps the survivor's private.
 */
function mergeGraphEdges(primaryId: string, secondaryId: string, counters: Counters): void {
  const rows = db
    .select({
      id: graphEdges.id,
      scope: graphEdges.scope,
      edgeType: graphEdges.edgeType,
      srcType: graphEdges.srcType,
      srcId: graphEdges.srcId,
      dstType: graphEdges.dstType,
      dstId: graphEdges.dstId,
      weight: graphEdges.weight,
      properties: graphEdges.properties,
      propertiesPrivate: graphEdges.propertiesPrivate,
    })
    .from(graphEdges)
    .where(
      sql`(${graphEdges.srcType} = 'contact' AND ${graphEdges.srcId} = ${secondaryId})
        OR (${graphEdges.dstType} = 'contact' AND ${graphEdges.dstId} = ${secondaryId})`,
    )
    .all();
  if (rows.length === 0) return;

  const existingByKey = new Map(
    db
      .select({
        id: graphEdges.id,
        edgeType: graphEdges.edgeType,
        srcType: graphEdges.srcType,
        srcId: graphEdges.srcId,
        dstType: graphEdges.dstType,
        dstId: graphEdges.dstId,
      })
      .from(graphEdges)
      .where(
        sql`(${graphEdges.srcType} = 'contact' AND ${graphEdges.srcId} = ${primaryId})
          OR (${graphEdges.dstType} = 'contact' AND ${graphEdges.dstId} = ${primaryId})`,
      )
      .all()
      .map((row) => [
        `${row.edgeType}|${row.srcType}|${row.srcId}|${row.dstType}|${row.dstId}`,
        { id: row.id },
      ]),
  );

  const drops: string[] = [];
  for (const row of rows) {
    const srcId = row.srcType === "contact" && row.srcId === secondaryId ? primaryId : row.srcId;
    const dstId = row.dstType === "contact" && row.dstId === secondaryId ? primaryId : row.dstId;

    // An edge that ran between the two duplicates is now a self-loop and carries
    // no information, so it goes rather than moves.
    if (row.srcType === "contact" && row.dstType === "contact" && srcId === dstId) {
      drops.push(row.id);
      bumpRows(counters, "dropped", "graphEdges", [row.id]);
      continue;
    }

    const key = `${row.edgeType}|${row.srcType}|${srcId}|${row.dstType}|${dstId}`;
    const kept = existingByKey.get(key);
    if (kept) {
      if (row.srcType === "goal") foldGoalLink(kept.id, row);
      drops.push(row.id);
      bumpDuplicate(counters, "graphEdges", row.id, kept.id);
      continue;
    }
    existingByKey.set(key, { id: row.id });
    db.update(graphEdges)
      .set({ srcId, dstId, updatedAt: nowUnix() })
      .where(eq(graphEdges.id, row.id))
      .run();
    bumpRows(counters, "moved", "graphEdges", [row.id]);
  }

  if (drops.length > 0) {
    db.delete(graphEdges).where(inArray(graphEdges.id, drops)).run();
  }
}

function repointSimple(primaryId: string, secondaryId: string, counters: Counters): void {
  for (const target of SIMPLE_REPOINTS) {
    bump(counters.moved, target.label, target.repoint(primaryId, secondaryId, counters.uncounted));
  }
}

/** True when the column holds something we can safely rewrite as a tag array. */
function hasParsableTags(raw: string | null | undefined): boolean {
  if (!raw || raw.trim() === "") return true;
  try {
    return Array.isArray(JSON.parse(raw));
  } catch {
    return false;
  }
}

/**
 * The primary's metadata with the profile values the secondary was created with (#561), for the
 * fields the primary shows nothing in; undefined when there is nothing to fill. Called after the
 * accounts and pictures moved, so a value on any account of the survivor wins, as everywhere.
 *
 * They stay values from creation instead of going to an account, where the next sync could empty
 * them. A field somebody cleared is stored like one that never had a value, so it is filled too.
 */
function absorbedProfileMetadata(
  primary: typeof contacts.$inferSelect,
  secondary: typeof contacts.$inferSelect,
): string | undefined {
  const created = readContactProfile(secondary.metadata);
  if (!Object.values(created).some(Boolean)) return undefined;
  const shown = getContactDtoById(primary.id);
  const root = parseContactMetadata(primary.metadata, true);
  if (!shown || !root) return undefined;
  return fillContactProfileMetadata(root, created, {
    ...shown.profile,
    avatarUrl: shown.resolvedAvatarUrl,
  });
}

/** The parts of a name that a merge filled in, and the contact each one came from. */
type FilledNames = { [part in "firstName" | "lastName"]?: { value: string; from: string } };

type Named = Pick<typeof contacts.$inferSelect, "id" | "name" | "firstName" | "lastName" | "metadata">;

/**
 * The names that say who a contact is, or null when that can't be told. The parts that a merge filled
 * in don't say it: "Hill" with the last name of A. Hill would suddenly fit Alice. They count again when
 * the contact they came from isn't merged into this one any more (`mergedInto`), because it was
 * restored. Then they can be all that is left of it, and a last name alone could be anybody's.
 */
export function ownNames(contact: Named, mergedInto: Named[]): PersonName[] | null {
  const { name, firstName, lastName } = contact;
  const noted = (parseMetadata(contact.metadata).filledByMerge ?? {}) as FilledNames;
  const filled = (["firstName", "lastName"] as const).filter((part) => contact[part] && contact[part] === noted[part]?.value);
  const own = { name, firstName: filled.includes("firstName") ? "" : firstName, lastName: filled.includes("lastName") ? "" : lastName };
  if (filled.every((part) => mergedInto.some(({ id }) => id === noted[part]?.from))) return [own];
  if (!isRealName(name) && !isRealName(firstName)) return null;
  return [own, { name, firstName, lastName }];
}

/** The metadata with a note which parts of the name came from another contact. */
function withFilledNames(metadata: string | null, filled: FilledNames): string | undefined {
  const root = parseContactMetadata(metadata, true);
  if (!root) return undefined;
  return JSON.stringify({ ...root, filledByMerge: { ...(root.filledByMerge as FilledNames | undefined), ...filled } });
}

/** The metadata with what the secondary's search for a picture has noted. */
function withAvatarNotes(
  metadata: string | null,
  secondary: typeof contacts.$inferSelect,
  primaryId: string,
): string | undefined {
  const root = parseContactMetadata(metadata, true);
  const notes = mergeAvatarNotes(
    readAvatarEnrich(metadata),
    readAvatarEnrich(secondary.metadata),
    Boolean(loadContactAvatarUploadAssetId(primaryId)),
  );
  return root && notes ? JSON.stringify({ ...root, avatarEnrich: notes }) : undefined;
}

/**
 * Carry scalar detail the primary is missing. Only fills blanks and unions
 * tags — a merge must never overwrite data the survivor already had.
 *
 * The caller passes a mutable `primary` row and this folds the updates back
 * into it, because an N-way merge calls this once per secondary: reading the
 * primary once and comparing every secondary against that stale snapshot would
 * let the last secondary overwrite what the earlier ones contributed.
 */
function absorbContactFields(
  primary: typeof contacts.$inferSelect,
  secondary: typeof contacts.$inferSelect,
): void {
  const updates: Record<string, unknown> = {};
  if (!primary.firstName && secondary.firstName) updates.firstName = secondary.firstName;
  if (!primary.lastName && secondary.lastName) updates.lastName = secondary.lastName;
  if (!primary.createdSource && secondary.createdSource) {
    updates.createdSource = secondary.createdSource;
    updates.createdSourceDetail = secondary.createdSourceDetail;
  }
  if (
    secondary.lastInteractionAt &&
    (!primary.lastInteractionAt || secondary.lastInteractionAt > primary.lastInteractionAt)
  ) {
    updates.lastInteractionAt = secondary.lastInteractionAt;
  }

  // Skip the union entirely when the survivor's column is non-JSON: rewriting it
  // would discard whatever it holds, which is the opposite of the point.
  if (hasParsableTags(primary.tags)) {
    const primaryTags = parseTags(primary.tags);
    const mergedTags = [...new Set([...primaryTags, ...parseTags(secondary.tags)])];
    if (mergedTags.length !== primaryTags.length) {
      updates.tags = JSON.stringify(mergedTags);
    }
  }

  const metadata = absorbedProfileMetadata(primary, secondary);
  if (metadata !== undefined) updates.metadata = metadata;
  const filled: FilledNames = {
    ...(updates.firstName ? { firstName: { value: secondary.firstName!, from: secondary.id } } : {}),
    ...(updates.lastName ? { lastName: { value: secondary.lastName!, from: secondary.id } } : {}),
  };
  if (Object.keys(filled).length > 0) {
    updates.metadata = withFilledNames(metadata ?? primary.metadata, filled) ?? primary.metadata;
  }
  const noted = withAvatarNotes((updates.metadata as string | undefined) ?? primary.metadata, secondary, primary.id);
  if (noted !== undefined) updates.metadata = noted;

  if (Object.keys(updates).length === 0) return;
  updates.updatedAt = nowUnix();
  db.update(contacts).set(updates).where(eq(contacts.id, primary.id)).run();
  // Keep the in-memory row in step with the write, the same way mergeEmployments
  // does for the stint it folds into.
  Object.assign(primary, updates);
}

function tombstone(
  secondary: typeof contacts.$inferSelect,
  primaryId: string,
  options: MergeContactsOptions,
): void {
  const existing = parseMetadata(secondary.metadata);
  const reason = options.reason ?? `Merged into contact ${primaryId}`;
  const metadata = JSON.stringify({
    ...existing,
    archived: 1,
    archivedAt: nowUnix(),
    archiveReason: reason,
    mergedIntoContactId: primaryId,
    mergedAt: nowUnix(),
    ...(options.workflowRunId ? { mergeWorkflowRunId: options.workflowRunId } : {}),
  });
  db.update(contacts)
    .set({ metadata: keepContactNotes(secondary.metadata, metadata), updatedAt: nowUnix() })
    .where(eq(contacts.id, secondary.id))
    .run();
}

/** `confirm` is called in the transaction, before anything is written. When it throws, nothing is merged. */
export function mergeContacts(input: MergeContactsInput, confirm?: () => void): MergeContactsResult {
  const options = input.options ?? {};
  const dryRun = options.dryRun === true;
  const autoRecalculateScore = options.autoRecalculateScore !== false;

  const counters: Counters = { moved: {}, dropped: {}, uncounted: new Set() };
  const merged: MergedMember[] = [];
  const leftOutJobs: LeftOutJob[] = [];
  const heldBy = new Map<string, string>();

  const run = (): typeof contacts.$inferSelect => {
    const primaryId = resolveSurvivingContactId(input.primaryContactId);
    const primary = db.select().from(contacts).where(eq(contacts.id, primaryId)).get();
    if (!primary) {
      throw new MergeContactsError("NOT_FOUND", `Primary contact not found: ${input.primaryContactId}`);
    }
    if (!dryRun) confirm?.();
    const all = [primaryId, ...input.secondaryContactIds];
    counters.uncounted = options.sharedOnly ? listPrivateRows("contact", all) : new Set(all.flatMap(listKeptConnections));
    // Stands for a picture that the primary shows only because of uncounted channels.
    const uncountedPicture = `${primaryId} picture`;
    counters.uncounted.add(uncountedPicture);

    // De-duplicated so a file listing the same secondary twice does not double-count.
    for (const rawSecondaryId of [...new Set(input.secondaryContactIds)]) {
      if (rawSecondaryId === primaryId) {
        merged.push({
          contactId: rawSecondaryId,
          name: primary.name,
          status: "skipped",
          detail: "Secondary is the primary contact",
        });
        continue;
      }

      const secondary = db.select().from(contacts).where(eq(contacts.id, rawSecondaryId)).get();
      if (!secondary) {
        merged.push({
          contactId: rawSecondaryId,
          name: "Unknown",
          status: "skipped",
          detail: "Contact not found",
        });
        continue;
      }

      if (secondary.isSelf) {
        // The workspace owner is a likely dedupe candidate (strong X identity plus
        // a Gmail-takeout twin), and archiving it would leave getOwnerContactId
        // pointing at a tombstone. Refuse rather than silently break ownership —
        // the caller should merge the duplicate into the self contact instead.
        merged.push({
          contactId: secondary.id,
          name: secondary.name,
          status: "skipped",
          detail: "Contact is the workspace owner; merge the duplicate into it instead",
        });
        continue;
      }

      const alreadyMergedInto = mergedIntoContactId(secondary.metadata);
      if (alreadyMergedInto) {
        // Replaying a merge file must be a no-op, not a second merge.
        const isSameTarget = resolveSurvivingContactId(alreadyMergedInto) === primaryId;
        merged.push({
          contactId: secondary.id,
          name: secondary.name,
          status: isSameTarget ? "already_merged" : "skipped",
          detail: isSameTarget ? undefined : `Already merged into ${alreadyMergedInto}`,
        });
        continue;
      }

      if (dryRun) {
        merged.push({ contactId: secondary.id, name: secondary.name, status: "merged" });
        continue;
      }

      // Read before the secondary's identities move: an avatar it brings must not replace a picture
      // the survivor already showed, from any source.
      const shown = getContactDtoById(primaryId);
      const showsPicture = (channels: ContactChannel[]) => shown !== undefined
        && assembleContactDto({ ...primary, metadata: shown.metadata }, shown.identities, channels, []).resolvedAvatarUrl !== null;
      const channels = shown?.channels ?? [];
      const showsCountedPicture = showsPicture(channels.filter(({ id }) => !counters.uncounted.has(id)));
      const otherAvatarId = showsCountedPicture ? primaryId : showsPicture(channels) ? uncountedPicture : undefined;
      const lostLinkedIn = mergeIdentities(primaryId, secondary.id, counters);
      const replacedChannels = mergeChannels(primaryId, secondary.id, counters);
      mergeEmailCandidates(primaryId, secondary.id, replacedChannels, counters);
      const leftOut = leaveOutOfMerge([primaryId, secondary.id], heldBy);
      leftOutJobs.push(...leftOut.jobs);
      bumpRows(counters, "dropped", "contactEmployments", leftOut.removed);
      for (const { id } of listContactEmployments(secondary.id)) heldBy.set(id, secondary.id);
      mergeEmployments(primaryId, secondary.id, counters);
      mergePersonas(primaryId, secondary.id, counters);
      mergeRunbooks(primaryId, secondary.id, counters);
      mergeGraphEdges(primaryId, secondary.id, counters);
      mergeNodeEmbeddings("contact", primaryId, secondary.id, counters);
      mergeNodeAttachments(
        "contact",
        primaryId,
        secondary.id,
        counters,
        otherAvatarId,
      );
      // Persona jobs stay on the contact they ran for: moved, they would count as the survivor's
      // newer jobs, and `claimPersonaJobCompletion` would supersede the survivor's own running job.
      // `mergePersonas` moves the personas. Those that could still finish end here, since a
      // completion would write its persona for an archived contact.
      supersedePersonaJobsForMergedContact(secondary.id);
      // Runbook jobs too: the survivor's open job goes on, the secondary's always ends.
      supersedeRunbookJobsForMergedContact(secondary.id);
      repointSimple(primaryId, secondary.id, counters);
      absorbContactFields(primary, secondary);
      tombstone(secondary, primaryId, options);
      if (lostLinkedIn) noteOnContact(secondary.id, LINKEDIN_ACCOUNT_LEFT_KEY);

      merged.push({ contactId: secondary.id, name: secondary.name, status: "merged" });
    }
    // After the loop: each contact that is merged in writes the metadata of the primary as a whole.
    if (!dryRun && merged.some(({ status }) => status === "merged")) noteOnContact(primaryId, CONTACT_MERGED_IN_KEY);
    return primary;
  };

  // It takes the write lock before anything is read. Otherwise a write by another process between that
  // and the first write here would end the merge with an error, or be undone by it.
  const primary = dryRun ? run() : db.transaction(run, { behavior: "immediate" });
  const primaryId = primary.id;

  const didMerge = merged.some((member) => member.status === "merged");
  if (!dryRun && didMerge) {
    // Outside the transaction: both of these read the consolidated rows back and
    // write derived state, and neither should be able to roll the merge back.
    projectWorksAtFromEmployments(primaryId);
    if (autoRecalculateScore) recalcContactEnrichment(primaryId);
  }

  // With several contacts, a later one can bring the same job with a proof.
  const stored = leftOutJobs.length > 0 ? listContactEmployments(primaryId).filter(isSharedEmployment) : [];
  const notStored = leftOutJobs.filter((left) => !stored.some((job) =>
    job.orgId === left.rejectedCompany.orgId && job.startedAt === left.startedAt && job.endedAt === left.endedAt
    && normalizeEmploymentTitle(job.title) === normalizeEmploymentTitle(left.title)));

  const finalScore =
    db.select({ score: contacts.enrichmentScore }).from(contacts).where(eq(contacts.id, primaryId)).get()
      ?.score ?? primary.enrichmentScore;

  return {
    primaryContactId: primaryId,
    primaryContactName: primary.name,
    merged,
    moved: counters.moved,
    dropped: counters.dropped,
    ...(notStored.length > 0 ? { leftOutJobs: notStored } : {}),
    enrichmentScore: finalScore,
    dryRun,
  };
}
