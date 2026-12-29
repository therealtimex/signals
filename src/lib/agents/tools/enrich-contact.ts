import {
  getContactById,
  recalcEnrichment,
  updateContact,
} from "@/lib/db/queries/contacts";
import { db } from "@/lib/db/client";
import { resolveProfileValues } from "@/lib/db/identity-profile-values";
import {
  dropContactProfileMetadata,
  keepContactProfileFields,
  parseContactMetadata,
  profileValueOrNull,
  readContactProfile,
} from "@/lib/db/queries/resolve-contact-profile";
import { getIdentityById } from "@/lib/db/queries/identities";
import { contactIdentities } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { isSameCompanyName } from "@/lib/contacts/dedupe/normalize";
import { normalizeChannelValue } from "@/lib/db/channel-types";
import {
  createContactChannel,
  listContactChannels,
  resolvePrimaryChannel,
  updateContactChannel,
} from "@/lib/db/queries/contact-channels";
import {
  createContactEmployment,
  getContactEmploymentById,
  listContactEmployments,
  resolveCurrentEmployment,
  updateContactEmployment,
} from "@/lib/db/queries/contact-employments";
import { ensureOrgByName, findOrgByName } from "@/lib/db/queries/orgs";
import {
  createWorkflowStep,
  nextStepIndex,
} from "@/lib/db/queries/workflows";
import {
  aliasOutcome,
  channelOutcome,
  createOrgLog,
  employmentOutcome,
  hidePrivateChannel,
  isBlank,
  metadataOutcome,
  observedEmailOutcome,
  tagsOutcome,
  trimTags,
  textOutcome,
  type FieldOnJob,
} from "@/lib/agents/tools/enrich-outcomes";
import type { EnrichContactResult, EnrichFieldResult } from "@/lib/agents/types";
import { CONTACT_ALIASES_MAX, mergeContactAliases } from "@/lib/contact-aliases";
import { addNoteText } from "@/lib/contacts/contact-note-text";
import { FIELD_EVIDENCE_KEY, storeFieldEvidence, type FieldSource, type SourcedField } from "@/lib/contacts/field-evidence";
import { isEvidenceAddress } from "@/lib/contacts/web-research-page-state";
import { checkRejection, describeRejection } from "@/lib/orgs/rejected-links";
import type { ContactEmployment, Org } from "@/lib/db/types";

export const TITLE_NOT_STORED_WARNING =
  "title not stored: contact has no current employment; pass company with title";

export const TITLE_FOR_ANOTHER_JOB_WARNING =
  "title not stored: the contact's current job is at another company than the one sent with it";

type ResearchEvidence = {
  evidenceUrl: string;
  evidenceText?: string;
  sourcePlatform?: string;
};

type ObservedEmail = ResearchEvidence & {
  address: string;
  evidenceText: string;
};

type EmploymentObservation = ResearchEvidence & {
  orgName: string;
  title?: string | null;
  startedAt?: number | null;
  endedAt?: number | null;
  isCurrent: boolean;
};

type EnrichmentData = {
  company?: string;
  title?: string;
  headline?: string;
  email?: string;
  phone?: string;
  location?: string;
  website?: string;
  bio?: string;
  tags?: string[];
  aliases?: string[];
  /** Added below the notes in the metadata, where `create_contact` stores those of a new contact. */
  notes?: string;
  metadata?: Record<string, unknown>;
  observedEmails?: ObservedEmail[];
  employmentObservations?: EmploymentObservation[];
};

export type EnrichOptions = {
  /** False: a job at an organization that isn't there yet is left out instead of creating it. */
  createEmployerOrgs?: boolean;
  /** False: private values are left out of the answer. */
  showPrivate?: boolean;
  /** These fields are written only with evidence (#847). */
  requireEvidence?: (SourcedField | "employmentObservations")[];
  fieldSources?: { [field in SourcedField]?: FieldSource };
};

function parseMetadata(value: string | null): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function appendResearchEvidence(
  existingMetadata: Record<string, unknown>,
  input: ResearchEvidence & { kind: "profile_email" | "profile_experience" },
): { metadata: Record<string, unknown>; changed: boolean } {
  const research = objectValue(existingMetadata.contactWebResearch);
  const observations = Array.isArray(research.observations)
    ? research.observations.filter(
        (value): value is Record<string, unknown> =>
          Boolean(value) && typeof value === "object" && !Array.isArray(value),
      )
    : [];
  const evidenceText = input.evidenceText?.trim();
  const sourcePlatform = input.sourcePlatform?.trim();
  const duplicate = observations.some(
    (observation) =>
      observation.kind === input.kind &&
      observation.evidenceUrl === input.evidenceUrl &&
      observation.evidenceText === evidenceText &&
      observation.sourcePlatform === sourcePlatform,
  );
  if (duplicate) return { metadata: existingMetadata, changed: false };

  const nextObservation = {
    kind: input.kind,
    evidenceUrl: input.evidenceUrl,
    ...(evidenceText ? { evidenceText } : {}),
    ...(sourcePlatform ? { sourcePlatform } : {}),
    ...(input.kind === "profile_email" ? { sourceConfirmed: true } : {}),
    observedAt: Math.floor(Date.now() / 1000),
  };
  return {
    metadata: {
      ...existingMetadata,
      contactWebResearch: {
        ...research,
        observations: [...observations, nextObservation],
      },
    },
    changed: true,
  };
}

function findEmailChannel(contactId: string, address: string) {
  const normalized = normalizeChannelValue("email", address);
  return listContactChannels(contactId).find(
    (channel) =>
      channel.channelType === "email" && channel.valueNormalized === normalized,
  );
}

function recordObservedEmail(contactId: string, observation: ObservedEmail): boolean {
  const existing = findEmailChannel(contactId, observation.address);
  const evidence = appendResearchEvidence(parseMetadata(existing?.metadata ?? null), {
    ...observation,
    kind: "profile_email",
  });

  if (existing) {
    if (evidence.changed) {
      updateContactChannel(existing.id, { metadata: evidence.metadata });
    }
    return evidence.changed;
  }

  createContactChannel({
    contactId,
    channelType: "email",
    value: observation.address,
    label: observation.sourcePlatform === "linkedin" ? "LinkedIn self-published" : "Published",
    isPrimary: !resolvePrimaryChannel(contactId, "email"),
    isVerified: false,
    source: "agent:contact_web_research",
    metadata: evidence.metadata,
  });
  return true;
}

function normalizedTitle(value: string | null | undefined): string {
  return value?.trim().toLowerCase() ?? "";
}

function recordEmploymentObservation(
  contactId: string,
  observation: EmploymentObservation,
  org: Org,
): { isChanged: boolean; before?: ContactEmployment; id: string } {
  const sameRole = listContactEmployments(contactId).filter(
    (employment) =>
      employment.orgId === org.id &&
      normalizedTitle(employment.title) === normalizedTitle(observation.title),
  );
  const existing =
    sameRole.find((employment) => employment.startedAt === (observation.startedAt ?? null)) ??
    sameRole.find(
      (employment) => employment.startedAt === null || observation.startedAt == null,
    );
  const evidence = appendResearchEvidence(parseMetadata(existing?.metadata ?? null), {
    ...observation,
    kind: "profile_experience",
  });

  if (!existing) {
    const created = createContactEmployment({
      contactId,
      orgId: org.id,
      title: observation.title ?? null,
      startedAt: observation.startedAt ?? null,
      endedAt: observation.endedAt ?? null,
      isCurrent: observation.isCurrent,
      source: "agent:contact_web_research",
      metadata: evidence.metadata,
    });
    return { isChanged: true, id: created.id };
  }

  const updates: Parameters<typeof updateContactEmployment>[1] = {};
  if (existing.startedAt === null && observation.startedAt != null) {
    updates.startedAt = observation.startedAt;
  }
  if (existing.endedAt === null && observation.endedAt != null) {
    updates.endedAt = observation.endedAt;
  }
  if (existing.isCurrent !== observation.isCurrent) {
    updates.isCurrent = observation.isCurrent;
  }
  if (evidence.changed) updates.metadata = evidence.metadata;
  const isChanged = Object.keys(updates).length > 0;
  if (isChanged) updateContactEmployment(existing.id, updates);
  return { isChanged, before: existing, id: existing.id };
}

/**
 * Enrich a contact with extracted data using "fill gaps, don't overwrite" strategy.
 * Updates the contact record and recalculates enrichment score.
 *
 * One transaction, so a failure in the middle stores nothing (#749). Immediate, because it reads
 * before it writes. A caller that is already inside a transaction gets the writes in its own.
 */
export function enrichContactSync(
  contactId: string,
  data: EnrichmentData,
  workflowRunId?: string,
  options: EnrichOptions = {},
): EnrichContactResult {
  return db.transaction(() => writeEnrichment(contactId, data, workflowRunId, options), {
    behavior: "immediate",
  });
}

function writeEnrichment(
  contactId: string,
  data: EnrichmentData,
  workflowRunId: string | undefined,
  options: EnrichOptions,
): EnrichContactResult {
  const startTime = Date.now();

  const contact = getContactById(contactId);
  if (!contact) {
    const error = `Contact not found: ${contactId}`;

    if (workflowRunId) {
      createWorkflowStep({
        workflowRunId,
        stepIndex: nextStepIndex(workflowRunId),
        stepType: "contact_merge",
        status: "failed",
        contactId,
        tool: "enrich_contact",
        input: JSON.stringify({ contactId }),
        output: JSON.stringify({ error }),
        error,
        durationMs: Date.now() - startTime,
      });
    }

    return {
      contactId,
      contactName: "Unknown",
      fieldsUpdated: [],
      previousScore: 0,
      newScore: 0,
      emailsObserved: 0,
      experiencesUpserted: 0,
    };
  }

  const previousScore = contact.enrichmentScore;
  const fieldsUpdated: string[] = [];
  const warnings: string[] = [];
  const updates: Record<string, unknown> = {};
  // What happened to each field. The outcome comes from the rows before and after the write; only
  // the reason for a skip is noted where the field is skipped, below.
  const fields: FieldOnJob[] = [];
  const missing = new Map<string, EnrichFieldResult["missing"]>();
  const showPrivate = options.showPrivate !== false;
  const orgLog = createOrgLog({ showPrivate });
  const shownChannel = (result: EnrichFieldResult) =>
    showPrivate ? result : hidePrivateChannel(result, getContactById(contactId)!);
  const mayCreateOrgs = options.createEmployerOrgs !== false;
  const sourceOf = (field: string) => options.fieldSources?.[field as SourcedField];
  const isEvidenceRequired = (field: string) => options.requireEvidence?.some((name) => name === field) ?? false;
  const hasReadableMetadata = parseContactMetadata(contact.metadata) !== undefined;
  // Asked before anything else that a field may need, so that a missing title gives the same answer with
  // and without a private job.
  const lacksEvidence = (field: SourcedField): boolean => {
    const canKeep = field === "company" || field === "title" || hasReadableMetadata;
    if (!isEvidenceRequired(field) || (sourceOf(field) && canKeep)) return false;
    missing.set(field, "evidence");
    warnings.push(noEvidenceWarning(field));
    return true;
  };

  // Fill gaps — only set if the contact field is currently empty
  const isCompanySent = !isBlank(data.company);
  const companyOrg = data.company !== undefined && isCompanySent ? findOrgByName(data.company) : undefined;
  let rejectedCompany: ReturnType<typeof checkRejection>;
  // Every page that this call sends for a company, so that all its parts get the same answer.
  const sentPages = Map.groupBy(
    [{ orgName: data.company, evidenceUrl: sourceOf("company")?.evidenceUrl }, ...(data.employmentObservations ?? [])],
    ({ orgName }) => (isBlank(orgName) ? undefined : findOrgByName(orgName!)?.id),
  );
  const findRejection = (orgId: string) => checkRejection({ contactId, orgId }, {
    showPrivate, pages: (sentPages.get(orgId) ?? []).flatMap(({ evidenceUrl }) => evidenceUrl ?? []),
  });
  if (!contact.company && isCompanySent && !lacksEvidence("company")) {
    rejectedCompany = companyOrg && findRejection(companyOrg.id);
    if (rejectedCompany) {
      warnings.push(`company not stored: ${describeRejection(rejectedCompany)}`);
    } else if (companyOrg || mayCreateOrgs) {
      updates.company = data.company;
      fieldsUpdated.push("company");
    } else {
      missing.set("company", "organization");
      warnings.push(orgNotCreatedWarning("company", data.company!));
    }
  }
  if (!contact.title && !isBlank(data.title) && !lacksEvidence("title")) {
    // get_contact reads title from the current employment, and an employment needs an org
    // (#573). A title lands there only alongside a company or on an existing current employment;
    // otherwise updateContact would drop it or write it onto a past row. A title that comes with a
    // company is the title there, so it never goes to a job at another one (#811).
    const isForAnotherJob =
      updates.company === undefined && data.company !== undefined && isCompanySent &&
      contact.currentEmployment !== null && !isAtCompany(contact.currentEmployment, data.company, companyOrg);
    if (isForAnotherJob) {
      missing.set("title", "company");
      warnings.push(TITLE_FOR_ANOTHER_JOB_WARNING);
    } else if (updates.company !== undefined || contact.currentEmployment) {
      updates.title = data.title;
      fieldsUpdated.push("title");
    } else if (rejectedCompany) {
      warnings.push("title not stored: the company sent with it wasn't stored");
    } else if (missing.has("company")) {
      missing.set("title", missing.get("company") === "evidence" ? "company" : "organization");
      warnings.push("title not stored: the company sent with it wasn't stored");
    } else {
      missing.set("title", "company");
      warnings.push(TITLE_NOT_STORED_WARNING);
    }
  }
  if (!contact.primaryEmail && !isBlank(data.email)) { updates.email = data.email; fieldsUpdated.push("email"); }
  if (!contact.primaryPhone && !isBlank(data.phone)) { updates.phone = data.phone; fieldsUpdated.push("phone"); }

  // Profile fields live on the primary identity; without one there is nowhere to write them.
  const primaryIdentity =
    contact.identities.find((identity) => identity.isPrimary) ?? contact.identities[0];
  const identityPatch: Record<string, string> = {};
  const profileNotStored: string[] = [];
  const profileFields = [
    ["headline", "headline", contact.profile.headline, data.headline],
    ["location", "location", contact.profile.location, data.location],
    ["website", "websiteUrl", contact.profile.website, data.website],
    ["bio", "bio", contact.profile.bio, data.bio],
  ] as const;
  for (const [field, column, current, incoming] of profileFields) {
    if (current || !incoming || profileValueOrNull(incoming) === null) continue;
    if ((field === "headline" || field === "bio") && lacksEvidence(field)) continue;
    if (primaryIdentity) {
      identityPatch[column] = incoming;
      fieldsUpdated.push(field);
    } else {
      profileNotStored.push(field);
      missing.set(field, "platform_identity");
    }
  }
  // The profile in metadata is shown where no account has the value. A field that needs evidence isn't taken from there.
  const profileInMetadata = readContactProfile(JSON.stringify(data.metadata ?? {}));
  const profileWithEvidence = (["headline", "bio"] as const).filter(isEvidenceRequired);
  const onlyInMetadata = profileWithEvidence.filter(
    (field) => data[field] === undefined && !contact.profile[field] && profileInMetadata[field],
  );
  for (const field of onlyInMetadata) warnings.push(noEvidenceWarning(field));
  if (profileNotStored.length > 0) {
    warnings.push(
      `${profileNotStored.join(", ")} not stored: contact has no platform identity; add one with upsert_contact_identity`,
    );
  }

  // Merge tags additively. Outer spaces of a tag don't count, as in the filters by tags (#864).
  const sentTags = trimTags(data.tags ?? []);
  if (sentTags.length > 0) {
    const existingTags = readEveryTag(contact.tags);
    const known = new Set(trimTags(existingTags));
    const newTags = sentTags.filter((tag) => !known.has(tag));
    // Also rewrite when the stored value was not a JSON array, so legacy tags become one and
    // query_contacts' `tags` filter (JSON arrays only) can match them.
    if (newTags.length > 0 || !isJsonTagArray(contact.tags)) {
      updates.tags = JSON.stringify([...existingTags, ...newTags]);
      fieldsUpdated.push("tags");
    }
  }

  // Append aliases (deduped case-insensitively, never replaced)
  if (data.aliases && data.aliases.length > 0) {
    const merged = mergeContactAliases(contact.aliases, data.aliases, contact.name);
    if (merged.added.length > 0) {
      updates.aliases = JSON.stringify(merged.aliases.slice(0, CONTACT_ALIASES_MAX));
      fieldsUpdated.push("aliases");
    }
  }

  // Merge metadata additively
  const { [FIELD_EVIDENCE_KEY]: _notTheirs, ...sentMetadata } = data.metadata ?? {};
  const taken = keepContactProfileFields(sentMetadata, contact.metadata, profileWithEvidence);
  const notesBefore = "notes" in taken ? taken.notes : parseMetadata(contact.metadata).notes;
  const notes = !isBlank(data.notes) && hasReadableMetadata ? addNoteText(notesBefore, data.notes!) : null;
  const metadata = notes === null || notes === notesBefore ? taken : { ...taken, notes };
  if (Object.keys(metadata).length > 0) {
    const existingMeta: Record<string, unknown> = JSON.parse(contact.metadata ?? "{}");
    updates.metadata = JSON.stringify({
      ...existingMeta,
      ...metadata,
      agentEnrichment: {
        ...(existingMeta.agentEnrichment as Record<string, unknown> ?? {}),
        ...metadata,
        enrichedAt: Math.floor(Date.now() / 1000),
      },
    });
    if (Object.keys(taken).length > 0) fieldsUpdated.push("metadata");
  }
  // Also for a note that is there already: the contact has it.
  if (notes !== null) fieldsUpdated.push("notes");

  // Apply updates if any
  let newScore = previousScore;
  if (primaryIdentity && Object.keys(identityPatch).length > 0) {
    db.update(contactIdentities)
      .set({
        ...resolveProfileValues(getIdentityById(primaryIdentity.id), identityPatch),
        updatedAt: Math.floor(Date.now() / 1000),
      })
      .where(eq(contactIdentities.id, primaryIdentity.id))
      .run();
  }
  if (Object.keys(updates).length > 0) {
    const updated = updateContact(contactId, updates);
    newScore = updated?.enrichmentScore ?? previousScore;
  } else if (Object.keys(identityPatch).length > 0 || notes !== null) {
    // A note that is there already counts, too: score and time are those of the call.
    recalcEnrichment(contactId);
    const updated = getContactById(contactId);
    newScore = updated?.enrichmentScore ?? previousScore;
  }

  const after = getContactById(contactId)!;
  const jobId = resolveCurrentEmployment(contactId)?.id;
  if (data.company !== undefined) {
    const sent = data.company;
    const jobsAtOrg = after.employments.filter((job) => job.isCurrent && isAtCompany(job, sent, companyOrg));
    const jobAtOrg = jobsAtOrg.find((job) => job.id === jobId) ?? jobsAtOrg[0];
    fields.push({
      ...textOutcome("company", data.company, contact.company, after.company, {
        missing: missing.get("company"),
        present: jobAtOrg?.orgName,
        rejectedCompany,
      }),
      jobId: contact.company && jobAtOrg ? jobAtOrg.id : jobId,
    });
    if (updates.company !== undefined) orgLog.add(data.company, companyOrg, after.currentEmployment?.orgId);
    else if (missing.get("company") === "organization") orgLog.add(data.company, undefined, undefined);
  }
  if (data.title !== undefined) {
    fields.push({
      ...textOutcome("title", data.title, contact.title, after.title, {
        missing: missing.get("title"),
        rejectedCompany: contact.title || missing.has("title") ? undefined : rejectedCompany,
      }),
      jobId: missing.has("title") ? undefined : jobId,
    });
  }
  if (data.email !== undefined) fields.push(shownChannel(channelOutcome("email", data.email, contact, after)));
  if (data.phone !== undefined) fields.push(shownChannel(channelOutcome("phone", data.phone, contact, after)));
  for (const [field, , current, incoming] of profileFields) {
    if (incoming === undefined) continue;
    fields.push(textOutcome(field, incoming, current, after.profile[field], { missing: missing.get(field) }));
  }
  for (const field of onlyInMetadata) fields.push({ field, outcome: "missing_dependency", missing: "evidence" });
  if (data.tags) fields.push(tagsOutcome(data.tags, readEveryTag(contact.tags), readEveryTag(after.tags)));
  if (data.aliases) fields.push(aliasOutcome(data.aliases, contact, after));
  if (data.metadata) {
    // Compared without the fields that this call doesn't take, so that the answer doesn't tell what is stored of them.
    const compared = dropContactProfileMetadata(after.metadata, profileWithEvidence) ?? after.metadata;
    // A note that this call adds below the sent `notes` doesn't make them another value.
    const sent = "notes" in taken && notes !== null ? { ...data.metadata, notes } : data.metadata;
    fields.push(metadataOutcome(sent, compared, taken));
  }
  if (data.notes !== undefined) {
    fields.push(notes !== null
      ? { field: "notes", outcome: "written" }
      : { field: "notes", outcome: "refused", reason: isBlank(data.notes) ? "blank" : "not_stored" });
  }

  for (const result of fields) {
    const source = sourceOf(result.field);
    if (!source) continue;
    const isStored = result.outcome === "written" && result.stored !== undefined &&
      storeFieldEvidence({ contactId, jobId: result.jobId }, result.field as SourcedField, result.stored, source);
    result.evidence = isStored ? "stored" : "not_stored";
  }

  // An observed job can also set the company and the title that the contact shows.
  const needsObservedPage = ["employmentObservations", "company", "title"].some(isEvidenceRequired);
  let emailsObserved = 0;
  let experiencesUpserted = 0;
  let emailEvidenceUpdated = false;
  let experienceUpdated = false;
  for (const [index, observation] of (data.observedEmails ?? []).entries()) {
    const before = findEmailChannel(contactId, observation.address);
    emailsObserved += 1;
    if (recordObservedEmail(contactId, observation)) emailEvidenceUpdated = true;
    fields.push(shownChannel(observedEmailOutcome(index, before, findEmailChannel(contactId, observation.address))));
  }
  for (const [index, observation] of (data.employmentObservations ?? []).entries()) {
    if (needsObservedPage && !isEvidenceAddress(observation.evidenceUrl.trim())) {
      warnings.push(noEvidenceWarning(`employmentObservations[${index}]`));
      fields.push({ field: "employmentObservations", index, outcome: "missing_dependency", missing: "evidence" });
      continue;
    }
    const known = findOrgByName(observation.orgName);
    if (!known && !mayCreateOrgs) {
      orgLog.add(observation.orgName, undefined, undefined);
      warnings.push(orgNotCreatedWarning(`employmentObservations[${index}]`, observation.orgName));
      fields.push({
        field: "employmentObservations", index, outcome: "missing_dependency", missing: "organization",
      });
      continue;
    }
    const rejected = known && findRejection(known.id);
    if (rejected) {
      warnings.push(`employmentObservations[${index}] not stored: ${describeRejection(rejected)}`);
      fields.push({
        field: "employmentObservations", index, outcome: "refused", reason: "rejected_company", rejectedCompany: rejected,
      });
      continue;
    }
    const org = known ?? ensureOrgByName(observation.orgName, "agent:contact_web_research");
    const { isChanged, before, id } = recordEmploymentObservation(contactId, observation, org);
    experiencesUpserted += 1;
    if (isChanged) experienceUpdated = true;
    const job = getContactEmploymentById(id);
    orgLog.add(observation.orgName, known, job?.orgId);
    fields.push({ ...employmentOutcome(index, observation, before, job), jobId: id });
  }
  if (emailEvidenceUpdated) fieldsUpdated.push("emailEvidence");
  if (experienceUpdated) fieldsUpdated.push("experience");
  if (emailEvidenceUpdated || experienceUpdated) {
    recalcEnrichment(contactId);
    newScore = getContactById(contactId)?.enrichmentScore ?? newScore;
  }

  if (workflowRunId) {
    createWorkflowStep({
      workflowRunId,
      stepIndex: nextStepIndex(workflowRunId),
      stepType: "contact_merge",
      status: "completed",
      contactId,
      tool: "enrich_contact",
      input: JSON.stringify({ contactId, fieldsProvided: Object.keys(data) }),
      output: JSON.stringify({
        fieldsUpdated,
        ...(warnings.length > 0 ? { warnings } : {}),
        previousScore,
        newScore,
        emailsObserved,
        experiencesUpserted,
      }),
      durationMs: Date.now() - startTime,
    });
  }

  // Last, because an observation can change a job that a field above was stored on.
  const { results, organizations } = orgLog.finish(fields, getContactById(contactId)!);

  return {
    contactId,
    contactName: contact.name,
    fieldsUpdated,
    ...(warnings.length > 0 ? { warnings } : {}),
    previousScore,
    newScore,
    emailsObserved,
    experiencesUpserted,
    fields: results,
    ...(organizations.length > 0 ? { organizations } : {}),
  };
}

/** Two organizations can have one name, for example when an email scan adds the second; the caller sends only the name. */
function isAtCompany(job: { orgId: string; orgName: string }, company: string, companyOrg: Org | undefined): boolean {
  return job.orgId === companyOrg?.id || isSameCompanyName(job.orgName, company);
}

function noEvidenceWarning(field: string): string {
  return `${field} not stored: requireEvidence asks for evidence, and there is none that can be stored with it`;
}

function orgNotCreatedWarning(field: string, name: string): string {
  return `${field} not stored: no organization is called ${JSON.stringify(name)}, and createEmployerOrgs is false`;
}

/**
 * Stored contact tags: normally a JSON string array, but older writers stored a plain or
 * comma-separated string. Parse both instead of throwing, so an additive tag merge keeps the
 * legacy tags (and rewrites them as a JSON array) rather than failing the whole enrichment.
 */
export function parseStoredContactTags(raw: string | null | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((tag): tag is string => typeof tag === "string" && tag.trim() !== "");
    }
    if (typeof parsed === "string") return splitLegacyTags(parsed);
  } catch {
    // Not JSON: a legacy plain or comma-separated string.
  }
  return splitLegacyTags(raw);
}

/** Every stored tag, with the blank ones that `parseStoredContactTags` leaves out. */
function readEveryTag(raw: string | null): string[] {
  try {
    const parsed: unknown = JSON.parse(raw ?? "[]");
    if (Array.isArray(parsed)) return parsed.filter((tag): tag is string => typeof tag === "string");
  } catch {
    // Not JSON: a legacy plain or comma-separated string.
  }
  return parseStoredContactTags(raw);
}

function splitLegacyTags(raw: string): string[] {
  return [...new Set(raw.split(",").map((tag) => tag.trim()).filter(Boolean))];
}

function isJsonTagArray(raw: string | null | undefined): boolean {
  if (!raw) return true;
  try {
    return Array.isArray(JSON.parse(raw));
  } catch {
    return false;
  }
}
