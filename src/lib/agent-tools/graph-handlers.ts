import { withGoalWriteRun } from "@/lib/workflows/goal-tactic-dispatch-outcome";
import {
  addOrgDomainAlias,
  createOrg,
  findOrgByName,
  getOrgByDomain,
  getOrgById,
  getOrgDTO,
  listOrgs,
  recalcOrgEnrichment,
  updateOrg,
} from "@/lib/db/queries/orgs";
import { getContactById } from "@/lib/db/queries/contacts";
import { mergedIntoContactId, resolveSurvivingContactId } from "@/lib/contacts/dedupe/merge";
import { getOrgRelationshipSummary } from "@/lib/db/queries/org-relationships";
import { listOrgPeople } from "@/lib/db/queries/org-people";
import {
  createContactEmployment,
  deleteContactEmployment,
  findRepeatedJob,
  listCurrentJobsAt,
  updateContactEmployment,
} from "@/lib/db/queries/contact-employments";
import { logOrgActivity, listOrgTimeline } from "@/lib/db/queries/org-activities";
import { checkRejection, describeRejection, logUnlinked, removeWorksAtEdges } from "@/lib/orgs/rejected-links";
import { restoreOrgInUse, setOrgArchived } from "@/lib/orgs/archive";
import { resolveSurvivingOrgId } from "@/lib/orgs/tombstone";
import { isEvidenceAddress } from "@/lib/contacts/web-research-page-state";
import {
  generateOrgEmailCandidates,
  getOrgEmailIntelligence,
  inferOrgEmailPatterns,
  setOrgEmailPattern,
} from "@/lib/contacts/email-patterns/intelligence";
import {
  listContactEmailCandidates,
  listOrgEmailCandidates,
  updateEmailCandidate,
  withoutPrivateCandidates,
} from "@/lib/contacts/email-verification/candidates";
import { checkOrgMailDomains } from "@/lib/contacts/email-verification/mail-domains";
import { db } from "@/lib/db/client";
import { withoutNote } from "@/lib/db/import-notes";
import { contactEmailCandidates, contactEmployments, graphEdges, orgs } from "@/lib/db/schema";
import { and, eq, inArray } from "drizzle-orm";
import { listOrgIdentities, upsertOrgIdentity } from "@/lib/db/queries/org-identities";
import { getLaunchById, listLaunches, toLaunchVariantSummary, upsertLaunch } from "@/lib/db/queries/launches";
import { fillPrivateNicheByName, listNiches, upsertNiche } from "@/lib/db/queries/niches";
import { reconcileRoster } from "@/lib/agent-tools/niche-roster";
import { exportNicheMembers } from "@/lib/niches/niche-export";
import { countNicheMembers, giveWay, readNicheCompanies, reportNiche } from "@/lib/niches/niche-report";
import { UNTRUSTED_TEXT_NOTICE } from "@/lib/runbook/research-brief";
import { fillPrivateEntry, listPrivateIds, listPrivateLaunchItemIds } from "@/lib/db/queries/private-entries";
import { semanticSearch } from "@/lib/db/queries/embeddings";
import { getVariantById } from "@/lib/db/queries/variants";
import { upsertVariantUseCase } from "@/lib/writing/variant-use-cases";
import {
  createAndStartSimulationRun,
  completeSimulationRun,
  getSimulationRun,
  listSimulationRuns,
  recordSimulationAgentResults,
} from "@/lib/db/queries/simulations";
import { getNeighbors, upsertGraphEdge } from "@/lib/db/queries/graph";
import { upsertContactConnection } from "@/lib/graph/relationship-edges";
import { followsItsEnds } from "@/lib/db/queries/goal-members";
import { findOtherGoalEvent, findOtherGoalNiche, GOAL_NICHE_EDGE_TYPE } from "@/lib/db/queries/goals";
import {
  EventNotFoundError,
  EventValidationError,
  deleteEvent,
  eventRolesFor,
  getEventById,
  listEventMembers,
  listEvents,
  summarizeEvent,
  upsertEvent,
  type EventSummary,
} from "@/lib/db/queries/events";
import { isProposedInteraction } from "@/lib/db/queries/interaction-proposals";
import { logInteraction, listInteractions, interactionUrl, countInteractionAttachments } from "@/lib/db/queries/interactions";
import { logSeenPost } from "@/lib/db/queries/seen-posts";
import { getNodeDisplayLabel } from "@/lib/embeddings/node-labels";
import { EmbeddingUnavailableError } from "@/lib/embeddings/embed-node";
import { rtxEmbed } from "@/lib/rtx/llm";
import type { ContactEmployment } from "@/lib/db/types";
import type {
  logInteractionSchema,
  listInteractionsSchema,
  logSeenPostSchema,
  queryGraphSchema,
  queryLaunchesSchema,
  exportNicheMembersSchema,
  queryCohortReconciliationSchema,
  queryNicheReportSchema,
  queryNichesSchema,
  queryOrgsSchema,
  getOrgSchema,
  createOrgSchema,
  updateOrgSchema,
  getOrgRelationshipsSchema,
  listOrgContactsSchema,
  linkContactToOrgSchema,
  unlinkContactFromOrgSchema,
  getOrgEmailIntelligenceSchema,
  inferOrgEmailPatternSchema,
  setOrgEmailPatternSchema,
  generateOrgEmailCandidatesSchema,
  listEmailCandidatesSchema,
  updateEmailCandidateSchema,
  addOrgDomainAliasSchema,
  logOrgActivitySchema,
  listOrgActivitySchema,
  followOrgSchema,
  queryOrgIdentitiesSchema,
  semanticSearchSchema,
  upsertOrgIdentitySchema,
  upsertEdgeSchema,
  upsertLaunchSchema,
  upsertNicheSchema,
  upsertVariantSchema,
  createSimulationRunSchema,
  querySimulationsSchema,
  recordSimulationResultsSchema,
  completeSimulationRunSchema,
  calibrateSimulationRunSchema,
  upsertEventSchema,
  queryEventsSchema,
  queryEventMembersSchema,
  deleteEventSchema,
} from "@/lib/agent-tools/graph-schemas";
import { calibrateSimulationRun, serializeCalibration } from "@/lib/db/queries/calibrations";
import { serializeSimulationRun } from "@/lib/serializers/gtm";
import { describeLaunchTexts, readLaunchBefore } from "@/lib/writing/launch-texts-note";
import { assertNoteTexts } from "@/lib/writing/sent-sources";
import {
  describePrivateEntry,
  readEdgeProperties,
  readPrivateEdgeProperties,
  redactPrivateOrg,
  NOT_RECORDED_NOTE,
  PRIVATE_LAUNCH_ITEM,
  PRIVATE_NICHE_COMPANIES_NOTE,
  PRIVATE_NICHE_NOTE,
} from "@/lib/agent-tools/private-data";
import { AgentToolError } from "@/lib/agent-tools/types";
import { ExternalEffectDeniedError } from "@/lib/instance/guard";
import { OrgDomainConflictError, OrgValidationError } from "@/lib/orgs/errors";
import { validateWorkflowRunAndTemplateIds } from "@/lib/db/creation-provenance-input";
import { attachNetworkSnowballHop0Org } from "@/lib/workflows/network-snowball-hop0";
import type { z } from "zod";

export async function handleQueryOrgs(input: z.infer<typeof queryOrgsSchema>) {
  const { nicheId, nicheLink, includeLocalOnly } = input;
  const links = nicheId ? await readNicheCompanies({ nicheId, includeLocalOnly }) : undefined;
  const result = listOrgs({
    ids: links && [...links].flatMap(([id, how]) => (!nicheLink || how.includes(nicheLink) ? [id] : [])),
    missing: input.missing,
    search: input.search,
    page: input.page,
    pageSize: input.pageSize,
    includeLocalOnly: input.includeLocalOnly ?? false,
    stage: input.stage,
    owner: input.owner,
    followed: input.followed,
    tag: input.tag,
    tags: input.tags,
    excludeTags: input.excludeTags,
  });

  return {
    total: result.total,
    ...(links && !includeLocalOnly ? { note: PRIVATE_NICHE_COMPANIES_NOTE } : {}),
    orgs: result.data.map((org) => ({
      id: org.id,
      name: org.name,
      orgType: org.orgType,
      domain: org.domain,
      website: org.website,
      industry: org.industry,
      companySize: org.companySize,
      accountStage: org.accountStage,
      ownerContactId: org.ownerContactId,
      tags: (() => {
        try {
          const parsed: unknown = JSON.parse(org.tags ?? "[]");
          return Array.isArray(parsed) ? parsed.filter((tag): tag is string => typeof tag === "string") : [];
        } catch {
          return [];
        }
      })(),
      enrichmentScore: org.enrichmentScore,
      scope: org.scope,
      ...(links ? { inNiche: links.get(org.id) } : {}),
    })),
  };
}

/** The counts of a niche (#748). A private niche answers as one that isn't there. */
export async function handleQueryNicheReport({ nicheId, includeLocalOnly }: z.infer<typeof queryNicheReportSchema>) {
  return {
    ...(await reportNiche({ nicheId, includeLocalOnly })),
    evidenceNote: NOT_RECORDED_NOTE,
    ...(includeLocalOnly ? {} : { note: PRIVATE_NICHE_NOTE }),
  };
}

/** A list of people and companies against the members of a niche (#748). A row that only private entries fit answers like an unknown one. */
export async function handleQueryCohortReconciliation(input: z.infer<typeof queryCohortReconciliationSchema>) {
  return { ...(await reconcileRoster(input)), ...(input.includeLocalOnly ? {} : { note: PRIVATE_NICHE_NOTE }) };
}

/** The members of a niche, to compare two exports (#748). */
export async function handleExportNicheMembers(input: z.infer<typeof exportNicheMembersSchema>) {
  return {
    ...(await exportNicheMembers(input)),
    notice: UNTRUSTED_TEXT_NOTICE,
    ...(input.includeLocalOnly ? {} : { note: PRIVATE_NICHE_NOTE }),
  };
}

function requireOrg(orgId: string) {
  const org = getOrgById(orgId);
  if (!org) throw new AgentToolError("NOT_FOUND", "Company not found");
  return org;
}

export async function handleGetOrgRelationships(
  input: z.infer<typeof getOrgRelationshipsSchema>,
) {
  const org = requireOrg(input.orgId);
  if (org.scope === "local_only" && !input.includeLocalOnly) return redactPrivateOrg(org.id);
  return getOrgRelationshipSummary(input.orgId, {
    includeLocalOnly: input.includeLocalOnly ?? false,
    sharedCountsOnly: true,
  });
}

export async function handleListOrgContacts(input: z.infer<typeof listOrgContactsSchema>) {
  const org = requireOrg(input.orgId);
  if (org.scope === "local_only" && !input.includeLocalOnly) {
    return { total: 0, people: [], ...redactPrivateOrg(org.id) };
  }
  const result = listOrgPeople(input.orgId, {
    q: input.q,
    employment: input.employment,
    band: input.band,
    sort: input.sort,
    dir: input.dir,
    page: input.page,
    pageSize: input.pageSize,
    includeLocalOnly: input.includeLocalOnly ?? false,
    sharedEmailsOnly: true,
  });
  return { total: result.total, people: result.data };
}

export async function handleLinkContactToOrg(input: z.infer<typeof linkContactToOrgSchema>) {
  const org = requireOrg(input.orgId);
  if (!getContactById(input.contactId)) throw new AgentToolError("NOT_FOUND", "Contact not found");
  const rejectedCompany = checkRejection(input, { showPrivate: false });
  if (rejectedCompany) {
    return { changed: false, employment: null, rejectedCompany, message: describeRejection(rejectedCompany) };
  }
  const current = listCurrentJobsAt(input.contactId, input.orgId);
  if (current.length > 0 && (input.isCurrent ?? true)) return answerStoredJob(current, org.scope, input);
  const employment = createContactEmployment({
    contactId: input.contactId,
    orgId: input.orgId,
    title: input.title,
    isCurrent: input.isCurrent ?? true,
    startedAt: input.startedAt,
    source: "agent:link_contact_to_org",
  });
  recalcOrgEnrichment(input.orgId);
  logOrgActivity({
    orgId: input.orgId,
    contactId: input.contactId,
    activityType: "contact_linked",
    title: "Person linked to company",
    source: "agent:link_contact_to_org",
    dedupeKey: `contact_linked:${employment.id}`,
  });
  return { changed: true, employment: withoutNote(employment), message: "Contact linked to company." };
}

/**
 * A link to a company where the contact has a current job already: nothing is written. The answer has
 * the same form for a private job and no id of the job, and a title or start is compared only with
 * shared ones, so that it tells nothing of a private job but that there is one.
 */
function answerStoredJob(
  jobs: ContactEmployment[],
  orgScope: string,
  { orgId, contactId, title, startedAt }: z.infer<typeof linkContactToOrgSchema>,
) {
  const shared = orgScope === "local_only" ? [] : jobs.filter((job) => job.scope === "shared");
  const isRepeated = shared.length > 0
    ? findRepeatedJob(shared, { title, startedAt }) !== undefined
    : !title && startedAt == null;
  if (!isRepeated) throw new AgentToolError("CONFLICT", "A current employment already exists");
  return {
    changed: false,
    employment: { contactId, orgId, isCurrent: true },
    message: "The contact already has a current job at this company. Nothing was changed.",
  };
}

export async function handleUnlinkContactFromOrg(
  input: z.infer<typeof unlinkContactFromOrgSchema>,
) {
  requireOrg(input.orgId);
  const mode = input.mode ?? "remove";
  const reason = input.reason || undefined;
  const isRejection = mode === "remove" && reason !== undefined;
  // The id of a merged company: the company that was kept is rejected.
  const orgIds = isRejection ? [...new Set([input.orgId, resolveSurvivingOrgId(input.orgId)])] : [input.orgId];
  const rows = db.select().from(contactEmployments).where(and(
    inArray(contactEmployments.orgId, orgIds),
    eq(contactEmployments.contactId, input.contactId),
  )).all();
  if (!rows.length && !isRejection) throw new AgentToolError("NOT_FOUND", "Employment not found");
  if (!rows.length) {
    const contact = getContactById(input.contactId);
    if (!contact) throw new AgentToolError("NOT_FOUND", "Contact not found");
    // The person goes on in the contact that was kept, so an entry on this one would reject nothing.
    const into = mergedIntoContactId(contact.metadata) && resolveSurvivingContactId(input.contactId);
    if (into) {
      throw new AgentToolError("NOT_FOUND", `Contact ${input.contactId} was merged into ${into}; use ${into} instead.`, { contactId: input.contactId, mergedIntoContactId: into });
    }
  }
  // One transaction, so that no job goes without its reason.
  db.transaction(() => {
    if (mode === "mark_former") {
      const endedAt = Math.floor(Date.now() / 1000);
      for (const row of rows.filter((row) => row.isCurrent)) {
        updateContactEmployment(row.id, { isCurrent: false, endedAt });
      }
    } else {
      for (const row of rows) deleteContactEmployment(row.id);
      if (isRejection) for (const orgId of orgIds) removeWorksAtEdges({ contactId: input.contactId, orgId });
    }
    for (const orgId of orgIds) recalcOrgEnrichment(orgId);
    // Of a mark, the jobs that it ended, if there were any.
    const ended = mode === "mark_former" ? rows.filter((row) => row.isCurrent) : [];
    logUnlinked({ ...input, orgId: orgIds.at(-1)!, mode, reason, by: "agent", jobs: ended.length > 0 ? ended : rows });
  });
  const sent = [...new Set((input.evidenceUrls ?? []).map((page) => page.trim()))];
  const unusable = sent.filter((page) => !isEvidenceAddress(page));
  const more = mode === "mark_former" ? sent.filter(isEvidenceAddress).slice(1) : [];
  const warnings: string[] = [];
  if (input.reason === "") warnings.push("reason not stored: it has no text, so it rejects nothing");
  if (reason === undefined && (input.evidenceUrls ?? input.scope) !== undefined) {
    warnings.push("evidenceUrls and scope not stored: they need a reason");
  } else if (unusable.length > 0) {
    warnings.push(`evidenceUrls not stored, because they can't be used as evidence: ${unusable.map((page) => page || "(no text)").join(", ")}`);
  }
  if (reason !== undefined && more.length > 0) warnings.push(`evidenceUrls not stored, because mark_former keeps only the first: ${more.join(", ")}`);
  return {
    orgId: input.orgId,
    contactId: input.contactId,
    mode,
    ...(isRejection ? { rejected: true } : {}),
    message: isRejection ? "Company link updated. The company is rejected for this contact." : "Company link updated.",
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export async function handleGetOrgEmailIntelligence(
  input: z.infer<typeof getOrgEmailIntelligenceSchema>,
) {
  const org = requireOrg(input.orgId);
  if (org.scope === "local_only" && !input.includeLocalOnly) return redactPrivateOrg(org.id);
  return getOrgEmailIntelligence(input.orgId, { sharedOnly: !input.includeLocalOnly });
}

export async function handleInferOrgEmailPattern(
  input: z.infer<typeof inferOrgEmailPatternSchema>,
) {
  const org = requireOrg(input.orgId);
  const result = inferOrgEmailPatterns(input.orgId);
  if (input.checkMail && result.canInfer) await checkOrgMailDomains(input.orgId);
  if (org.scope === "local_only") return redactPrivateOrg(org.id);
  return result.canInfer ? getOrgEmailIntelligence(input.orgId, { sharedOnly: true }) : result;
}

export async function handleSetOrgEmailPattern(input: z.infer<typeof setOrgEmailPatternSchema>) {
  const org = requireOrg(input.orgId);
  try {
    setOrgEmailPattern(input.orgId, {
      pattern: input.pattern,
      clear: input.clear,
      evidenceUrl: input.evidenceUrl,
      source: input.evidenceUrl ? "agent:evidence" : "agent:override",
    });
    return org.scope === "local_only"
      ? redactPrivateOrg(org.id)
      : getOrgEmailIntelligence(input.orgId, { sharedOnly: true });
  } catch (error) {
    throw new AgentToolError(
      "VALIDATION_ERROR",
      error instanceof Error ? error.message : "Invalid email pattern",
    );
  }
}

export async function handleGenerateOrgEmailCandidates(
  input: z.infer<typeof generateOrgEmailCandidatesSchema>,
) {
  requireOrg(input.orgId);
  return generateOrgEmailCandidates(input.orgId, { contactIds: input.contactIds, sharedOnly: true });
}

export async function handleListEmailCandidates(input: z.infer<typeof listEmailCandidatesSchema>) {
  const rows = input.contactId
    ? listContactEmailCandidates(input.contactId, { includePredicted: input.includePredicted })
      .filter((candidate) => (
        (!input.orgId || candidate.orgId === input.orgId)
        && (!input.status || candidate.status === input.status)
      ))
    : listOrgEmailCandidates(input.orgId!, { status: input.status, includePredicted: input.includePredicted });
  const data = input.includeLocalOnly ? rows : withoutPrivateCandidates(rows);
  return { data, total: data.length };
}

export async function handleUpdateEmailCandidate(
  input: z.infer<typeof updateEmailCandidateSchema>,
) {
  try {
    const candidate = await updateEmailCandidate(input.candidateId, {
      action: input.action,
      address: input.address,
      evidenceUrl: input.evidenceUrl,
      note: input.note,
      actor: "agent",
    });
    if (!candidate) throw new AgentToolError("NOT_FOUND", "Email candidate not found");
    // An address at a private company is private with it.
    if (candidate.orgId && getOrgById(candidate.orgId)?.scope === "local_only") {
      return { id: candidate.id, status: candidate.status, redacted: true as const };
    }
    return candidate;
  } catch (error) {
    if (error instanceof AgentToolError || error instanceof ExternalEffectDeniedError) throw error;
    throw new AgentToolError("CONFLICT", error instanceof Error ? error.message : "Candidate update failed");
  }
}

export async function handleAddOrgDomainAlias(input: z.infer<typeof addOrgDomainAliasSchema>) {
  requireOrg(input.orgId);
  try {
    return addOrgDomainAlias(input.orgId, input.domain, "agent:add_org_domain_alias");
  } catch (error) {
    if (error instanceof OrgValidationError) {
      throw new AgentToolError("VALIDATION_ERROR", error.message, error.details);
    }
    if (error instanceof OrgDomainConflictError) {
      throw new AgentToolError("CONFLICT", error.message, { domain: error.domain, orgId: error.orgId });
    }
    throw error;
  }
}

export async function handleLogOrgActivity(input: z.infer<typeof logOrgActivitySchema>) {
  requireOrg(input.orgId);
  const { includeLocalOnly, ...entry } = input;
  const { activity, created } = logOrgActivity({ ...entry, source: "agent:signal_scan" });
  if (created || includeLocalOnly || activity.scope !== "local_only") return { activity, created };
  return {
    activity: { id: activity.id, orgId: input.orgId, scope: activity.scope, redacted: true as const },
    created,
    message: "This entry is in Signals already and is private. Nothing was written. includeLocalOnly: true returns it.",
  };
}

export async function handleListOrgActivity(input: z.infer<typeof listOrgActivitySchema>) {
  requireOrg(input.orgId);
  return listOrgTimeline(input.orgId, {
    category: input.category,
    types: input.types,
    since: input.since,
    page: input.page,
    pageSize: input.pageSize,
    includeLocalOnly: input.includeLocalOnly ?? false,
  });
}

export async function handleFollowOrg(input: z.infer<typeof followOrgSchema>) {
  requireOrg(input.orgId);
  const now = Math.floor(Date.now() / 1000);
  const followedAt = input.follow ? now : null;
  db.update(orgs).set({ followedAt, updatedAt: now }).where(eq(orgs.id, input.orgId)).run();
  logOrgActivity({
    orgId: input.orgId,
    activityType: input.follow ? "followed" : "unfollowed",
    title: input.follow ? "Company followed" : "Company unfollowed",
    source: "agent:follow_org",
    dedupeKey: `${input.follow ? "followed" : "unfollowed"}:${input.orgId}:${now}`,
  });
  return { followedAt };
}

export async function handleGetOrg(input: z.infer<typeof getOrgSchema>) {
  try {
    const id = input.orgId ?? (input.domain ? getOrgByDomain(input.domain)?.id : undefined);
    const org = id ? getOrgDTO(id) : undefined;
    if (!org) throw new AgentToolError("NOT_FOUND", "Company not found");
    return org.scope === "local_only" && !input.includeLocalOnly ? redactPrivateOrg(org.id) : org;
  } catch (error) {
    if (error instanceof OrgValidationError) {
      throw new AgentToolError("VALIDATION_ERROR", error.message, error.details);
    }
    throw error;
  }
}

export async function handleCreateOrg(input: z.infer<typeof createOrgSchema>) {
  try {
    const resolvedIds = validateWorkflowRunAndTemplateIds({
      workflowRunId: input.workflowRunId,
      templateId: input.templateId,
    });
    const {
      workflowRunId: _runId, templateId: _templateId, observedRole: _role, includeLocalOnly, ...sent
    } = input;
    const known = findOrgByName(input.name);
    const org = createOrg({
      ...sent,
      source: "agent",
      provenance: {
        tag: "agent:create_org",
        workflowRunId: resolvedIds.workflowRunId,
        templateId: resolvedIds.templateId,
      },
    });
    attachNetworkSnowballHop0Org(
      resolvedIds.workflowRunId ?? undefined,
      org.id,
      input.observedRole,
    );
    if (org.scope === "local_only" && !includeLocalOnly) {
      const { tags, ...fields } = sent;
      const { kept } = fillPrivateEntry(known?.id === org.id ? known : org, {
        ...fields,
        tags: tags && JSON.stringify(tags),
      });
      return describePrivateEntry(org.id, sent, kept);
    }
    return getOrgDTO(org.id)!;
  } catch (error) {
    if (error instanceof OrgValidationError) {
      throw new AgentToolError("VALIDATION_ERROR", error.message, error.details);
    }
    if (error instanceof OrgDomainConflictError) {
      attachNetworkSnowballHop0Org(input.workflowRunId, error.orgId, input.observedRole);
      throw new AgentToolError("CONFLICT", error.message, {
        domain: error.domain,
        orgId: error.orgId,
      });
    }
    throw error;
  }
}

export async function handleUpdateOrg(input: z.infer<typeof updateOrgSchema>) {
  const { orgId, workflowRunId, fieldSources, archived, archiveReason, includeLocalOnly, ...patch } = input;
  const fieldsUpdated = Object.entries(patch)
    .filter(([, value]) => value !== undefined)
    .map(([field]) => field);
  try {
    const [updated, archive] = db.transaction(() => {
      const org = updateOrg(orgId, patch, {
        source: "agent",
        tag: workflowRunId ? "agent:enrich_org" : "agent:update_org",
        workflowRunId,
        fieldSources,
      });
      return [org, org && archived !== undefined
        ? setOrgArchived(orgId, { archived, reason: archiveReason, showPrivate: includeLocalOnly ?? false }, { source: "agent:update_org", workflowRunId })
        : undefined] as const;
    });
    if (!updated) throw new AgentToolError("NOT_FOUND", "Company not found");
    const linked = archive?.linkedPeople ?? [];
    const warnings = [
      ...(linked.length > 0 ? [`archived not stored: ${linked.length} linked ${linked.length === 1 ? "person" : "people"}. Remove each with unlink_contact_from_org and a reason first.`] : []),
      ...(archive?.mergedInto && !archived ? [`archived not stored: the company was merged into ${archive.mergedInto}`] : []),
      ...(archiveReason && !archived ? ["archiveReason not stored: it needs archived: true"] : []),
      ...(archiveReason && archived && archive?.mergedInto ? [`archiveReason not stored: the company was merged into ${archive.mergedInto}`] : []),
    ];
    return {
      org: updated.scope === "local_only" ? redactPrivateOrg(orgId) : getOrgDTO(orgId)!,
      fieldsUpdated: archive && archive.archived === archived && !archive.mergedInto ? [...fieldsUpdated, "archived"] : fieldsUpdated,
      ...(archive ? { archived: archive.archived } : {}),
      ...(linked.length > 0 ? { linkedPeople: linked } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  } catch (error) {
    if (error instanceof OrgValidationError) {
      throw new AgentToolError("VALIDATION_ERROR", error.message, error.details);
    }
    if (error instanceof OrgDomainConflictError) {
      throw new AgentToolError("CONFLICT", error.message, {
        domain: error.domain,
        orgId: error.orgId,
      });
    }
    throw error;
  }
}

/** Leaves out the edges that are private with one of their ends, whatever scope the edge itself has. */
function withoutPrivateEnds<
  T extends { edgeType: string; srcType: string; srcId: string; dstType: string; dstId: string },
>(edges: T[]): T[] {
  const ids = { niche: [] as string[], org: [] as string[], launch: [] as string[] };
  const hasList = (type: string): type is keyof typeof ids => type in ids;
  for (const edge of edges) {
    if (!followsItsEnds(edge)) continue;
    if (hasList(edge.srcType)) ids[edge.srcType].push(edge.srcId);
    if (hasList(edge.dstType)) ids[edge.dstType].push(edge.dstId);
  }
  const hidden = {
    niche: listPrivateIds("niche", ids.niche),
    org: listPrivateIds("org", ids.org),
    launch: listPrivateIds("launch", ids.launch),
  };
  const isPrivate = (type: string, id: string) => hasList(type) && hidden[type].has(id);
  return edges.filter(
    (edge) => !followsItsEnds(edge)
      || !(isPrivate(edge.srcType, edge.srcId) || isPrivate(edge.dstType, edge.dstId)),
  );
}

export async function handleQueryGraph(input: z.infer<typeof queryGraphSchema>) {
  const includeLocalOnly = input.includeLocalOnly ?? false;
  const neighbors = getNeighbors(input.nodeType, input.nodeId, {
    edgeTypes: input.edgeTypes,
    direction: input.direction,
    includeLocalOnly,
  });
  const edges = includeLocalOnly ? neighbors : withoutPrivateEnds(neighbors);

  return {
    nodeType: input.nodeType,
    nodeId: input.nodeId,
    edgeCount: edges.length,
    edges: edges.map((edge) => ({
      id: edge.id,
      edgeType: edge.edgeType,
      srcType: edge.srcType,
      srcId: edge.srcId,
      dstType: edge.dstType,
      dstId: edge.dstId,
      weight: edge.weight,
      properties: readEdgeProperties(edge.properties),
      ...(includeLocalOnly && edge.propertiesPrivate
        ? { propertiesPrivate: readPrivateEdgeProperties(edge.propertiesPrivate) }
        : {}),
      scope: edge.scope,
    })),
  };
}

export async function handleUpsertEdge(input: z.infer<typeof upsertEdgeSchema>) {
  if (["sourced_from", "derived_from", "adapted_from", "materialized_as", "published_as"].includes(input.edgeType)) {
    throw new AgentToolError("CONFLICT",
      input.edgeType === "published_as"
        ? "published_as edges are created only via upsert_variant publish flow"
        : `${input.edgeType} edges are created only by the Signals writing lifecycle`,
    );
  }

  assertEventEdgeAllowed(input);
  if (
    input.edgeType === GOAL_NICHE_EDGE_TYPE &&
    input.srcType === "goal" &&
    input.dstType === "event" &&
    findOtherGoalEvent(input.srcId, input.dstId)
  ) {
    throw new AgentToolError(
      "CONFLICT",
      `Goal ${input.srcId} already targets another event, and a goal targets at most one. Use upsert_goal with eventId to replace the link.`,
    );
  }

  if (
    input.edgeType === GOAL_NICHE_EDGE_TYPE &&
    input.srcType === "goal" &&
    input.dstType === "niche" &&
    findOtherGoalNiche(input.srcId, input.dstId)
  ) {
    throw new AgentToolError(
      "CONFLICT",
      `Goal ${input.srcId} already targets another niche, and a goal targets at most one. Use upsert_goal with nicheId to replace the link.`,
    );
  }

  const isLinkToCompany = input.edgeType === "works_at" && input.srcType === "contact" && input.dstType === "org";
  const rejectedCompany = isLinkToCompany
    ? checkRejection({ contactId: input.srcId, orgId: input.dstId }, { showPrivate: input.includeLocalOnly ?? false })
    : undefined;
  if (rejectedCompany) {
    const { edgeType, srcType, srcId, dstType, dstId } = input;
    return { stored: false, edgeType, srcType, srcId, dstType, dstId, rejectedCompany, message: describeRejection(rejectedCompany) };
  }

  const contactRelationship = input.srcType === "contact" && input.dstType === "contact";
  const left: string[] | undefined = input.includeLocalOnly ? undefined : [];
  const edgeInput = {
    srcType: input.srcType,
    srcId: input.srcId,
    dstType: input.dstType,
    dstId: input.dstId,
    edgeType: input.edgeType,
    weight: input.weight,
    properties: input.properties ? JSON.stringify(input.properties) : undefined,
    propertiesPrivate: input.propertiesPrivate
      ? JSON.stringify(input.propertiesPrivate)
      : undefined,
    scope: input.scope,
    keepPrivate: left,
    hasPrivateEnd: left !== undefined && withoutPrivateEnds([input]).length === 0,
    source: contactRelationship && ["connected_to", "follows"].includes(input.edgeType)
      ? "agent:upsert_edge" : input.source ?? "agent",
  };
  // What a repeated call doesn't change is no news for an archived company.
  const readLink = () => JSON.stringify(db.select({
    scope: graphEdges.scope, weight: graphEdges.weight, properties: graphEdges.properties, more: graphEdges.propertiesPrivate, source: graphEdges.source,
  }).from(graphEdges).where(and(
    eq(graphEdges.edgeType, input.edgeType), eq(graphEdges.srcType, input.srcType), eq(graphEdges.srcId, input.srcId),
    eq(graphEdges.dstType, input.dstType), eq(graphEdges.dstId, input.dstId),
  )).get());
  const before = isLinkToCompany ? readLink() : undefined;
  const edge = contactRelationship && input.edgeType === "connected_to"
    ? upsertContactConnection(input.srcId, input.dstId, { ...edgeInput, preservePrivate: left !== undefined })
    : upsertGraphEdge(edgeInput);
  if (isLinkToCompany && edge.scope === "shared" && readLink() !== before) restoreOrgInUse(input.dstId, "Somebody was linked", { source: "agent:upsert_edge" });
  // The source is this tool's own unless the call names one.
  const kept = (left ?? []).filter((field) => field !== "source" || input.source !== undefined);
  if (input.scope === "shared" && edge.scope === "local_only") kept.push("scope");

  return {
    id: edge.id,
    edgeType: edge.edgeType,
    srcType: edge.srcType,
    srcId: edge.srcId,
    dstType: edge.dstType,
    dstId: edge.dstId,
    scope: edge.scope,
    ...(kept.length > 0 ? { kept } : {}),
    message: kept.length > 0
      ? `Graph edge upserted. ${edge.scope === "local_only" ? "This edge is private (scope: local_only)." : "This edge belongs to a private entry."} Left as it was: ${kept.join(", ")}.${left ? " includeLocalOnly: true lets a write replace its values." : ""}`
      : "Graph edge upserted.",
  };
}

/**
 * Edges and events (#564): into an event go only the member roles (contact registered_for |
 * attended | spoke_at | judged, org sponsored | organized) and a goal's `targets`. Nothing leaves
 * an event.
 */
function assertEventEdgeAllowed(input: Pick<z.infer<typeof upsertEdgeSchema>, "srcType" | "dstType" | "edgeType">) {
  if (input.srcType === "event") {
    throw new AgentToolError(
      "VALIDATION_ERROR",
      "No edge starts at an event. Link members to the event instead: contact or org → event with its role.",
    );
  }
  if (input.dstType !== "event") return;
  if (input.srcType === "goal" && input.edgeType === GOAL_NICHE_EDGE_TYPE) return;
  const roles = eventRolesFor(input.srcType);
  if (roles.includes(input.edgeType as never)) return;
  throw new AgentToolError(
    "VALIDATION_ERROR",
    roles.length
      ? `A ${input.srcType} → event edge must be one of ${roles.join(", ")}, not "${input.edgeType}".`
      : `A ${input.srcType} can't link to an event. Into an event go contact roles (registered_for, attended, spoke_at, judged), org roles (sponsored, organized) and goal targets.`,
  );
}

function eventError(error: unknown): never {
  if (error instanceof EventValidationError) throw new AgentToolError("VALIDATION_ERROR", error.message);
  if (error instanceof EventNotFoundError) throw new AgentToolError("NOT_FOUND", error.message);
  throw error;
}

function serializeEvent(event: EventSummary) {
  return {
    id: event.id,
    name: event.name,
    startsAt: event.startsAt,
    endsAt: event.endsAt,
    timezone: event.timezone,
    phase: event.phase,
    status: event.status,
    venue: event.venue,
    provider: event.provider,
    sourceUrl: event.sourceUrl,
    description: event.description,
    scope: event.scope,
    organizers: event.organizers,
    roleCounts: event.roleCounts,
    createdAt: event.createdAt,
    updatedAt: event.updatedAt,
  };
}

export async function handleUpsertEvent(input: z.infer<typeof upsertEventSchema>) {
  let result;
  try {
    const { includeLocalOnly, ...event } = input;
    result = upsertEvent(event, { keepPrivate: !includeLocalOnly });
  } catch (error) {
    eventError(error);
  }
  if (!result.created && result.event.scope === "local_only" && !input.includeLocalOnly) {
    return describePrivateEntry(result.event.id, input, result.kept);
  }
  return {
    ...serializeEvent(summarizeEvent(result.event)),
    created: result.created,
    ...(result.kept.length > 0 ? { kept: result.kept } : {}),
    message: result.created
      ? `Event "${result.event.name}" created.`
      : `Event "${result.event.name}" updated.${result.kept.length > 0 ? ` Left as it was: ${result.kept.join(", ")}.` : ""}`,
  };
}

export async function handleQueryEvents(input: z.infer<typeof queryEventsSchema>) {
  const result = listEvents({
    id: input.id,
    search: input.search,
    phase: input.phase,
    provider: input.provider,
    status: input.status,
    page: input.page,
    pageSize: input.pageSize,
    includeLocalOnly: input.includeLocalOnly ?? false,
  });
  return { total: result.total, events: result.data.map(serializeEvent) };
}

export async function handleQueryEventMembers(input: z.infer<typeof queryEventMembersSchema>) {
  const event = getEventById(input.eventId);
  if (!event) throw new AgentToolError("NOT_FOUND", `Event ${input.eventId} not found.`);
  // A local_only event is hidden from query_events unless includeLocalOnly; the same holds here.
  if (event.scope === "local_only" && !input.includeLocalOnly) {
    throw new AgentToolError(
      "NOT_FOUND",
      `Event ${input.eventId} not found among shared events; it is local_only, so pass includeLocalOnly: true.`,
    );
  }
  if (input.employment && !input.orgId) {
    throw new AgentToolError("VALIDATION_ERROR", "employment filters by the employment at orgId; pass orgId with it.");
  }
  if (input.orgId && !getOrgById(input.orgId)) {
    throw new AgentToolError("NOT_FOUND", `Organization ${input.orgId} not found.`);
  }
  let result;
  try {
    result = listEventMembers({ ...input });
  } catch (error) {
    eventError(error);
  }
  return {
    total: result.total,
    event: serializeEvent(summarizeEvent(event, undefined, { includeLocalOnly: input.includeLocalOnly ?? false })),
    members: result.members,
  };
}

export async function handleDeleteEvent(input: z.infer<typeof deleteEventSchema>) {
  const event = getEventById(input.id);
  if (!event) throw new AgentToolError("NOT_FOUND", `Event ${input.id} not found.`);
  const result = deleteEvent(input.id);
  return {
    ...result,
    id: input.id,
    message: `Event ${event.scope === "local_only" ? "" : `"${event.name}" `}deleted with ${result.edgesRemoved} link(s). Its contacts, orgs and goals are unchanged.`,
  };
}

export async function handleLogSeenPost(input: z.infer<typeof logSeenPostSchema>) {
  if (!getContactById(input.contactId)) {
    throw new AgentToolError("NOT_FOUND", `Contact not found: ${input.contactId}`);
  }
  const { includeLocalOnly, ...post } = input;
  const result = logSeenPost({ ...post, source: "agent" });
  if (result.created || includeLocalOnly || result.seenPost.scope !== "local_only") return result;
  const kept = (["excerpt", "seenAt", "scope"] as const).filter((field) =>
    field === "scope" ? input.scope === "shared" : input[field] !== undefined);
  return {
    seenPost: { id: result.seenPost.id, contactId: input.contactId, url: input.url, scope: "local_only" as const, redacted: true as const },
    created: false,
    excerptTruncated: false,
    kept,
    message: `This post is in Signals already and is private, so it stays as it was (${kept.join(", ")}). Its id is all you need to cite it. includeLocalOnly: true returns what is stored.`,
  };
}

export async function handleLogInteraction(input: z.infer<typeof logInteractionSchema>) {
  const interaction = withGoalWriteRun(input.interactionType === "connection_accepted" ? input.runId : undefined, () => logInteraction({
    contactId: input.contactId,
    interactionType: input.interactionType,
    url: input.url,
    platform: input.platform,
    occurredAt: input.occurredAt,
    orgId: input.orgId,
    direction: input.direction,
    summary: input.summary,
    isMeaningful: input.isMeaningful,
    scope: input.scope,
    contentItemId: input.contentItemId,
    attachmentIds: input.attachmentIds,
    metadata: input.metadata,
    proposal: input.proposal,
    source: "agent",
  }));

  return {
    id: interaction.id,
    contactId: interaction.contactId,
    interactionType: interaction.interactionType,
    direction: interaction.direction,
    platform: interaction.platform,
    url: interactionUrl(interaction),
    occurredAt: interaction.occurredAt,
    scope: interaction.scope,
    ...(isProposedInteraction(interaction.metadata) ? { proposal: true } : {}),
    attachmentCount: countInteractionAttachments(interaction.id),
    message: "Interaction logged.",
  };
}

export async function handleListInteractions(input: z.infer<typeof listInteractionsSchema>) {
  if (!getContactById(input.contactId)) {
    throw new AgentToolError("NOT_FOUND", `Contact not found: ${input.contactId}`);
  }
  const result = listInteractions(input);
  return {
    total: result.total,
    interactions: result.interactions.map((interaction) => ({
      id: interaction.id,
      contactId: interaction.contactId,
      interactionType: interaction.interactionType,
      direction: interaction.direction,
      summary: interaction.summary,
      platform: interaction.platform,
      url: interactionUrl(interaction),
      occurredAt: interaction.occurredAt,
      scope: interaction.scope,
      ...(isProposedInteraction(interaction.metadata) ? { proposal: true } : {}),
    })),
  };
}

export async function handleQueryNiches(input: z.infer<typeof queryNichesSchema>) {
  const result = listNiches({
    id: input.id,
    search: input.search,
    status: input.status,
    page: input.page,
    pageSize: input.pageSize,
    includeLocalOnly: input.includeLocalOnly ?? false,
  });

  const niches = [];
  for (const niche of result.data) {
    niches.push({
      id: niche.id,
      name: niche.name,
      slug: niche.slug,
      nicheType: niche.nicheType,
      status: niche.status,
      scope: niche.scope,
      memberCount: countNicheMembers({ nicheId: niche.id, includeLocalOnly: input.includeLocalOnly }),
    });
    // react-doctor-disable-next-line react-doctor/async-await-in-loop -- each count blocks, and other requests get their turn before the next one
    await giveWay();
  }
  return { total: result.total, niches };
}

export async function handleUpsertNiche(input: z.infer<typeof upsertNicheSchema>) {
  const met = input.id || input.includeLocalOnly ? undefined : fillPrivateNicheByName(input);
  if (met) return describePrivateEntry(met.id, input, met.kept);
  const niche = upsertNiche({
    id: input.id,
    name: input.name,
    description: input.description,
    nicheType: input.nicheType,
    status: input.status,
    scope: input.scope,
    source: "agent",
    metadata: input.metadata,
  });
  if (input.id && niche.scope === "local_only" && !input.includeLocalOnly) {
    return describePrivateEntry(niche.id, input);
  }

  return {
    id: niche.id,
    name: niche.name,
    slug: niche.slug,
    status: niche.status,
    scope: niche.scope,
    message: "Niche upserted.",
  };
}

export async function handleQueryLaunches(input: z.infer<typeof queryLaunchesSchema>) {
  const result = listLaunches({
    search: input.search,
    status: input.status,
    page: input.page,
    pageSize: input.pageSize,
    includeLocalOnly: input.includeLocalOnly ?? false,
  });

  return {
    total: result.total,
    launches: result.data.map((launch) => ({
      id: launch.id,
      name: launch.name,
      status: launch.status,
      primaryPlatform: launch.primaryPlatform,
      scope: launch.scope,
      variants: launch.variants.map(toLaunchVariantSummary),
      goalIds: launch.goalIds,
    })),
  };
}

export async function handleUpsertLaunch(input: z.infer<typeof upsertLaunchSchema>) {
  const write = () => upsertLaunch({
    id: input.id,
    name: input.name,
    brief: input.brief,
    status: input.status,
    primaryPlatform: input.primaryPlatform,
    audienceSpec: input.audienceSpec,
    workflowTemplateId: input.workflowTemplateId,
    scope: input.scope,
    metadata: input.metadata,
    launchedAt: input.launchedAt,
    completedAt: input.completedAt,
    writingScopeToken: input.writingScopeToken,
  });
  if (input.id === undefined) assertNoteTexts(input, null);
  // What the answer says about the launch before this call is read under the lock of the write.
  const { before, launch } = input.id === undefined ? { before: null, launch: write() } : db.transaction(() => {
    const stored = getLaunchById(input.id!);
    assertNoteTexts(input, stored ?? null);
    return { before: stored ? readLaunchBefore(stored, input, input.includeLocalOnly ?? false) : null, launch: write() };
  }, { behavior: "immediate" });

  const { texts, sentences } = describeLaunchTexts({ before, after: launch, sent: input, includeLocalOnly: input.includeLocalOnly ?? false });
  return {
    id: launch.id,
    name: launch.name,
    // A private launch shows only what this call sent.
    ...(input.id && launch.scope === "local_only" && !input.includeLocalOnly && input.status === undefined
      ? {}
      : { status: launch.status }),
    scope: launch.scope,
    ...(launch.writing ? { writing: launch.writing } : {}),
    ...(texts ? { texts } : {}),
    message: ["Launch upserted.", ...sentences].join(" "),
  };
}

export async function handleUpsertVariant(input: z.infer<typeof upsertVariantSchema>) {
  const variant = await upsertVariantUseCase({
    id: input.id,
    launchId: input.launchId,
    label: input.label,
    variantType: input.variantType,
    body: input.body,
    contentItemId: input.contentItemId,
    status: input.status,
    predictedScore: input.predictedScore,
    predictionConfidence: input.predictionConfidence,
    predictedMetrics: input.predictedMetrics,
    predictionModel: input.predictionModel,
    simulatedAt: input.simulatedAt,
    generationModel: input.generationModel,
    generationMetadata: input.generationMetadata,
    metadata: input.metadata,
    platform: input.platform,
    publishedAt: input.publishedAt,
  });

  return {
    id: variant.id,
    launchId: variant.launchId,
    status: variant.status,
    contentItemId: variant.contentItemId,
    ...(variant.writing !== undefined ? { writing: variant.writing } : {}),
    ...(variant.created !== undefined ? { created: variant.created } : {}),
    ...(variant.lineageEdges ? { lineageEdges: variant.lineageEdges } : {}),
    message: "Variant upserted.",
  };
}

export async function handleSemanticSearch(input: z.infer<typeof semanticSearchSchema>) {
  const embedResult = await rtxEmbed([input.query]);
  if (!embedResult.success) {
    throw new EmbeddingUnavailableError(embedResult.code, embedResult.error);
  }

  const queryVector = embedResult.embeddings[0];
  if (!queryVector) {
    throw new EmbeddingUnavailableError("EMBED_ERROR", "RealtimeX returned no embedding vector.");
  }

  const kind = input.kind ?? "description";
  const hits = semanticSearch({
    nodeTypes: input.nodeTypes,
    kind,
    model: embedResult.qualifiedModel,
    queryVector,
    k: input.k,
    includeLocalOnly: input.includeLocalOnly ?? false,
  });

  const redactedItems = input.includeLocalOnly
    ? new Set<string>()
    : listPrivateLaunchItemIds(hits.map((hit) => hit.nodeId));

  return {
    model: embedResult.qualifiedModel,
    dimensions: embedResult.dimensions,
    kind,
    resultCount: hits.length,
    results: hits.map((hit) => {
      const isRedacted = hit.nodeType === "content" && redactedItems.has(hit.nodeId);
      return {
        nodeType: hit.nodeType,
        nodeId: hit.nodeId,
        score: hit.score,
        label: isRedacted ? null : getNodeDisplayLabel(hit.nodeType, hit.nodeId),
        ...(isRedacted ? PRIVATE_LAUNCH_ITEM : {}),
      };
    }),
  };
}

function serializeOrgIdentity(identity: Awaited<ReturnType<typeof upsertOrgIdentity>>) {
  return {
    id: identity.id,
    orgId: identity.orgId,
    platform: identity.platform,
    platformUserId: identity.platformUserId,
    platformHandle: identity.platformHandle,
    platformUrl: identity.platformUrl,
    displayName: identity.displayName,
    bio: identity.bio,
    avatarUrl: identity.avatarUrl,
    location: identity.location,
    websiteUrl: identity.websiteUrl,
    isVerified: identity.isVerified,
    followersCount: identity.followersCount,
    followingCount: identity.followingCount,
    postsCount: identity.postsCount,
    listedCount: identity.listedCount,
    platformCreatedAt: identity.platformCreatedAt,
    statsUpdatedAt: identity.statsUpdatedAt,
    isPrimary: Boolean(identity.isPrimary),
    isActive: Boolean(identity.isActive),
    lastSyncedAt: identity.lastSyncedAt,
  };
}

export async function handleQueryOrgIdentities(
  input: z.infer<typeof queryOrgIdentitiesSchema>,
) {
  const result = listOrgIdentities({
    orgId: input.orgId,
    platform: input.platform,
    page: input.page,
    pageSize: input.pageSize,
    sharedOnly: !input.includeLocalOnly,
  });

  return {
    total: result.total,
    identities: result.data.map(serializeOrgIdentity),
  };
}

export async function handleUpsertOrgIdentity(input: z.infer<typeof upsertOrgIdentitySchema>) {
  const identity = upsertOrgIdentity({
    id: input.id,
    orgId: input.orgId,
    platform: input.platform,
    platformUserId: input.platformUserId,
    platformHandle: input.platformHandle,
    platformUrl: input.platformUrl,
    platformData: input.platformData ? JSON.stringify(input.platformData) : undefined,
    displayName: input.displayName,
    bio: input.bio,
    avatarUrl: input.avatarUrl,
    location: input.location,
    websiteUrl: input.websiteUrl,
    isVerified: input.isVerified,
    followersCount: input.followersCount,
    followingCount: input.followingCount,
    postsCount: input.postsCount,
    listedCount: input.listedCount,
    platformCreatedAt: input.platformCreatedAt,
    isPrimary: input.isPrimary === undefined ? undefined : input.isPrimary ? 1 : 0,
    isActive: input.isActive === undefined ? undefined : input.isActive ? 1 : 0,
    lastSyncedAt: input.lastSyncedAt,
  });

  return {
    ...serializeOrgIdentity(identity),
    message: "Org identity upserted.",
  };
}

export async function handleCreateSimulationRun(
  input: z.infer<typeof createSimulationRunSchema>,
) {
  const { run, agents } = createAndStartSimulationRun({
    variantId: input.variantId,
    populationSpec: input.populationSpec,
    batchId: input.batchId,
    predictionModel: input.predictionModel,
    config: input.config,
    source: "agent",
  });

  return {
    run: serializeSimulationRun({ ...run, agents }, { includeAgents: true }),
    message: "Simulation run created and started.",
  };
}

export async function handleQuerySimulations(input: z.infer<typeof querySimulationsSchema>) {
  const result = listSimulationRuns({
    variantId: input.variantId,
    launchId: input.launchId,
    batchId: input.batchId,
    status: input.status,
    page: input.page,
    pageSize: input.pageSize,
  });

  const runs = result.data.map((run) => {
    const detailOpts = {
      includeAgents: Boolean(input.includeAgents || input.includeTranscripts),
      includeTranscripts: input.includeTranscripts,
      includeCalibration: input.includeCalibrations,
    };
    if (detailOpts.includeAgents || input.includeCalibrations) {
      const detailed = getSimulationRun(run.id, detailOpts);
      return detailed
        ? serializeSimulationRun(detailed, {
            includeAgents: detailOpts.includeAgents,
            includeTranscripts: input.includeTranscripts,
            includeCalibrations: input.includeCalibrations,
          })
        : serializeSimulationRun(run);
    }
    return serializeSimulationRun(run);
  });

  return {
    total: result.total,
    runs,
  };
}

export async function handleRecordSimulationResults(
  input: z.infer<typeof recordSimulationResultsSchema>,
) {
  recordSimulationAgentResults(input.runId, input.results);
  const run = getSimulationRun(input.runId, { includeAgents: true });
  if (!run) {
    throw new Error(`Simulation run not found: ${input.runId}`);
  }
  return {
    run: serializeSimulationRun(run, { includeAgents: true }),
    message: "Simulation agent results recorded.",
  };
}

export async function handleCompleteSimulationRun(
  input: z.infer<typeof completeSimulationRunSchema>,
) {
  const run = completeSimulationRun(input.runId, {
    status: input.status,
    predictedScore: input.predictedScore,
    predictionConfidence: input.predictionConfidence,
    predictedMetrics: input.predictedMetrics,
    error: input.error,
  });
  const variant = getVariantById(run.variantId);
  return {
    run: serializeSimulationRun(run),
    variant: variant
      ? {
          id: variant.id,
          predictedScore: variant.predictedScore,
          predictionConfidence: variant.predictionConfidence,
          predictedMetrics: JSON.parse(variant.predictedMetrics ?? "{}") as Record<string, unknown>,
          predictionModel: variant.predictionModel,
          simulatedAt: variant.simulatedAt,
          status: variant.status,
        }
      : null,
    message: "Simulation run completed.",
  };
}

export async function handleCalibrateSimulationRun(
  input: z.infer<typeof calibrateSimulationRunSchema>,
) {
  const calibration = calibrateSimulationRun(input.runId, {
    observedUntil: input.observedUntil,
    provenance: { source: "agent" },
  });
  return {
    calibration: serializeCalibration(calibration),
    message: "Simulation run calibrated.",
  };
}
