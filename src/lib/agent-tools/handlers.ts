import {
  listContacts,
  listContactIdsByNameAndCompanyKey,
  getContactById,
  getContactsByIds,
  createContact,
  updateContact,
  recalcEnrichment,
} from "@/lib/db/queries/contacts";
import { loadContactAvatarUploadAssetId, type ContactDTO } from "@/lib/db/queries/contact-dto";
import { readSharedScores } from "@/lib/db/queries/contact-read-model";
import { updateContactWithProfile } from "@/lib/db/queries/contact-profile-writes";
import {
  CONTACT_PROFILE_FIELDS,
  fillContactProfileMetadata,
  parseContactMetadata,
  profileValueOrNull,
  type ContactProfileField,
} from "@/lib/db/queries/resolve-contact-profile";
import { findOrgByName, getOrgById } from "@/lib/db/queries/orgs";
import {
  settleFailedGoalTacticDispatch,
  updateGoalTacticDispatchTask,
  withGoalWriteRun,
} from "@/lib/workflows/goal-tactic-dispatch-outcome";
import { exactPersonNameKey } from "@/lib/contacts/dedupe/normalize";
import { db } from "@/lib/db/client";
import { findDuplicateOrgs } from "@/lib/orgs/dedupe/detect";
import { mergeOrgs, MergeOrgsError } from "@/lib/orgs/dedupe/merge";
import { readOrgArchive } from "@/lib/orgs/archive-state";
import { mergedIntoOrgId, resolveSurvivingOrgId } from "@/lib/orgs/tombstone";
import {
  createIdentity,
  getIdentityById,
  removeIdentityForContact,
  updateIdentity,
} from "@/lib/db/queries/identities";
import {
  checkIdentityValue,
  normalizeIdentityValueForCheck,
  type IdentityValueField,
} from "@/lib/identity-handle-validation";
import { resolvePlatformClaim } from "@/lib/db/identity-claims";
import { getDashboardMetrics } from "@/lib/db/queries/dashboard";
import { getWorkflowRun, listWorkflowRuns, updateWorkflowRun } from "@/lib/db/queries/workflows";
import { getTemplate, listTemplates } from "@/lib/db/queries/workflow-templates";
import {
  CONTACT_RELATIONSHIP_NURTURE_TEMPLATE_NAME,
  isContactNurtureTemplateConfig,
} from "@/lib/workflows/contact-relationship-nurture";
import { buildNurtureCompletionCard, isNurtureRun } from "@/lib/workflows/nurture-completion-card";
import { NURTURE_NO_REMINDER } from "@/lib/workflows/nurture-next-step";
import { readNurtureNextStep, recordNurtureDecision } from "@/lib/workflows/nurture-decisions";
import { parseTemplateConfig } from "@/lib/workflows/template-config";
import { listContentItems } from "@/lib/db/queries/content";
import {
  createGoal,
  findGoalsByNaturalKey,
  getGoalRow,
  goalProgressPct,
  linkLaunchToGoal,
  listGoalLinks,
  listGoals,
  setGoalEvent,
  setGoalNiche,
  addGoalContacts,
  removeGoalContacts,
  summarizeGoals,
  updateGoal,
} from "@/lib/db/queries/goals";
import {
  countGoalMembers,
  listGoalMembers,
  removeGoalMember,
  setGoalMember,
  type GoalMemberKey,
  type GoalMemberLink,
  type RemovedGoalLink,
} from "@/lib/db/queries/goal-members";
import { listContactEvents } from "@/lib/db/queries/events";
import { nodeExists } from "@/lib/db/queries/graph";
import { createTask } from "@/lib/db/queries/tasks";
import { getActivePersona, upsertPersona, upsertPersonaKeepingPrivate } from "@/lib/db/queries/personas";
import { listPrivateIds, listPrivateLaunchItemIds } from "@/lib/db/queries/private-entries";
import { PersonaPrivateTextError } from "@/lib/db/queries/persona-errors";
import { assemblePersonaEvidence } from "@/lib/db/queries/persona-evidence";
import { generatePersona } from "@/lib/workflows/generate-persona";
import {
  AGENT_ORCHESTRATION_MESSAGE,
  startAgentWorkflow,
} from "@/lib/agents/run-agent-workflow";
import { enrichContactCall } from "@/lib/agent-tools/enrich-contact-call";
import {
  AUTO_AVATAR,
  excludeSnowballViewerPhoto,
  queueContactAvatar,
} from "@/lib/workflows/pipeline/handlers/enrich-contact-avatars";
import { enrichContactSync } from "@/lib/agents/tools/enrich-contact";
import { describeRejection, listRejectedCompanies, type RejectedCompany } from "@/lib/orgs/rejected-links";
import { auditContactEvidence } from "@/lib/contacts/evidence-audit";
import { listFieldEvidence } from "@/lib/contacts/field-evidence";
import { archiveContactTool } from "@/lib/agents/tools/archive-contact";
import { searchDuplicates } from "@/lib/contacts/dedupe/detect";
import { MergeContactsError, mergeContacts, mergedIntoContactId, resolveSurvivingContactId, withSharedScore } from "@/lib/contacts/dedupe/merge";
import { isSameCompanyName, normalizePersonName, personNameKey, orgNameKey } from "@/lib/contacts/dedupe/normalize";
import { validateChannelSync } from "@/lib/db/queries/contact-channel-writes";
import { listContactChannels } from "@/lib/db/queries/contact-channels";
import { findKeptJobValues, validateEmploymentSync } from "@/lib/db/queries/contact-employment-writes";
import {
  contactsWithChannel, createCardMatcher, createMergedNames, holdersOfSharedId, isGmailAddress, personAt, plannedContact, sharedAccountId, type ContactsByHandle, type KnownContact, type MergedNames,
} from "@/lib/platforms/gmail/find-known-contact";
import { fullNameOf, hasRealName, isSameName, namesFit, type PersonName } from "@/lib/platforms/gmail/same-person";
import { takeNameOf, withNameOf } from "@/lib/platforms/gmail/update-known-contact";
import {
  PARENT_RUN_CANCELLED,
  dispatchWorkflowCascade,
  nameContactsNotPassedOn,
  type DispatchCascadeResult,
} from "@/lib/workflows/chaining";
import { createRunEndFollowOns, emitWorkflowCompletedEvent, launchFollowOnOnce } from "@/lib/webhooks/workflow-events";
import { runTemplateViaRtx, WAITING_RUN_MESSAGE } from "@/lib/agents/run-template-via-rtx";
import { readRunAhead } from "@/lib/rtx/waiting-run-record";
import { runPipelineTemplate } from "@/lib/workflows/pipeline/run-pipeline-template";
import { PROFILE_PIPELINE_MAX_BATCH } from "@/lib/workflows/pipeline/types";
import { readRunSummary } from "@/lib/workflows/run-summary";
import { REPORTED_ITEMS_RESULT_KEY, unionCohort } from "@/lib/workflows/run-cohort";
import {
  DEPLOY_ONLY_TEMPLATE_ERROR,
  DEPLOY_ONLY_TEMPLATE_ERROR_CODE,
  resolveTemplateRunRoute,
} from "@/lib/workflows/template-run-route";
import { isRtxEmbedded } from "@/lib/rtx/env";
import { getOrCreateOrchestratorThread } from "@/lib/rtx/orchestrator-thread";
import { postOrchestratorDispatchThreadMessage } from "@/lib/rtx/orchestrator-completion-thread";
import { postWorkflowCompletionThreadMessage } from "@/lib/rtx/workflow-completion-thread";
import {
  clearWatchdogFailureMarkers,
  removeWatchdogMarkersFromCallbackResult,
  withoutWatchdogErrors,
} from "@/lib/rtx/workflow-run-watchdog-markers";
import {
  formatDeferredTerminalTeardownNote,
  type BrowserSessionTeardownResult,
} from "@/lib/rtx/resource-teardown";
import {
  stopOrchestratorOwnedBrowserSessions,
  stopReportedRunBrowserSessions,
} from "@/lib/rtx/run-browser-teardown";
import {
  requestWorkflowOrchestratorTerminalCleanup,
  requestWorkflowTerminalCleanup,
} from "@/lib/rtx/workflow-terminal-reconciler";
import type { WorkflowType } from "@/lib/workflows/types";
import type {
  archiveContactSchema,
  findDuplicateContactsSchema,
  findDuplicateOrgsSchema,
  mergeOrgsSchema,
  mergeContactsSchema,
  createContactSchema,
  createTaskSchema,
  updateTaskSchema,
  enrichContactSchema,
  auditContactEvidenceSchema,
  getContactSchema,
  listWorkflowTemplatesSchema,
  queryAnalyticsSchema,
  queryContactsSchema,
  resolvePlatformClaimSchema,
  queryContentSchema,
  queryGoalMembersSchema,
  queryGoalsSchema,
  upsertGoalSchema,
  queryWorkflowsSchema,
  startWorkflowSchema,
  dispatchFollowOnWorkflowSchema,
  completeWorkflowRunSchema,
  recordNextStepSchema,
  recordWorkflowRunContactsSchema,
  updateContactSchema,
  getPersonaSchema,
  getPersonaEvidenceSchema,
  generatePersonaSchema,
  upsertPersonaSchema,
  upsertContactIdentitySchema,
  removeContactIdentitySchema,
  attestSnowballLinkedInIdentitySchema,
  listSnowballCandidatesSchema,
  updateSnowballCandidatesSchema,
} from "@/lib/agent-tools/schemas";
import type { z } from "zod";
import type { ContactIdentity } from "@/lib/db/types";
import { assertPlatform } from "@/lib/db/platforms";
import { isAnotherAccount } from "@/lib/avatars/account-pictures";
import { shownAvatarUrl, usableAvatarUrl } from "@/lib/avatars/avatar-url";
import type { ProfileValueColumn } from "@/lib/db/identity-profile-values";
import { validateIdentityAvatarUrl } from "@/lib/contact-avatar-client";
import { identityProfileHref } from "@/lib/contact-identity-handle";
import { validateWorkflowRunAndTemplateIds } from "@/lib/db/creation-provenance-input";
import { CreatedSourceDetailFilterError } from "@/lib/db/creation-sources";
import {
  describePrivateEntry,
  PRIVATE_LAUNCH_ITEM,
  PRIVATE_EVIDENCE_NOTE,
  PRIVATE_GOAL_MEMBER_REMOVAL_NOTE,
  PRIVATE_GOAL_MEMBERS_NOTE,
  PRIVATE_MISSING_NOTE,
  PRIVATE_NICHE_MEMBERS_NOTE,
  readEdgeProperties,
  readPrivateEdgeProperties,
  withoutAddressOrPhone,
} from "@/lib/agent-tools/private-data";
import { AgentToolError, type AgentToolContext, type AgentToolErrorCode } from "@/lib/agent-tools/types";
import { baseSensitivity } from "@/lib/writing/source-sensitivity";
import {
  resolveIdentityProvenanceWrite,
  serializeIdentityProvenance,
  type IdentityProvenanceColumns,
  type IdentityProvenanceWriteOutcome,
} from "@/lib/identity-provenance";
import { contactIdentities } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { listContactEmailCandidates, withoutPrivateCandidates } from "@/lib/contacts/email-verification/candidates";
import {
  recordRunCohort,
  resolveRunCohort,
  RunCohortError,
} from "@/lib/workflows/run-cohort";
import {
  classifyResearchPageUrl,
  isBlockedResearchUrl,
  isEvidenceAddress,
} from "@/lib/contacts/web-research-page-state";
import {
  auditContactWebResearchCompletion,
  isContactWebResearchTemplateConfig,
} from "@/lib/workflows/contact-web-research";
import { CONTACT_EMAIL_DISCOVERY_RESULT_KEY } from "@/lib/workflows/contact-email-outcome";
import { buildContactEmailDiscovery, EMAIL_PAGES_RESULT_KEY } from "@/lib/workflows/contact-email-outcome-record";
import { listPrivateValues } from "@/lib/workflows/contact-private-search";
import { PRIVATE_SEARCH_ERROR } from "@/lib/privacy/private-search-text";
import { cutPrivateSearches } from "@/lib/privacy/reported-searches";
import { giveBackResearchTab } from "@/lib/workflows/contact-web-research-tab";
import {
  getContactWebResearchTargetFromRunConfig,
  releaseContactWebResearchTargetFromRunConfig,
  type ContactWebResearchTargetPlatform,
} from "@/lib/workflows/contact-web-research-target";
import {
  SNOWBALL_IDENTITY_EVIDENCE_RESULT_KEY,
  SnowballIdentityEvidenceError,
  assertSnowballAvatarMatchesEvidence,
  assertSnowballLinkedInEvidenceMatchesCandidate,
  resolveSnowballLinkedInAvatarUrl,
  attestSnowballLinkedInIdentity,
  auditSnowballLinkedInIdentityEvidence,
  bindSnowballLinkedInEvidence,
  claimSnowballLinkedInEvidence,
  getSnowballLinkedInEvidenceBinding,
  hasRunningNetworkSnowballRun,
  isRunningLinkedInNetworkSnowballRun,
  isRunningNetworkSnowballRun,
  resolveSnowballIdentityScope,
  snowballEvidencePlatformData,
  storeStopAfterUnavailableProfiles,
  type ClaimedSnowballLinkedInEvidence,
} from "@/lib/workflows/snowball-identity-evidence";
import { SNOWBALL_CHECKS_STOPPED_RESULT_KEY } from "@/lib/workflows/snowball-stop";
import { X_ONLY_PEOPLE_RESULT_KEY, type XOnlyPerson } from "@/lib/workflows/snowball-x-only";
import { PEOPLE_WITH_ONLY_X_RESULT_KEY, splitXOnlyPeople } from "@/lib/workflows/snowball-x-only-record";
import {
  listSnowballCandidates,
  listSnowballCards,
  markMatchingSnowballCandidatesPromoted,
  recordSnowballCandidateFailure,
  recordUnopenedSnowballCandidate,
  summarizeSnowballCandidates,
  type SnowballCandidateView,
  type SnowballCardView,
} from "@/lib/workflows/snowball-candidates";
import {
  reviewSnowballCandidates,
  type SnowballCandidateReviewOutcome,
} from "@/lib/workflows/snowball-candidate-bulk";
import { readSnowballCardsOf } from "@/lib/workflows/snowball-candidate-cards";
import {
  isNetworkSnowballTemplateConfig,
} from "@/lib/workflows/network-snowball";
import { removeServerOwnedEventResult } from "@/lib/workflows/event-sources/service";
import { removeServerOwnedSnowballSourceResult } from "@/lib/workflows/snowball-sources/service";
import {
  getNetworkSnowballTargetFromRunConfig,
  releaseNetworkSnowballTargetForRun,
} from "@/lib/workflows/network-snowball-target";
import { readTagsString } from "@/lib/agent-tools/update-contact-tags";
import { sampleIdList } from "@/lib/id-list-sample";

const DEFAULT_PAGE_SIZE = 20;

function snowballEvidenceToolError(
  error: unknown,
  extraDetails: Record<string, unknown> = {},
): AgentToolError {
  if (error instanceof SnowballIdentityEvidenceError) {
    return new AgentToolError("VALIDATION_ERROR", error.message, {
      reason: error.reason,
      ...(error.details ?? {}),
      ...extraDetails,
    });
  }
  return new AgentToolError(
    "EXECUTION_ERROR",
    error instanceof Error ? error.message : "LinkedIn identity attestation failed",
    Object.keys(extraDetails).length > 0 ? extraDetails : undefined,
  );
}

function snowballEvidenceRequiredError(): AgentToolError {
  return new AgentToolError(
    "VALIDATION_ERROR",
    "Network Snowball cannot persist a LinkedIn-sourced candidate without a fresh identityEvidenceToken from attest_snowball_linkedin_identity. A running Network Snowball also blocks unattributed LinkedIn writes. For an unrelated manual request, query contacts first and reuse or create a contact without platform fields. Ask the operator to attach the supplied identity in Contacts → Add contact or Edit, or wait until the run finishes. Snowball candidates must remain in quarantine until attested. A Snowball run that uses LinkedIn doesn't store somebody who has only an X account: name them in complete_workflow_run as result.peopleWithOnlyX.",
    { reason: "linkedin_identity_evidence_required" },
  );
}

function parseJsonObject(value: string | null | undefined): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseSerializedStrings(value: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(value ?? "[]");
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function uniqueStrings(values: Array<string | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => !!value))];
}

function isTargetPlatformBlockedUrl(
  value: string,
  platform: ContactWebResearchTargetPlatform,
): boolean {
  if (classifyResearchPageUrl(value) === "content") return false;
  try {
    const host = new URL(value).hostname.toLowerCase();
    const matches = (domain: string) => host === domain || host.endsWith(`.${domain}`);
    return platform === "linkedin"
      ? matches("linkedin.com")
      : matches("x.com") || matches("twitter.com");
  } catch {
    return false;
  }
}

function platformClaimConflict(
  platform: string,
  platformUserId: string,
  claimant:
    | { kind: "contact"; contactId: string; identityId: string; archived: boolean }
    | { kind: "org"; orgId: string; identityId: string },
): AgentToolError {
  const ownerId = claimant.kind === "contact" ? claimant.contactId : claimant.orgId;
  return new AgentToolError(
    "CONFLICT",
    `Platform account ${platform}:${platformUserId} is already claimed by ${claimant.kind} ${ownerId}. Reassign, don't duplicate.`,
    { platform, platformUserId, claimant },
  );
}

/**
 * Reject a login/auth-wall provenance.sourceUrl before any write. It is valid https, so zod
 * accepts it; checking it later (after create_contact inserts the contact) left an orphan
 * contact that a corrected retry then duplicated. With `requireIdentityEvidence`, a verified or
 * self-declared account needs a page (#746).
 */
function assertProvenanceAllowed({ provenance, requireIdentityEvidence }: Pick<
  z.infer<typeof upsertContactIdentitySchema>, "provenance" | "requireIdentityEvidence"
>): void {
  const url = provenance?.sourceUrl;
  if (url && isBlockedResearchUrl(url)) {
    throw new AgentToolError(
      "VALIDATION_ERROR",
      "provenance.sourceUrl is a login/auth-wall URL, not a profile page",
      { field: "provenance.sourceUrl", url },
    );
  }
  if (requireIdentityEvidence && provenance && provenance.kind !== "inferred" && !(url && isEvidenceAddress(url))) {
    throw new AgentToolError(
      "MISSING_DEPENDENCY",
      `Nothing was written: requireIdentityEvidence asks for a page, so ${provenance.kind} needs a provenance.sourceUrl that is an http(s) address without login data. Send the page, or kind inferred.`,
      { field: "provenance.sourceUrl", missing: "evidence" },
    );
  }
}

function serializeContactBirthFields(contact: {
  createdSource: string | null;
  createdSourceDetail: string | null;
  createdWorkflowRunId: string | null;
  createdTemplateId: string | null;
}) {
  return {
    createdSource: contact.createdSource,
    createdSourceDetail: contact.createdSourceDetail,
    createdWorkflowRunId: contact.createdWorkflowRunId,
    createdTemplateId: contact.createdTemplateId,
  };
}

function serializeContactFitFields(contact: {
  fitScore: number | null;
  fitTier: string | null;
  fitProduct: string | null;
  fitConfidence: number | null;
  fitRationale: string | null;
  fitScoreVersion: string | null;
  fitScoredAt: number | null;
}) {
  return {
    fitScore: contact.fitScore,
    fitTier: contact.fitTier,
    fitProduct: contact.fitProduct,
    fitConfidence: contact.fitConfidence,
    fitRationale: contact.fitRationale,
    fitScoreVersion: contact.fitScoreVersion,
    fitScoredAt: contact.fitScoredAt,
  };
}

function primaryPlatform(
  identities: { platform: string; isPrimary: number | boolean }[],
): string | null {
  const primary = identities.find((id) => id.isPrimary);
  return primary?.platform ?? identities[0]?.platform ?? null;
}

/** Compact identity ref for list payloads: enough to resolve a platform claim. */
function serializeContactIdentityRef(identity: {
  platform: string;
  platformUserId: string;
  platformHandle: string | null;
  isPrimary: number | boolean;
} & IdentityProvenanceColumns) {
  return {
    platform: identity.platform,
    platformUserId: identity.platformUserId,
    handle: identity.platformHandle,
    isPrimary: Boolean(identity.isPrimary),
    provenance: serializeIdentityProvenance(identity),
  };
}

function serializeContactIdentity(identity: ContactIdentity) {
  return {
    id: identity.id,
    platform: identity.platform,
    platformUserId: identity.platformUserId,
    handle: identity.platformHandle,
    profileUrl: identity.platformUrl,
    displayName: identity.displayName,
    headline: identity.headline,
    avatarUrl: identity.avatarUrl,
    bio: identity.bio,
    location: identity.location,
    websiteUrl: identity.websiteUrl,
    isVerified: identity.isVerified,
    followersCount: identity.followersCount,
    isPrimary: Boolean(identity.isPrimary),
    isActive: Boolean(identity.isActive),
    provenance: serializeIdentityProvenance(identity),
  };
}

/** A merged-away contact's row says which contact it was merged into (#582). */
function mergedIntoField(metadata: string | null): { mergedIntoContactId?: string } {
  const into = mergedIntoContactId(metadata);
  return into ? { mergedIntoContactId: into } : {};
}

export async function handleQueryContacts(input: z.infer<typeof queryContactsSchema>) {
  // The schema trims and requires a character, and exactPersonNameKey keeps any non-empty input.
  const nameKey = input.name === undefined ? undefined : exactPersonNameKey(input.name);
  try {
    const result = listContacts({
      search: input.search,
      email: input.email,
      nameKey,
      ids: input.contactId === undefined ? undefined : [input.contactId],
      // A forced match by id must see an archived contact, to report it rather than "missing".
      includeArchived: input.contactId === undefined ? undefined : true,
      funnelStage: input.funnelStage,
      relationshipGoal: input.relationshipGoal,
      relationshipGoalStatus: input.relationshipGoalStatus,
      platform: input.platform,
      platformUserId: input.platformUserId,
      page: input.page,
      pageSize: input.pageSize ?? DEFAULT_PAGE_SIZE,
      sort: input.sort,
      order: input.order,
      createdSource: input.createdSource,
      createdSourceDetail: input.createdSourceDetail,
      createdWorkflowRunId: input.createdWorkflowRunId,
      createdTemplateId: input.createdTemplateId,
      minEnrichmentScore: input.minEnrichmentScore,
      maxEnrichmentScore: input.maxEnrichmentScore,
      tags: input.tags,
      excludeTags: input.excludeTags,
      nicheId: input.nicheId,
      sharedOnly: !input.includeLocalOnly,
      fitTier: input.fitTier,
      minFitScore: input.minFitScore,
      missing: input.missing,
      missingPlatform: input.missingPlatform,
    });
    const notes = input.includeLocalOnly ? [] : [
      ...(input.nicheId ? [PRIVATE_NICHE_MEMBERS_NOTE] : []),
      ...(input.missing ? [PRIVATE_MISSING_NOTE] : []),
    ];

    return {
      total: result.total,
      ...(input.person && input.email?.includes("@")
        ? { person: { isAccount: false, ...findPersonAt(input.person, [input.email.trim()], !input.includeLocalOnly) } }
        : input.person && input.contactId ? nameFromPerson(input.contactId, input.person, !input.includeLocalOnly) : {}),
      ...(nameKey === undefined ? {} : { nameKey }),
      ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
      contacts: result.data.map((c) => ({
        id: c.id,
        name: c.name,
        tags: c.tags,
        archived: isContactArchived(c),
        ...mergedIntoField(c.metadata),
        company: c.company,
        title: c.title,
        email: c.email,
        primaryEmail: c.primaryEmail,
        channelCount: c.channelCount,
        score: c.enrichmentScore,
        stage: c.funnelStage,
        relationshipGoal: c.relationshipGoal,
        relationshipGoalStatus: c.relationshipGoalStatus,
        platform: primaryPlatform(c.identities),
        identityCount: c.identities.length,
        identities: c.identities.map(serializeContactIdentityRef),
        resolvedAvatarUrl: c.resolvedAvatarUrl,
        emailCandidates: input.includeLocalOnly
          ? listContactEmailCandidates(c.id)
          : withoutPrivateCandidates(listContactEmailCandidates(c.id)),
        ...serializeContactBirthFields(c),
        ...serializeContactFitFields(c),
      })),
    };
  } catch (error) {
    if (error instanceof CreatedSourceDetailFilterError) {
      throw new AgentToolError("VALIDATION_ERROR", error.message);
    }
    throw error;
  }
}

export async function handleResolvePlatformClaim(
  input: z.infer<typeof resolvePlatformClaimSchema>,
) {
  const claim = resolvePlatformClaim(assertPlatform(input.platform), input.platformUserId);
  const person = input.platform === "gmail" && input.person ? { person: findPersonWithGmail(input.person, input.platformUserId) } : {};
  if (!claim.claimed) {
    // An unclaimed account may still belong to a contact imported without identities (#622).
    const possibleDuplicates = possibleDuplicatesFor(input.name);
    return { claimed: false, ...(possibleDuplicates.length > 0 ? { possibleDuplicates } : {}), ...person };
  }
  return { claimed: true, claimant: claim.claimant, ...person };
}

type SentPerson = NonNullable<z.infer<typeof resolvePlatformClaimSchema>["person"]>;

/**
 * Whom `create_contact` would find at these addresses by the name; with `sharedOnly`, without those who have it only as a private one.
 * Only reads. Whoever asks for many people reads `merged` and `byHandle` once for all of them: each goes through all contacts or "gmail" accounts.
 */
export function findPersonAt(
  { name, planned }: SentPerson, addresses: Iterable<string>, sharedOnly: boolean,
  { merged = createMergedNames(), byHandle }: { merged?: MergedNames; byHandle?: ContactsByHandle } = {},
) {
  let several: string[] = [];
  for (const address of addresses) {
    const { contact, fitting } = findNameAtAddress({ name: fullNameOf({ name }) || name }, peopleAt(address, planned, { merged, byHandle }), { sharedOnly, merged });
    if (contact) return { found: "contact", contactIds: [contact.id] };
    if (several.length === 0) several = fitting.map(({ id }) => id);
  }
  return { found: several.length > 0 ? "several" : "none", contactIds: several };
}

/**
 * Which name `enrich_contact` gives a contact for this person, and at which addresses others are compared with it then; with
 * `sharedOnly`, without the private ones. Only reads.
 */
function nameFromPerson(contactId: string, { name, byAddress, planned = [] }: SentPerson, sharedOnly: boolean) {
  const { otherNames } = createCardMatcher();
  const [contact] = plannedPeople([planned.find(({ id }) => id === contactId) ?? { id: contactId }], otherNames);
  if (!contact) return {};
  const named = withNameOf(contact, { name }, otherNames, byAddress === true);
  if (named.name === contact.name) return { person: { takesName: null } };
  const emails = listContactChannels(contactId).flatMap((one) =>
    one.channelType === "email" && !(sharedOnly && one.scope !== "shared") ? [one.valueNormalized] : []);
  const handles = (contact.identities ?? []).flatMap(({ platform, platformUserId, platformHandle }) => {
    if (platform !== "gmail") return [];
    const [id, handle] = [bareAccount(platformUserId).replace(`#${contactId}`, ""), bareAccount(platformHandle ?? undefined)];
    return [...(GOOGLE_ACCOUNT_ID.test(id) ? [] : [id]), ...(isGmailAddress(handle) ? [handle] : [])];
  });
  return { person: { takesName: { name: named.name, nameKey: exactPersonNameKey(named.name), emails, handles: [...new Set(handles)] } } };
}

/** The same for a "gmail" account, with its ID and handle as `create_contact` would get them. */
function findPersonWithGmail(person: SentPerson, claimKey: string) {
  const { platformHandle, platformUserId = platformHandle ? undefined : claimKey } = person;
  const account = { platform: "gmail" as const, platformUserId, platformHandle };
  return { isAccount: !sharedGmailId(account), ...findPersonAt(person, gmailAddressesOf(account), true) };
}

export async function handleAttestSnowballLinkedInIdentity(
  input: z.infer<typeof attestSnowballLinkedInIdentitySchema>,
  dependencies: {
    attest?: typeof attestSnowballLinkedInIdentity;
  } = {},
) {
  let run;
  try {
    run = resolveSnowballIdentityScope(input.snowballScopeToken);
  } catch (error) {
    throw snowballEvidenceToolError(error);
  }
  try {
    return await (dependencies.attest ?? attestSnowballLinkedInIdentity)(input);
  } catch (error) {
    const reason = error instanceof SnowballIdentityEvidenceError
      ? error.reason
      : "attestation_execution_error";
    const message = error instanceof Error
      ? error.message
      : "LinkedIn identity attestation failed";
    const proposed = {
      run,
      candidateName: input.candidateName,
      candidateCompany: input.candidateCompany,
      candidateTitle: input.candidateTitle,
      profileUrl: input.profileUrl,
      reason,
      details: error instanceof SnowballIdentityEvidenceError ? error.details : undefined,
    };
    const candidate = reason === "check_paused"
      ? recordUnopenedSnowballCandidate(proposed)
      : recordSnowballCandidateFailure({
          ...proposed,
          message,
          observedPicture:
            error instanceof SnowballIdentityEvidenceError ? error.observedPicture : undefined,
        });
    storeStopAfterUnavailableProfiles(run.id);
    throw snowballEvidenceToolError(error, candidate ? {
      candidateId: candidate.id,
      candidateStatus: candidate.status,
      checkFinished: candidate.checkFinished,
      quarantined: true,
    } : {});
  }
}

/** One per run that found the profile, so a page of 100 rows stays readable after many runs. */
const MAX_OTHER_CANDIDATE_IDS = 20;

export async function handleListSnowballCandidates(
  input: z.infer<typeof listSnowballCandidatesSchema>,
) {
  const { onePerProfile, ...filter } = input;
  const { data, total } = onePerProfile ? listSnowballCards(filter) : listSnowballCandidates(filter);
  const cards = readSnowballCardsOf(data.map(({ id }) => id));
  return {
    total,
    data: data.map((candidate) => {
      const card = cards.get(candidate.id)!;
      const others = card.rows.flatMap(({ id }) => id === candidate.id ? [] : [id]);
      const row: Partial<SnowballCardView> & SnowballCandidateView = { ...candidate };
      // These are for the page. The fields below say the same for a row and for a card.
      delete row.version;
      delete row.foundInRuns;
      delete row.knownContact;
      return {
        ...row,
        profileStatus: card.status,
        // A promoted row names its own contact, also when the profile is somebody else's.
        contactId: candidate.status === "promoted"
          ? candidate.promotedContactId
          : card.contact?.id ?? (card.status === "promoted" ? card.shown.promotedContactId : null),
        otherCandidateIds: others.slice(0, MAX_OTHER_CANDIDATE_IDS),
        otherCandidateCount: others.length,
      };
    }),
  };
}

export async function handleUpdateSnowballCandidates(
  input: z.infer<typeof updateSnowballCandidatesSchema>,
) {
  const results = reviewSnowballCandidates(
    input.action,
    input.candidateIds.map((id) => ({ id })),
  );
  const counts: Partial<Record<SnowballCandidateReviewOutcome, number>> = {};
  for (const { outcome } of results) counts[outcome] = (counts[outcome] ?? 0) + 1;
  return {
    action: input.action,
    counts,
    results: results.map(({ id, ...result }) => ({ candidateId: id, ...result })),
  };
}

export async function handleGetContact(input: z.infer<typeof getContactSchema>) {
  const contact = getContactById(input.contactId, { sharedOnly: !input.includeLocalOnly });
  if (!contact) {
    return { error: `Contact not found: ${input.contactId}` };
  }

  const rejectedCompanies = listRejectedCompanies(contact.id, { showPrivate: input.includeLocalOnly ?? false });
  return {
    id: contact.id,
    name: contact.name,
    firstName: contact.firstName,
    lastName: contact.lastName,
    email: contact.email,
    primaryEmail: contact.primaryEmail,
    primaryPhone: contact.primaryPhone,
    channelCount: contact.channelCount,
    channels: contact.channels.map((ch) => ({
      channelType: ch.channelType,
      value: ch.value,
      isPrimary: ch.isPrimary,
      isVerified: ch.isVerified,
    })),
    employments: contact.employments.map((employment) => ({
      id: employment.id,
      orgId: employment.orgId,
      orgName: employment.orgName,
      title: employment.title,
      isCurrent: employment.isCurrent,
      startedAt: employment.startedAt,
      endedAt: employment.endedAt,
    })),
    ...(rejectedCompanies.length > 0 ? { rejectedCompanies } : {}),
    currentEmployment: contact.currentEmployment,
    company: contact.company,
    title: contact.title,
    headline: contact.headline,
    bio: contact.bio,
    location: contact.location,
    website: contact.website,
    resolvedAvatarUrl: contact.resolvedAvatarUrl,
    platform: primaryPlatform(contact.identities),
    funnelStage: contact.funnelStage,
    relationshipGoal: contact.relationshipGoal,
    relationshipGoalStatus: contact.relationshipGoalStatus,
    relationshipGoalUpdatedAt: contact.relationshipGoalUpdatedAt,
    enrichmentScore: contact.enrichmentScore,
    tags: contact.tags,
    aliases: contact.aliases,
    identities: contact.identities.map(serializeContactIdentity),
    emailCandidates: input.includeLocalOnly
      ? listContactEmailCandidates(contact.id)
      : withoutPrivateCandidates(listContactEmailCandidates(contact.id)),
    ...serializeContactBirthFields(contact),
    ...serializeContactFitFields(contact),
    ...serializeContactEvents(contact.id, input.includeLocalOnly ?? false),
    ...(input.includeEvidence ? { evidence: listFieldEvidence(contact) } : {}),
    ...nurtureNextStepFor(input.runId, contact),
  };
}

export async function handleAuditContactEvidence(input: z.infer<typeof auditContactEvidenceSchema>) {
  const audit = await auditContactEvidence(input);
  return input.includeLocalOnly ? audit : { ...audit, note: PRIVATE_EVIDENCE_NOTE };
}

/** The next step's facts for a nurture run (#550). No key at all for any other call. */
function nurtureNextStepFor(runId: string | undefined, contact: ContactDTO) {
  const nextStep = runId ? readNurtureNextStep(runId, contact) : null;
  return nextStep ? { nextStep } : {};
}

/** Record what a nurture run does next with one contact (#550). */
export async function handleRecordNextStep(input: z.infer<typeof recordNextStepSchema>) {
  const { decision, nextStep } = recordNurtureDecision(input);
  return {
    recorded: true,
    runId: input.runId,
    contactId: decision.contactId,
    step: decision.step,
    surface: decision.surface,
    lookAgainAt: decision.lookAgainAt === null ? null : new Date(decision.lookAgainAt * 1000).toISOString(),
    lookAgainWhen: decision.lookAgainWhen,
    nextStep,
    message: decision.step === "wait"
      ? `Recorded. Write no draft for this contact now. Waiting is a finished, successful result. ${NURTURE_NO_REMINDER}`
      : decision.surface
        ? `Recorded. Propose a draft for ${decision.surface}. It still needs its audit and the operator's approval.`
        : "Recorded. Signals can't hold a draft for this step: name it in your report for the operator.",
  };
}

/** The contact's events (#564), newest first, at most `CONTACT_EVENTS_LIMIT`, with the full count. */
function serializeContactEvents(contactId: string, includeLocalOnly: boolean) {
  const { events, total } = listContactEvents(contactId, { includeLocalOnly });
  return { events, eventsTotal: total };
}

function isContactArchived(contact: { metadata?: string | null }): boolean {
  if (!contact.metadata) return false;
  try {
    const meta = JSON.parse(contact.metadata);
    return meta.archived === 1 || meta.archived === true;
  } catch {
    return false;
  }
}

function findMatchingExistingContact(
  input: z.infer<typeof createContactSchema>,
  sameNameAndCompany: () => ContactDTO[],
): ExistingContact {
  // 1. By platform identity claim. An address, or a "gmail" handle, isn't one: step 2 compares the name there.
  const sharedId = sharedGmailId(input);
  if (input.platform && !sharedId) {
    const p = assertPlatform(input.platform);
    const userIdOrHandle = (input.platformUserId || input.platformHandle || "").trim().replace(/^@/, "");
    if (userIdOrHandle) {
      const claim = resolvePlatformClaim(p, userIdOrHandle);
      if (claim.claimed && claim.claimant.kind === "contact") {
        const contact = getContactById(claim.claimant.contactId);
        if (contact && !isContactArchived(contact)) {
          return { contact };
        }
      }
    }
  }

  // Also check channels for platform matches
  if (input.channels) {
    for (const ch of input.channels) {
      const p = ch.channelType;
      if (p === "x" || p === "linkedin" || p === "gmail" || p === "substack" || p === "instagram" || p === "facebook" || p === "threads" || p === "tiktok" || p === "youtube" || p === "bluesky" || p === "telegram" || p === "whatsapp") {
        const val = ch.value?.trim().replace(/^@/, "");
        if (val && !sharedGmailIn(ch)) {
          try {
            const claim = resolvePlatformClaim(assertPlatform(p), val);
            if (claim.claimed && claim.claimant.kind === "contact") {
              const contact = getContactById(claim.claimant.contactId);
              if (contact && !isContactArchived(contact)) {
                return { contact };
              }
            }
          } catch {
            // Ignore non-standard platform names
          }
        }
      }
    }
  }

  // 2. By email and name: two people can share an address (#766)
  let emailAlreadyKnown: EmailAlreadyKnown | undefined;
  let isHandleKnown = false;
  const email = input.email?.trim() || input.channels?.find((ch) => ch.channelType === "email")?.value?.trim();
  const addresses = gmailAddressesOf(input);
  for (const channel of input.channels ?? []) {
    const shared = sharedGmailIn(channel);
    if (shared) addresses.add(shared);
  }
  if (email?.includes("@")) addresses.add(email);
  for (const address of addresses) {
    const byEmail = findContactByEmailAndName(input, address);
    if (byEmail.contact) return { contact: byEmail.contact, isByEmail: true };
    if (!emailAlreadyKnown && byEmail.emailAlreadyKnown) isHandleKnown = !address.includes("@");
    emailAlreadyKnown ??= byEmail.emailAlreadyKnown;
  }

  // 3. By normalized name + company. The keys fold accents, Đ, ß, ø ..., which a SQL LIKE on the
  // name can't, so the candidates come from the company's current employees. The query already
  // matched the name key and a current job at the company, any current job and not only the one
  // `company` shows, so it is the only check here. listContacts orders the matches the same way
  // as before (self first, then newest). Only an unambiguous match is reused: with two or more
  // contacts of that name at the company, the name can't say which one this is, so none is
  // chosen and `possibleDuplicatesFor` reports them all (#622). The caller computes the list once
  // and passes it to both. Nguyễn Anh Hà isn't Nguyễn Hà Anh at the same company either (#766).
  const sameName = sameNameAndCompany();
  const candidates = sameName.filter((one) => !hasMixedUpName(input, one));
  if (candidates.length === 1) return { contact: getContactById(candidates[0].id) };

  // A contact that is no person, such as a platform actor, can hold the account too. It isn't named as somebody with the address.
  const isHeld = [...addresses].some((address) => {
    const claim = resolvePlatformClaim("gmail", address);
    return claim.claimed && claim.claimant.kind === "contact";
  });
  return { emailAlreadyKnown, isHandleKnown, wasReused: !!emailAlreadyKnown || isHeld || sameName.length === 1 };
}

export const bareAccount = (value: string | undefined) => (value ?? "").trim().replace(/^@/, "");

export type SentAccount = Pick<z.infer<typeof createContactSchema>, "platform" | "platformUserId" | "platformHandle">;

/** Google's own ids and those of the import, also when they come as the handle. */
const GOOGLE_ACCOUNT_ID = /^(?:c?\d+|takeout:.+)$/;

/**
 * What a call names a "gmail" account by, when several people can have it: an address, or a handle without an id or with the
 * same one, because Google has no handles of its own (#766). Undefined for an id, which one person has.
 */
export function sharedGmailId(input: SentAccount): string | undefined {
  if (input.platform !== "gmail") return undefined;
  const id = bareAccount(input.platformUserId || input.platformHandle);
  const isHandle = !input.platformUserId || id === bareAccount(input.platformHandle);
  const isShared = isGmailAddress(id) || (isHandle && id !== "" && !GOOGLE_ACCOUNT_ID.test(id));
  return isShared ? id : undefined;
}

/** The same for a channel of the type "gmail". That is no type that can be stored, but an address can, as an email. */
const sharedGmailIn = (channel: { channelType: string; value: string }) =>
  channel.channelType === "gmail" ? sharedGmailId({ platform: "gmail", platformHandle: channel.value }) : undefined;

/** The ID of the contact's "gmail" account that has this address only as its handle, unless another one has it as the ID. */
function accountWithHandle({ id, identities }: ContactDTO, address: string): string | undefined {
  const accounts = identities.filter((one) => one.platform === "gmail");
  if (accounts.some((one) => one.platformUserId === sharedAccountId(address, id))) return undefined;
  return accounts.find((one) => one.platformHandle === address)?.platformUserId;
}

const NOT_PROFILE_VALUES = ["isPrimary", "isActive"];

/** Without the profile values that the account has already, for a call that names it only by its address. The stats in `platformData` count, too. */
function onlyGaps<T extends Partial<Record<keyof ContactIdentity, unknown>>>(stored: ContactIdentity, sent: T): Partial<T> {
  const has = (key: string) => ![undefined, null, "", "{}"].includes(stored[key as keyof ContactIdentity] as string | null | undefined);
  const hasStats = ["followersCount", "followingCount", "postsCount", "listedCount"].some(has);
  const isKept = (key: string) => !NOT_PROFILE_VALUES.includes(key) && (has(key) || (key === "platformData" && hasStats));
  return Object.fromEntries(Object.entries(sent).filter(([key]) => !isKept(key))) as Partial<T>;
}

/** Where people are looked up by name for a "gmail" account: its address or handle, and the address that comes next to an ID. */
export function gmailAddressesOf(input: SentAccount): Set<string> {
  const handle = input.platform === "gmail" ? bareAccount(input.platformHandle) : "";
  const sharedId = sharedGmailId(input);
  return new Set([...(isGmailAddress(handle) ? [handle] : []), ...(sharedId ? [sharedId] : [])]);
}

/** Why a new contact was made although its email address was known, and who has that address. */
type EmailAlreadyKnown = {
  reason: "other_name" | "several_fit";
  contacts: { id: string; name: string | null; company: string | null }[];
};

/** `wasReused`: there is no contact now, but before names were compared (#766) the call was put on one. */
type ExistingContact = {
  contact?: ContactDTO; isByEmail?: boolean; emailAlreadyKnown?: EmailAlreadyKnown; isHandleKnown?: boolean; wasReused?: boolean;
};

const EMAIL_ALREADY_KNOWN_LIMIT = 5;

/**
 * What can be stored of the channels or employments of a new contact. The reuse of a contact by its
 * email address alone, or by the words of its name, never looked at them, so a call that got through then isn't refused now because
 * of one of them (#766). An id can only be another contact's, so the entry is stored as a new one.
 */
function storable<T extends { id?: string }>(
  sent: T[] | undefined,
  validate: (entry: T) => void,
  notSaved: string[],
): T[] | undefined {
  const kept = sent?.flatMap((entry) => {
    const asNew = { ...entry, id: undefined };
    try {
      validate(asNew);
      return [asNew];
    } catch (error) {
      notSaved.push(error instanceof Error ? error.message : String(error));
      return [];
    }
  });
  return kept?.length === 0 ? undefined : kept;
}

/** The people of a preview, with the names that they will have by then: `takes` are those whose name was given to them, in this order. */
function plannedPeople(planned: NonNullable<SentPerson["planned"]>, otherNames: (contact: KnownContact) => PersonName[]): KnownContact[] {
  const stored = new Map(getContactsByIds(planned.flatMap(({ id, name }) => (name === undefined ? [id] : []))).map((one) => [one.id, one]));
  return planned.flatMap(({ id, name, takes = [] }) => {
    const person = name === undefined ? stored.get(id) : plannedContact(id, fullNameOf({ name }) || name);
    return person ? [takes.reduce((one, taken) => withNameOf(one, { name: taken.name }, otherNames, taken.byAddress === true), person)] : [];
  });
}

/** `asPlanned` gives a contact the name that it will have by then, for a preview. */
type AtAddress = { email: string; holders: KnownContact[]; listed: (found: ContactDTO[]) => ContactDTO[]; asPlanned: (contact: ContactDTO) => ContactDTO };

/** Who has a "gmail" account with the address, or with a handle that is none, and everybody in `planned`, for a preview. */
function peopleAt(email: string, planned: SentPerson["planned"] = [], { merged, byHandle }: { merged?: MergedNames; byHandle?: ContactsByHandle } = {}): AtAddress {
  // Hundreds of people can have the address, so everybody there is looked at, and not only the newest. That includes contacts that
  // aren't people (platform actors), which the list leaves out.
  const people = new Map(plannedPeople(planned, createCardMatcher(merged).otherNames).map((one) => [one.id, one]));
  const asPlanned = (one: ContactDTO): ContactDTO => people.get(one.id) ?? one;
  const stored = (found: ContactDTO[]) => (found.length > 0 ? listContacts({ ids: found.map(({ id }) => id), pageSize: found.length }).data.map(asPlanned) : []);
  const isNew = new Set(planned.flatMap(({ id, name: sent }) => (sent === undefined ? [] : [id])));
  const listed = (found: ContactDTO[]) => [...found.filter(({ id }) => isNew.has(id)), ...stored(found.filter(({ id }) => !isNew.has(id)))];
  return { email, holders: [...holdersOfSharedId(email, byHandle), ...people.values()], listed, asPlanned };
}

/** The contact at this address whose name fits, by the same rule as for an imported card, or everybody who fits when nobody is clearly the one. */
function findNameAtAddress(
  input: PersonName, { email, holders, listed, asPlanned }: AtAddress, { sharedOnly = false, merged }: { sharedOnly?: boolean; merged?: MergedNames } = {},
): { contact?: ContactDTO; fitting: ContactDTO[] } {
  const name = { name: input.name, firstName: input.firstName, lastName: input.lastName };
  // What an earlier call with the same name created, so that a repeated call never adds another one.
  const has = (sent: string | null | undefined, stored: string | null) => !sent || sent === (stored ?? "");
  const [same] = listed(
    [...contactsWithChannel("email", [email], sharedOnly), ...holders].filter((one) => {
      const contact = asPlanned(one);
      return contact.name === input.name &&
        (namesFit(name, contact) || (has(input.firstName, contact.firstName) && has(input.lastName, contact.lastName)));
    }),
  );
  if (same) return { contact: same, fitting: [] };

  const matcher = createCardMatcher(merged, holders, sharedOnly);
  const found = matcher.find(personAt(name, email));
  if (found.kind === "known" && listed([found.contact]).length > 0) return { contact: found.contact, fitting: [] };
  const fitting = found.kind === "unclear" ? listed(found.fitting) : [];
  // A contact that is known only by the address fits everybody, so it doesn't stand against somebody with a name.
  const named = fitting.filter(matcher.isNamed);
  return { fitting, ...(named.length === 1 && hasRealName(name) ? { contact: named[0] } : {}) };
}

/** The contact with this email address and a name that fits (`findNameAtAddress`), or else those who fit, or who has the address when nobody fits. */
function findContactByEmailAndName(input: z.infer<typeof createContactSchema>, email: string): ExistingContact {
  const there = peopleAt(email);
  // Self first, then newest, as listContacts orders them.
  const withEmail = listContacts({ email, pageSize: 100 }).data.filter((contact) => !isContactArchived(contact));
  withEmail.push(...there.listed(there.holders.filter(({ id }) => !withEmail.some((one) => one.id === id))));
  if (withEmail.length === 0) return {};

  const { contact, fitting } = findNameAtAddress(input, there);
  if (contact) return { contact };
  return {
    emailAlreadyKnown: {
      reason: fitting.length > 0 ? "several_fit" : "other_name",
      contacts: (fitting.length > 0 ? fitting : withEmail).slice(0, EMAIL_ALREADY_KNOWN_LIMIT).map((contact) => ({
        id: contact.id,
        name: withoutAddressOrPhone(fullNameOf(contact)),
        company: withoutAddressOrPhone(shownContact(contact).company),
      })),
    },
  };
}

function emailAlreadyKnownMessage({ reason, contacts }: EmailAlreadyKnown, isHandleKnown = false): string {
  const ids = contacts.map((contact) => contact.id).join(", ");
  const what = isHandleKnown ? 'The "gmail" handle' : "The email address";
  return (
    (reason === "several_fit"
      ? ` ${what} and the name fit more than one existing contact (${ids}), so none was changed.`
      : ` ${what} already belongs to an existing contact with another name (${ids}), which was not changed.`) +
    " Check with get_contact and, if one is the same person, merge with merge_contacts."
  );
}

type CompanyInput = {
  company?: string | null;
  employments?: z.infer<typeof createContactSchema>["employments"];
};

/**
 * The companies the input says the person currently works at: `company`, and every current entry
 * of `employments[]`. An entry is current unless `isCurrent` is false, and its org is `orgId` when
 * given, else `orgName`, as create_contact stores them.
 */
function currentCompanyNames(input: CompanyInput): string[] {
  const names: string[] = [];
  if (input.company?.trim()) names.push(input.company);
  for (const employment of input.employments ?? []) {
    if (employment.isCurrent === false) continue;
    const orgId = employment.orgId?.trim();
    const name = orgId ? getOrgById(orgId)?.name : employment.orgName?.trim();
    if (name) names.push(name);
  }
  return names;
}

/** Non-archived contacts with `input.name`'s `personNameKey` currently at one of the input's current companies. */
function listSameNameAndCompany(input: { name?: string } & CompanyInput): ContactDTO[] {
  if (!input.name) return [];
  const personKey = personNameKey(input.name);
  const ids = new Set<string>();
  for (const companyKey of new Set(currentCompanyNames(input).map(orgNameKey))) {
    for (const id of listContactIdsByNameAndCompanyKey(personKey, companyKey)) ids.add(id);
  }
  if (ids.size === 0) return [];
  return listContacts({ ids: [...ids], pageSize: ids.size }).data.filter((cand) => !isContactArchived(cand));
}

/** Whether a title sent with this company is about the contact's current job (#811). */
function isTitleForJobAt(current: string | null, sent: string | undefined): boolean {
  return !current || !sent?.trim() || isSameCompanyName(current, sent);
}

/** Whether two names with the same `personNameKey` have their words in another order that no moved family name explains. */
export function hasMixedUpName({ name, firstName, lastName }: PersonName, contact: Pick<ContactDTO, "name" | "firstName" | "lastName">): boolean {
  const [words, known] = [normalizePersonName(name), normalizePersonName(contact.name)];
  const sent = { name, firstName, lastName };
  return words !== known && !isSameName(sent, contact, "letters") && !isSameName(contact, sent, "letters");
}

/** A contact as an answer shows it: without private channels and employments, as in get_contact without the flag. */
function shownContact(contact: ContactDTO): ContactDTO {
  return getContactById(contact.id, { sharedOnly: true }) ?? contact;
}

/** At most this many possible duplicates are returned; the agent can list the rest with query_contacts {name}. */
export const POSSIBLE_DUPLICATE_LIMIT = 25;

type PossibleDuplicate = {
  id: string;
  name: string;
  company: string | null;
  /** The company of the new contact was rejected for this one (#747). */
  rejectedCompany?: RejectedCompany;
};

/**
 * Existing contacts a new contact by this name may duplicate (#622): the same name as
 * `query_contacts {name}` and the CLI import's `possible_duplicate` compare it (`exactPersonNameKey`),
 * plus any same-name contacts at the same company (`personNameKey`, so also "Fan Linxi" for
 * "Linxi Fan"). Archived contacts are left out. A name alone never merges: these are only reported.
 */
function possibleDuplicatesFor(name: string | undefined, sameNameAndCompany: ContactDTO[] = [], companies: { orgId?: string; orgName?: string }[] = []): PossibleDuplicate[] {
  const nameKey = exactPersonNameKey(name ?? "");
  if (!nameKey) return [];
  const byId = new Map<string, ContactDTO>();
  for (const cand of sameNameAndCompany) byId.set(cand.id, cand);
  for (const cand of listContacts({ nameKey, pageSize: POSSIBLE_DUPLICATE_LIMIT }).data) {
    if (!isContactArchived(cand)) byId.set(cand.id, cand);
  }
  const orgIds = new Set(companies.map(({ orgId, orgName }) =>
    orgId?.trim() ? resolveSurvivingOrgId(orgId.trim()) : orgName?.trim() ? findOrgByName(orgName)?.id : undefined));
  return [...byId.values()].slice(0, POSSIBLE_DUPLICATE_LIMIT).map((cand) => {
    const rejectedCompany = listRejectedCompanies(cand.id, { showPrivate: false }).find((one) => orgIds.has(one.orgId));
    return { id: cand.id, name: cand.name, company: shownContact(cand).company ?? null, ...(rejectedCompany ? { rejectedCompany } : {}) };
  });
}

function possibleDuplicateMessage(candidates: PossibleDuplicate[]): string {
  return (
    ` Possible duplicate of ${candidates.length} existing contact${candidates.length === 1 ? "" : "s"} with the same name ` +
    `(${candidates.map((c) => c.id).join(", ")}); nothing was merged. Check them with get_contact and, ` +
    "if one is the same person, merge with merge_contacts."
  );
}

export async function handleCreateContact(
  input: z.infer<typeof createContactSchema>,
  context?: AgentToolContext,
) {
  if (input.avatarUrl !== AUTO_AVATAR) return writeContact(input, false);
  const result = writeContact({ ...input, avatarUrl: undefined }, true);
  return { ...result, avatarOutcome: queueContactAvatar(result.id, context?.afterResponse) };
}

function writeContact(input: z.infer<typeof createContactSchema>, isAutoAvatar: boolean) {
  assertProvenanceAllowed(input);
  let suppliedIds: { workflowRunId: string | null; templateId: string | null };
  try {
    suppliedIds = validateWorkflowRunAndTemplateIds({
      workflowRunId: input.workflowRunId,
      templateId: input.templateId,
    });
  } catch (error) {
    throw new AgentToolError(
      "VALIDATION_ERROR",
      error instanceof Error ? error.message : "Invalid workflow context",
    );
  }

  if (input.identityEvidenceToken) {
    try {
      return db.transaction(() => {
        const snowballEvidence = claimSnowballLinkedInEvidence({
          identityEvidenceToken: input.identityEvidenceToken!,
          candidateName: input.name,
          candidateCompany: input.company,
          candidateTitle: input.title,
          workflowRunId: suppliedIds.workflowRunId,
          templateId: suppliedIds.templateId,
        });
        const result = createContactWithResolvedEvidence(input, suppliedIds, snowballEvidence);
        if (isAutoAvatar) excludeSnowballViewerPhoto(result.id, snowballEvidence.sessionViewerAvatarUrl);
        return result;
      });
    } catch (error) {
      if (error instanceof SnowballIdentityEvidenceError) {
        throw snowballEvidenceToolError(error);
      }
      throw error;
    }
  }
  if (
    isRunningLinkedInNetworkSnowballRun(suppliedIds.workflowRunId) ||
    (input.platform === "linkedin" &&
      (isRunningNetworkSnowballRun(suppliedIds.workflowRunId) ||
        (!suppliedIds.workflowRunId && hasRunningNetworkSnowballRun())
      ))
  ) {
    throw snowballEvidenceRequiredError();
  }

  // One transaction, like the Snowball branch above: the contact insert, its identity, notes
  // and enrichment recalculation commit together. A failure after the insert (a rejected
  // identity, a failed write) rolls the contact back instead of leaving an orphan that a
  // corrected retry would then duplicate (#568).
  return db.transaction(() => createContactWithResolvedEvidence(input, suppliedIds));
}

/** For the tools that only fill gaps: a profile field of only spaces has nothing to fill (#754). */
function withoutBlankProfileFields<T extends Partial<Record<ContactProfileField, string>>>(
  data: T,
): T {
  const kept = { ...data };
  for (const field of CONTACT_PROFILE_FIELDS) {
    if (profileValueOrNull(kept[field]) === null) delete kept[field];
  }
  return kept;
}

const SHOWN_AVATAR_URL_LENGTH = 120;

/** What the caller is told when no picture address was kept although one was sent (#561). */
function describeSkippedAvatar(
  sent: string | undefined,
  kept: string | undefined,
  { hasEvidence, isNameShared = false }: { hasEvidence: boolean; isNameShared?: boolean },
) {
  const address = sent?.trim();
  if (!address || kept) return null;
  const avatarUrl = address.length > SHOWN_AVATAR_URL_LENGTH
    ? `${address.slice(0, SHOWN_AVATAR_URL_LENGTH)}…`
    : address;
  // A valid address is dropped only by a Network Snowball run.
  const isValid = usableAvatarUrl(address) !== null;
  const reason = isValid
    ? "it is one of LinkedIn's small pictures (50 or 100 pixels) or the picture of the signed-in account"
    : "a picture address must be a valid http:// or https:// address with a host";
  // LinkedIn evidence is used up by this call, so while the run works no other call adds a picture.
  const calls = isValid || hasEvidence
    ? ""
    : "If the contact has a platform account, send a public address with upsert_contact_identity. " +
      // With several contacts of that name at the company, another call would add one more.
      (isNameShared ? "" : "If it has an email address or a current company, you can also call create_contact " +
        "again with the same details and a public address. ");
  return {
    fields: { avatarNotSaved: { avatarUrl, reason } },
    message: ` The picture address "${avatarUrl}" was not kept: ${reason}. ${calls}A person can upload a picture on the contact's page.`,
  };
}

function createContactWithResolvedEvidence(
  sentInput: z.infer<typeof createContactSchema>,
  suppliedIds: { workflowRunId: string | null; templateId: string | null },
  snowballEvidence?: ClaimedSnowballLinkedInEvidence,
) {
  // An agent can send the address or "Unknown" as the name. Then the first and last name say who it is.
  const input = { ...sentInput, name: fullNameOf(sentInput) || sentInput.name };
  const effectiveInput: z.infer<typeof createContactSchema> = snowballEvidence
    ? {
        ...input,
        workflowRunId: snowballEvidence.workflowRunId,
        templateId: snowballEvidence.templateId ?? undefined,
        platform: "linkedin",
        platformUserId: snowballEvidence.platformUserId,
        platformHandle: snowballEvidence.platformHandle,
        platformUrl: snowballEvidence.platformUrl,
      }
    : input;
  const {
    workflowRunId: _workflowRunId,
    templateId: _templateId,
    identityEvidenceToken: _identityEvidenceToken,
    ...sent
  } = effectiveInput;
  const rest = withoutBlankProfileFields(sent);
  const resolvedIds = snowballEvidence
    ? {
        workflowRunId: snowballEvidence.workflowRunId,
        templateId: snowballEvidence.templateId,
      }
    : suppliedIds;

  let refuseHeldAccount = () => {};
  if (rest.platform && (rest.platformUserId || rest.platformHandle)) {
    const platform = assertPlatform(rest.platform);
    const platformUserId = (rest.platformUserId ?? rest.platformHandle ?? "")
      .trim()
      .replace(/^@/, "");
    if (!snowballEvidence) {
      // Before dedupe, with no in-place exemption: create_contact finds its contact by these
      // values, so a junk handle another contact already holds must not route this one there.
      assertIdentityValuesAllowed({
        platform,
        platformUserId: rest.platformUserId ?? rest.platformHandle,
        platformHandle: rest.platformHandle,
        platformUrl: rest.platformUrl,
        allowUnusualHandle: rest.allowUnusualHandle,
      });
    }
    try {
      rest.avatarUrl = validateIdentityAvatarUrl(rest.avatarUrl);
      if (snowballEvidence) {
        assertSnowballAvatarMatchesEvidence(snowballEvidence, rest.avatarUrl);
        rest.avatarUrl = resolveSnowballLinkedInAvatarUrl(snowballEvidence, rest.avatarUrl);
      }
    } catch (error) {
      throw new AgentToolError(
        "VALIDATION_ERROR",
        error instanceof Error ? error.message : "Invalid avatarUrl",
      );
    }
    refuseHeldAccount = () => {
      const claim = resolvePlatformClaim(platform, platformUserId);
      if (
        claim.claimed &&
        (claim.claimant.kind === "org" || claim.claimant.archived)
      ) {
        throw platformClaimConflict(platform, platformUserId, claim.claimant);
      }
    };
    // Several people can have a "gmail" address, so that waits until nobody in use was found.
    if (!sharedGmailId(rest)) refuseHeldAccount();
  } else {
    // No account was named, so an unusable picture address is skipped, not refused.
    rest.avatarUrl = usableAvatarUrl(rest.avatarUrl) ?? undefined;
  }
  const hasEvidence = Boolean(snowballEvidence);
  const skippedAvatar = describeSkippedAvatar(sentInput.avatarUrl, rest.avatarUrl, { hasEvidence });

  // Auto-deduplication check: enrich existing contact if found
  // The same-name-at-the-same-company lookup runs at most once: reuse reads it, and so does the
  // possible-duplicate list below.
  let sameNameAndCompany: ContactDTO[] | undefined;
  const getSameNameAndCompany = () => (sameNameAndCompany ??= listSameNameAndCompany(effectiveInput));
  const { contact: existing, isByEmail = false, emailAlreadyKnown, isHandleKnown, wasReused } = findMatchingExistingContact(effectiveInput, getSameNameAndCompany);
  // Two contacts can't have an account with one id, so whoever comes second has the address as the handle and a longer id.
  let sharedId = sharedGmailId(rest);
  if (sharedId && !existing) refuseHeldAccount();
  const accountOf = (contactId: string) => {
    const platformUserId = sharedId ? sharedAccountId(sharedId, contactId) : rest.platformUserId ?? rest.platformHandle;
    return { platformUserId, platformHandle: rest.platformHandle };
  };
  if (existing) {
    // Without a name that says who it is, the contact would fit the next person with this address too. An account
    // says who the contact is, not what the user calls it, so then a short name stays unless the call also names an address
    // of the contact at which nobody else has that name: the two couldn't be told apart then.
    const matcher = createCardMatcher();
    const emails = [rest.email, ...(rest.channels ?? []).map(({ channelType, value }) => (channelType === "email" ? value : ""))].filter((one): one is string => !!one);
    const there = isByEmail ? [] : contactsWithChannel("email", emails, true);
    const isThere = there.some(({ id }) => id === existing.id);
    // The next call finds whoever has the address as a "gmail" account, too, and it can write the address in small letters.
    const addresses = new Set(emails.flatMap((email) => [email.trim(), email.trim().toLowerCase()]));
    const others = isThere ? [...there, ...[...addresses].flatMap((address) => holdersOfSharedId(address))] : [];
    const isNameTaken = others.some((one) => one.id !== existing.id && !isContactArchived(one) && matcher.hasNameOf(rest, one));
    const completes = isByEmail || (isThere && !isNameTaken);
    takeNameOf(existing, rest, matcher.otherNames, { source: "agent:create_contact", completes });
    let identityResult: ReturnType<typeof upsertContactIdentityWithEvidence> | undefined;
    // An account with an ID of its own has the address as its handle: the call didn't name that ID, so the account stays as it is.
    // Only an address is looked up among those handles. Any other handle gets an account, or the next call wouldn't find it.
    const isOnlyHandle = !!sharedId && isGmailAddress(sharedId) && accountWithHandle(existing, sharedId) !== undefined;
    if (rest.platform && (rest.platformUserId || rest.platformHandle) && !isOnlyHandle) {
      identityResult = upsertContactIdentityWithEvidence({
        contactId: existing.id,
        platform: rest.platform,
        ...accountOf(existing.id),
        platformUrl: rest.platformUrl,
        avatarUrl: rest.avatarUrl,
        workflowRunId: resolvedIds.workflowRunId ?? undefined,
        templateId: resolvedIds.templateId ?? undefined,
        provenance: rest.provenance,
        allowUnusualHandle: rest.allowUnusualHandle,
      }, snowballEvidence);
    }

    if (identityResult?.identityEvidenceReplay) {
      const replayed = shownContact(existing);
      return {
        id: replayed.id,
        name: replayed.name,
        email: replayed.email,
        company: replayed.company,
        currentEmployment: replayed.currentEmployment,
        enrichmentScore: replayed.enrichmentScore,
        isExisting: true,
        identityEvidenceReplay: true,
        ...skippedAvatar?.fields,
        message:
          `Contact "${replayed.name}" already accepted this LinkedIn identity evidence.` +
          (skippedAvatar?.message ?? ""),
        ...serializeContactBirthFields(replayed),
      };
    }

    // A verified Gravatar ranks below a supplied URL. Only an upload or linked
    // avatar takes priority here; fillContactProfileMetadata preserves a usable fallback.
    const higherPriorityAvatar = rest.avatarUrl && existing.resolvedAvatarUrl
      ? existing.identities.find((identity) => shownAvatarUrl(identity.avatarUrl))?.avatarUrl ??
        loadContactAvatarUploadAssetId(existing.id)
      : null;
    const existingMetadata = parseContactMetadata(existing.metadata, true);
    if (existingMetadata) {
      // An account keeps the four text fields itself (below); a second copy would come back when
      // the account's value is cleared.
      const hasAccount = existing.identities.length > 0 || identityResult !== undefined;
      const metadata = fillContactProfileMetadata(
        existingMetadata,
        hasAccount ? { avatarUrl: rest.avatarUrl } : rest,
        { ...existing.profile, avatarUrl: higherPriorityAvatar },
      );
      if (metadata !== undefined) updateContact(existing.id, { metadata }, "agent:create_contact");
    }

    const enrichData: Record<string, unknown> = {};
    if (rest.company && !existing.company) enrichData.company = rest.company;
    if (rest.title && !existing.title && isTitleForJobAt(existing.company, rest.company)) enrichData.title = rest.title;
    if (rest.headline && !existing.headline) enrichData.headline = rest.headline;
    if (rest.bio && !existing.bio) enrichData.bio = rest.bio;
    if (rest.location && !existing.location) enrichData.location = rest.location;
    if (rest.website && !existing.website) enrichData.website = rest.website;
    if (rest.notes) enrichData.notes = rest.notes;
    const enriched = Object.keys(enrichData).length > 0
      ? enrichContactSync(existing.id, enrichData, undefined, { showPrivate: false })
      : undefined;
    const rejectedCompany = enriched?.fields?.find(({ field }) => field === "company")?.rejectedCompany;

    if (existing.identities && existing.identities.length > 0 && (rest.headline || rest.bio || rest.location || rest.website || rest.avatarUrl)) {
      const primaryIdent = existing.identities.find((i) => i.isPrimary) ?? existing.identities[0];
      if (primaryIdent) {
        const patch: Record<string, unknown> = {};
        if (rest.headline && !existing.headline && !primaryIdent.headline) patch.headline = rest.headline;
        if (rest.bio && !existing.bio && !primaryIdent.bio) patch.bio = rest.bio;
        if (rest.location && !existing.location && !primaryIdent.location) patch.location = rest.location;
        if (rest.website && !existing.website && !primaryIdent.websiteUrl) patch.websiteUrl = rest.website;
        if (rest.avatarUrl && !existing.avatarUrl && !primaryIdent.avatarUrl?.trim()) patch.avatarUrl = rest.avatarUrl;
        if (Object.keys(patch).length > 0) {
          updateIdentity(primaryIdent.id, patch);
        }
      }
    }

    recalcEnrichment(existing.id);
    const updated = shownContact(existing);

    return {
      id: updated.id,
      name: updated.name,
      email: updated.email,
      company: updated.company,
      currentEmployment: updated.currentEmployment,
      enrichmentScore: updated.enrichmentScore,
      isExisting: true,
      ...(snowballEvidence ? { identityEvidenceReplay: false } : {}),
      ...(identityResult && rest.provenance
        ? { identityProvenanceWrite: identityResult.provenanceWrite }
        : {}),
      ...skippedAvatar?.fields,
      ...(rejectedCompany ? { rejectedCompany } : {}),
      message:
        `Contact "${updated.name}" already exists (${updated.id}); enriched existing record.` +
        (rejectedCompany ? ` ${describeRejection(rejectedCompany)}` : "") +
        (skippedAvatar?.message ?? ""),
      ...serializeContactBirthFields(updated),
    };
  }

  const notSaved: string[] = [];
  // A "gmail" handle that somebody else has becomes the account, so that the same call finds this contact again.
  const isHeldHandle = (one: string | undefined) => {
    const claim = one && !isGmailAddress(one) ? resolvePlatformClaim("gmail", one) : undefined;
    return !!claim?.claimed && claim.claimant.kind === "contact" && !checkIdentityValue("gmail", "platformHandle", one!, { allowUnusualHandle: true });
  };
  const isAccountNamed = !!rest.platform && !!(rest.platformUserId || rest.platformHandle);
  const handleInChannel = wasReused && !isAccountNamed ? rest.channels?.map(sharedGmailIn).find(isHeldHandle) : undefined;
  if (handleInChannel) {
    Object.assign(rest, { platform: "gmail", platformHandle: handleInChannel, platformUrl: undefined, allowUnusualHandle: true });
    rest.channels = rest.channels?.filter((channel) => sharedGmailIn(channel) !== handleInChannel);
    sharedId = handleInChannel;
  }
  rest.channels = rest.channels?.map((channel) => {
    const address = sharedGmailIn(channel);
    return address && isGmailAddress(address) ? { ...channel, channelType: "email", value: address } : channel;
  });
  if (wasReused) {
    rest.channels = storable(rest.channels, (channel) => validateChannelSync("", [channel]), notSaved);
    rest.employments = storable(rest.employments, (employment) => validateEmploymentSync("", [employment]), notSaved);
  }

  // Nothing chose an existing contact. Same-name contacts are reported, never merged into (#622).
  const possibleDuplicates = possibleDuplicatesFor(rest.name, getSameNameAndCompany(), [{ orgName: rest.company }, ...(rest.employments ?? [])]);

  const payload: Parameters<typeof createContact>[0] = {
    name: rest.name,
    metadata: fillContactProfileMetadata({}, rest),
    firstName: rest.firstName,
    lastName: rest.lastName,
    funnelStage: rest.funnelStage ?? "prospect",
    relationshipGoal: rest.relationshipGoal,
    relationshipGoalStatus: rest.relationshipGoalStatus,
    headline: rest.headline,
    bio: rest.bio,
    location: rest.location,
    website: rest.website,
    avatarUrl: rest.avatarUrl,
  };

  if (rest.email !== undefined) payload.email = rest.email || null;
  if (rest.phone !== undefined) payload.phone = rest.phone ?? null;
  if (rest.channels !== undefined) payload.channels = rest.channels;

  if (rest.employments !== undefined) {
    payload.employments = rest.employments;
  } else {
    if (rest.company !== undefined) payload.company = rest.company ?? null;
    if (rest.title !== undefined) payload.title = rest.title ?? null;
  }

  const contact = createContact(payload, {
    tag: "agent:create_contact",
    workflowRunId: resolvedIds.workflowRunId,
    templateId: resolvedIds.templateId,
  });

  let createdIdentity: ReturnType<typeof upsertContactIdentityWithEvidence> | undefined;
  if (rest.platform && (rest.platformUserId || rest.platformHandle)) {
    createdIdentity = upsertContactIdentityWithEvidence({
      contactId: contact.id,
      platform: rest.platform,
      ...accountOf(contact.id),
      platformUrl: rest.platformUrl,
      avatarUrl: rest.avatarUrl,
      workflowRunId: resolvedIds.workflowRunId ?? undefined,
      templateId: resolvedIds.templateId ?? undefined,
      provenance: rest.provenance,
      allowUnusualHandle: rest.allowUnusualHandle,
    }, snowballEvidence);
  }

  if (rest.notes) {
    enrichContactSync(contact.id, { metadata: { notes: rest.notes } });
  }

  recalcEnrichment(contact.id);
  const result = shownContact(contact);
  const skippedForNew = describeSkippedAvatar(sentInput.avatarUrl, rest.avatarUrl, {
    hasEvidence,
    isNameShared: possibleDuplicates.length > 0,
  });

  return {
    id: result.id,
    name: result.name,
    email: result.email,
    company: result.company,
    currentEmployment: result.currentEmployment,
    enrichmentScore: result.enrichmentScore,
    relationshipGoal: result.relationshipGoal,
    relationshipGoalStatus: result.relationshipGoalStatus,
    isExisting: false,
    ...(snowballEvidence ? { identityEvidenceReplay: false } : {}),
    ...(createdIdentity && rest.provenance
      ? { identityProvenanceWrite: createdIdentity.provenanceWrite }
      : {}),
    ...(possibleDuplicates.length > 0 ? { possibleDuplicates } : {}),
    ...(emailAlreadyKnown ? { emailAlreadyKnown } : {}),
    ...skippedForNew?.fields,
    message:
      `Contact "${result.name}" created successfully.` +
      (possibleDuplicates.length > 0 ? possibleDuplicateMessage(possibleDuplicates) : "") +
      (emailAlreadyKnown ? emailAlreadyKnownMessage(emailAlreadyKnown, isHandleKnown) : "") +
      (sharedId && createdIdentity && createdIdentity.platformUserId !== sharedId
        ? ` Its "gmail" account is stored with the ID ${createdIdentity.platformUserId}, because another contact has the ID ${sharedId}.`
        : "") +
      (notSaved.length > 0 ? ` Left out, because it can't be stored: ${notSaved.join("; ")}.` : "") +
      (skippedForNew?.message ?? ""),
    ...serializeContactBirthFields(result),
  };
}

export async function handleUpdateContact(input: z.infer<typeof updateContactSchema>) {
  const { contactId, runId, includeLocalOnly, ...fields } = input;
  const existing = getContactById(contactId);
  if (!existing) {
    return { error: `Contact not found: ${contactId}` };
  }

  // Whoever isn't shown the private rows can't have left them out of a list on purpose.
  const updates: Record<string, unknown> = { keepPrivateRows: !includeLocalOnly };
  const warnings: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (key === "is_self") {
      updates.isSelf = value;
      continue;
    }
    if (key === "tags" && Array.isArray(value)) {
      // Stored as a JSON string array, the same shape the string form has always carried.
      updates.tags = JSON.stringify([...new Set(value as string[])]);
      continue;
    }
    if (key === "tags" && typeof value === "string") {
      const { tags, warning } = readTagsString(value);
      updates.tags = JSON.stringify(tags);
      if (warning) warnings.push(warning);
      continue;
    }
    updates[key] = value;
  }

  for (const { entry, kept } of includeLocalOnly ? [] : findKeptJobValues(contactId, fields.employments ?? [])) {
    if (kept.length === 0) continue;
    warnings.push(
      `employments[${entry}] is a private job. The list left as it was: ${kept.join(", ")}. includeLocalOnly: true lets a call replace its values.`,
    );
  }

  const writesGoal = fields.relationshipGoal !== undefined || fields.relationshipGoalStatus !== undefined;
  const result = withGoalWriteRun(writesGoal ? runId : undefined, () =>
    updateContactWithProfile(contactId, updates, "agent:update_contact"),
  );
  if (!result) {
    return { error: `Failed to update contact: ${contactId}` };
  }
  const rejected = result.notStored.filter((left) => left.reason === "rejected_company");
  const notStored = result.notStored.filter(({ field, reason }) => field !== "employments" && reason !== "rejected_company");
  const updated = includeLocalOnly ? result.contact : shownContact(result.contact);
  if (notStored.length > 0) {
    // The same words enrich_contact uses.
    warnings.push(
      `${notStored.map(({ field }) => field).join(", ")} not stored: contact has no platform identity; add one with upsert_contact_identity`,
    );
  }
  // Those without the id of a job, whose job stays as it is.
  const rejectedEntries = rejected.flatMap((left) =>
    left.field === "employments" ? left.entries.filter((entry) => !fields.employments?.[entry].id) : []);
  for (const left of rejected) {
    const names = left.field === "employments" ? left.entries.map((entry) => `employments[${entry}]`) : [left.field];
    const companies = [...new Map(left.companies.map((company) => [company.orgId, company])).values()];
    warnings.push(left.field === "title"
      ? "title not stored: the company sent with it wasn't stored"
      : `${names.join(", ")} not stored: ${companies.map(describeRejection).join(" ")}`);
  }
  for (const left of result.notStored) {
    if (left.field !== "employments" || left.reason === "rejected_company") continue;
    const nothingLeft = left.entries.length + rejectedEntries.length === fields.employments?.length;
    warnings.push(
      `${left.entries.map((entry) => `employments[${entry}]`).join(", ")} not stored: an entry needs the id of one of this contact's jobs (of a private one only with includeLocalOnly: true), or orgId or orgName. ${nothingLeft ? "No job was deleted" : `The list replaces the contact's jobs: ${includeLocalOnly ? "a job" : "a shared job"} that it doesn't name is deleted`}.`,
    );
  }

  return {
    id: updated.id,
    name: updated.name,
    email: updated.email,
    company: updated.company,
    title: updated.title,
    currentEmployment: updated.currentEmployment,
    funnelStage: updated.funnelStage,
    relationshipGoal: updated.relationshipGoal,
    relationshipGoalStatus: updated.relationshipGoalStatus,
    enrichmentScore: updated.enrichmentScore,
    message: `Contact "${updated.name}" updated successfully.`,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export async function handleEnrichContact(input: z.infer<typeof enrichContactSchema>) {
  return enrichContactCall(input);
}

function resolveSnowballEvidenceReplayIdentity(
  evidence: ClaimedSnowballLinkedInEvidence,
  input: z.infer<typeof upsertContactIdentitySchema>,
): ContactIdentity | null {
  const binding = getSnowballLinkedInEvidenceBinding(evidence);
  if (!binding) return null;

  const identity = getIdentityById(binding.identityId);
  const suppliedPlatformUserId = input.platformUserId?.trim().replace(/^@/, "");
  const suppliedPlatformHandle = input.platformHandle?.trim().replace(/^@/, "");
  const bindingMatches = binding.contactId === input.contactId &&
    identity?.contactId === input.contactId &&
    identity.platform === "linkedin" &&
    identity.platformUserId.toLocaleLowerCase("en-US") ===
      evidence.platformUserId.toLocaleLowerCase("en-US") &&
    (identity.platformHandle ?? identity.platformUserId).toLocaleLowerCase("en-US") ===
      evidence.platformHandle.toLocaleLowerCase("en-US") &&
    identity.platformUrl === evidence.platformUrl &&
    (!input.id || input.id === identity.id) &&
    (!input.platform || input.platform === "linkedin") &&
    (!suppliedPlatformUserId || suppliedPlatformUserId.toLocaleLowerCase("en-US") ===
      evidence.platformUserId.toLocaleLowerCase("en-US")) &&
    (!suppliedPlatformHandle || suppliedPlatformHandle.toLocaleLowerCase("en-US") ===
      evidence.platformHandle.toLocaleLowerCase("en-US")) &&
    (!input.platformUrl || input.platformUrl.trim() === evidence.platformUrl);

  if (!bindingMatches || !identity) {
    throw new SnowballIdentityEvidenceError(
      "evidence_replayed",
      "LinkedIn identity evidence is already bound to a different or changed identity.",
      {
        evidenceId: evidence.id,
        contactId: binding.contactId,
        identityId: binding.identityId,
      },
    );
  }
  return identity;
}

const AVATAR_LIKE_URL = /pbs\.twimg\.com|media\.licdn\.com|avatars\.githubusercontent\.com|\.(png|jpe?g|webp|gif)(\?.*)?$/i;

/**
 * Reject account values that fail the per-platform checks in identity-handle-validation.ts
 * (#569). Only values the write introduces are checked: a value equal to the one already stored
 * on `inPlace`, the identity being updated, passes, so an identity stored before the checks
 * existed can still be updated in place (and removed with remove_contact_identity).
 */
function assertIdentityValuesAllowed(args: {
  platform: string;
  platformUserId?: string;
  platformHandle?: string | null;
  platformUrl?: string | null;
  inPlace?: ContactIdentity;
  allowUnusualHandle?: boolean;
}) {
  const inPlace = args.inPlace?.platform === args.platform ? args.inPlace : undefined;
  const checks: Array<[IdentityValueField, string | null | undefined, string | null | undefined]> = [
    ["platformUserId", args.platformUserId, inPlace?.platformUserId],
    ["platformHandle", args.platformHandle, inPlace?.platformHandle],
    ["platformUrl", args.platformUrl, inPlace?.platformUrl],
  ];
  for (const [field, value, stored] of checks) {
    if (!value?.trim()) continue;
    if (field === "platformUrl" && AVATAR_LIKE_URL.test(value)) continue;
    if (stored && normalizeIdentityValueForCheck(stored) === normalizeIdentityValueForCheck(value)) continue;
    const violation = checkIdentityValue(args.platform, field, value, {
      allowUnusualHandle: args.allowUnusualHandle,
    });
    if (violation) {
      throw new AgentToolError("VALIDATION_ERROR", violation.message, {
        field: violation.field,
        platform: violation.platform,
        value: violation.value,
        rule: violation.rule,
        heuristic: violation.heuristic,
      });
    }
  }
}

function upsertContactIdentityWithEvidence(
  input: z.infer<typeof upsertContactIdentitySchema>,
  preclaimedEvidence?: ClaimedSnowballLinkedInEvidence,
  isAutoAvatar = false,
) {
  assertProvenanceAllowed(input);
  const contact = getContactById(input.contactId);
  if (!contact) {
    throw new AgentToolError("NOT_FOUND", `Contact not found: ${input.contactId}`);
  }

  let existingIdentity: ContactIdentity | undefined;
  if (input.id) {
    existingIdentity = getIdentityById(input.id);
    if (!existingIdentity || existingIdentity.contactId !== input.contactId) {
      throw new AgentToolError("NOT_FOUND", `Identity not found for contact: ${input.id}`);
    }
  }

  const contextualRunId = input.workflowRunId ?? (
    isRunningNetworkSnowballRun(contact.createdWorkflowRunId)
      ? contact.createdWorkflowRunId ?? undefined
      : undefined
  );
  let resolvedIds: { workflowRunId: string | null; templateId: string | null };
  try {
    resolvedIds = validateWorkflowRunAndTemplateIds({
      workflowRunId: contextualRunId,
      templateId: input.templateId,
    });
  } catch (error) {
    throw new AgentToolError(
      "VALIDATION_ERROR",
      error instanceof Error ? error.message : "Invalid workflow context",
    );
  }

  const requestedPlatform = input.platform
    ? assertPlatform(input.platform)
    : existingIdentity?.platform;
  let snowballEvidence = preclaimedEvidence;
  if (!snowballEvidence) {
    if (input.identityEvidenceToken) {
      try {
        snowballEvidence = claimSnowballLinkedInEvidence({
          identityEvidenceToken: input.identityEvidenceToken,
          candidateName: contact.name,
          candidateCompany: input.candidateCompany ?? contact.company ?? contact.currentEmployment?.orgName,
          candidateTitle: input.candidateTitle ?? contact.title ?? contact.currentEmployment?.title,
          boundReplayCandidateContext: {
            candidateCompany: input.candidateCompany,
            candidateTitle: input.candidateTitle,
          },
          workflowRunId: resolvedIds.workflowRunId,
          templateId: resolvedIds.templateId,
        });
      } catch (error) {
        throw snowballEvidenceToolError(error);
      }
    } else if (
      requestedPlatform === "linkedin" &&
      (
        isRunningNetworkSnowballRun(resolvedIds.workflowRunId) ||
        (!resolvedIds.workflowRunId && hasRunningNetworkSnowballRun())
      )
    ) {
      throw snowballEvidenceRequiredError();
    }
  }

  if (snowballEvidence) {
    const replayIdentity = resolveSnowballEvidenceReplayIdentity(snowballEvidence, input);
    if (isAutoAvatar) excludeSnowballViewerPhoto(input.contactId, snowballEvidence.sessionViewerAvatarUrl);
    if (replayIdentity) {
      const replayProvenance = applyIdentityProvenance(replayIdentity, input.provenance);
      return {
        ...serializeContactIdentity(replayProvenance.identity),
        contactId: input.contactId,
        promotedCandidateIds: [],
        identityEvidenceReplay: true,
        provenanceWrite: replayProvenance.outcome,
        message: "Contact identity evidence was already accepted.",
      };
    }
    const canonicalClaim = resolvePlatformClaim("linkedin", snowballEvidence.platformUserId);
    const alreadyOwnedByTarget = canonicalClaim.claimed &&
      canonicalClaim.claimant.kind === "contact" &&
      canonicalClaim.claimant.contactId === input.contactId;
    if (!alreadyOwnedByTarget) {
      assertSnowballLinkedInEvidenceMatchesCandidate(
        snowballEvidence,
        {
          candidateName: contact.name,
          candidateCompany: contact.company ?? contact.currentEmployment?.orgName,
          candidateTitle: contact.title ?? contact.currentEmployment?.title,
        },
        { allowMissingCorroboratedFields: true },
      );
    }
  }

  const identityPlatform = snowballEvidence ? "linkedin" : requestedPlatform;
  const identityHandle = snowballEvidence
    ? snowballEvidence.platformHandle
    : input.platformHandle ?? existingIdentity?.platformHandle;
  const sharedId = input.platformUserId ? sharedGmailId({ ...input, platform: identityPlatform }) : undefined;
  // The address alone can also name the contact's account that has an ID of its own, with the address as its handle. That one isn't
  // added again, and only gets what it doesn't have: the call didn't name its ID.
  const isOnlyAddress = !!sharedId && !input.id && isGmailAddress(sharedId) && ["", sharedId].includes(bareAccount(input.platformHandle));
  const idByHandle = isOnlyAddress ? accountWithHandle(contact, sharedId) : undefined;
  const suppliedPlatformUserId = snowballEvidence
    ? snowballEvidence.platformUserId
    : sharedId
      ? idByHandle ?? sharedAccountId(sharedId, input.contactId)
      : input.platformUserId;

  let avatarUrl: string | undefined;
  try {
    avatarUrl = validateIdentityAvatarUrl(input.avatarUrl);
    if (snowballEvidence) {
      assertSnowballAvatarMatchesEvidence(snowballEvidence, avatarUrl);
      avatarUrl = resolveSnowballLinkedInAvatarUrl(snowballEvidence, avatarUrl);
    }
  } catch (error) {
    throw new AgentToolError(
      "VALIDATION_ERROR",
      error instanceof Error ? error.message : "Invalid avatarUrl",
    );
  }

  let platformUrl = snowballEvidence?.platformUrl ?? (input.platformUrl?.trim() || undefined);
  if (platformUrl && /pbs\.twimg\.com|media\.licdn\.com|avatars\.githubusercontent\.com|\.(png|jpe?g|webp|gif)(\?.*)?$/i.test(platformUrl)) {
    if (!avatarUrl) {
      avatarUrl = usableAvatarUrl(platformUrl) ?? undefined;
    }
    platformUrl = undefined;
  }
  // The identity this write updates in place, if any: the addressed one, or this contact's
  // own claim on the same account.
  let inPlace = existingIdentity;
  // The address itself, when the account gets the contact's id behind it.
  const ending = `#${input.contactId}`;
  const plainId = identityPlatform === "gmail" && suppliedPlatformUserId?.endsWith(ending) ? suppliedPlatformUserId.slice(0, -ending.length) : undefined;
  if (!snowballEvidence && identityPlatform) {
    if (!inPlace && suppliedPlatformUserId) {
      const claim = resolvePlatformClaim(identityPlatform, suppliedPlatformUserId);
      if (claim.claimed && claim.claimant.kind === "contact" && claim.claimant.contactId === input.contactId) {
        inPlace = getIdentityById(claim.claimant.identityId);
      }
    }
    assertIdentityValuesAllowed({
      platform: identityPlatform,
      platformUserId: inPlace ? suppliedPlatformUserId : plainId ?? suppliedPlatformUserId,
      platformHandle: input.platformHandle,
      platformUrl,
      inPlace,
      allowUnusualHandle: input.allowUnusualHandle,
    });
  }
  // An address that is stored stays, unless the call sends one or makes this another account by its platform or handle.
  const keepsStoredUrl = !!inPlace?.platformUrl && !isAnotherAccount(inPlace, {
    platform: identityPlatform ?? inPlace.platform,
    platformUserId: inPlace.platformUserId,
    platformHandle: identityHandle ?? null,
  });
  if (!platformUrl && !keepsStoredUrl && identityPlatform && identityHandle) {
    const canonicalUrl = identityProfileHref({
      platform: identityPlatform,
      platformHandle: identityHandle,
    });
    if (canonicalUrl?.startsWith("http")) platformUrl = canonicalUrl;
  }
  for (const [field, value] of [
    ["platformUrl", platformUrl],
    ["websiteUrl", input.websiteUrl?.trim() || undefined],
  ] as const) {
    if (value && isBlockedResearchUrl(value)) {
      throw new AgentToolError(
        "VALIDATION_ERROR",
        `${field} is a login/auth-wall URL, not a profile page`,
        { field, url: value },
      );
    }
  }

  const sentFields = {
    platformHandle: snowballEvidence?.platformHandle ?? (input.platformHandle?.trim() || inPlace?.platformHandle ? input.platformHandle : plainId ?? input.platformHandle),
    platformUrl,
    platformData: snowballEvidence
      ? JSON.stringify(snowballEvidencePlatformData(snowballEvidence, input.platformData))
      : input.platformData
        ? JSON.stringify(input.platformData)
        : undefined,
    displayName: snowballEvidence?.displayName ?? input.displayName,
    headline: snowballEvidence?.headline ?? input.headline,
    bio: input.bio,
    avatarUrl,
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
  };
  const sharedFields = inPlace && idByHandle !== undefined ? onlyGaps(inPlace, sentFields) : sentFields;

  // What the attestation read on the LinkedIn page is the platform's; the rest the agent decided.
  const fromPlatform: ProfileValueColumn[] = snowballEvidence
    ? [...(snowballEvidence.headline ? ["headline" as const] : []), "avatarUrl"]
    : [];

  let identity: ContactIdentity | undefined;
  if (input.id) {
    const existing = existingIdentity!;
    const platform = identityPlatform!;
    const platformUserId = suppliedPlatformUserId ?? existing.platformUserId;
    const claim = resolvePlatformClaim(platform, platformUserId);
    if (
      claim.claimed &&
      (claim.claimant.kind === "org" || claim.claimant.identityId !== existing.id)
    ) {
      throw platformClaimConflict(platform, platformUserId, claim.claimant);
    }
    identity = updateIdentity(input.id, {
      ...sharedFields,
      ...(input.platform || snowballEvidence ? { platform } : {}),
      ...(suppliedPlatformUserId ? { platformUserId } : {}),
    }, fromPlatform);
  } else {
    const platform = assertPlatform(identityPlatform!);
    const platformUserId = suppliedPlatformUserId!;
    // Same canonical resolution the read tool uses, so a caller that checked first
    // cannot get a different answer than the guard that rejects it here, except for a "gmail"
    // address, which several contacts can have.
    const claim = resolvePlatformClaim(platform, platformUserId);
    const claimant = claim.claimed ? claim.claimant : undefined;
    if (claimant?.kind === "org") {
      throw platformClaimConflict(platform, platformUserId, claimant);
    }
    if (claimant) {
      if (claimant.contactId !== input.contactId) {
        throw platformClaimConflict(platform, platformUserId, claimant);
      }
      identity = updateIdentity(claimant.identityId, {
        ...sharedFields,
        platform,
        platformUserId,
      }, fromPlatform);
    } else {
      identity = createIdentity({
        contactId: input.contactId,
        platform,
        platformUserId,
        ...sharedFields,
      }, fromPlatform);
    }
  }

  if (!identity) {
    throw new AgentToolError(
      "EXECUTION_ERROR",
      `Failed to upsert identity for contact: ${input.contactId}`,
    );
  }

  const provenanceWrite = applyIdentityProvenance(identity, input.provenance);
  identity = provenanceWrite.identity;

  let promotedCandidateIds: string[] = [];
  if (snowballEvidence) {
    try {
      promotedCandidateIds = db.transaction(() => {
        bindSnowballLinkedInEvidence(snowballEvidence, input.contactId, identity.id);
        return markMatchingSnowballCandidatesPromoted({
          profileUrl: snowballEvidence.proposedProfileUrl ?? snowballEvidence.platformUrl,
          candidateName: snowballEvidence.candidateName,
          candidateCompany: snowballEvidence.candidateCompany,
          candidateTitle: snowballEvidence.candidateTitle,
          contactId: input.contactId,
          identityId: identity.id,
          orgId: getContactById(input.contactId)?.currentEmployment?.orgId,
        });
      });
    } catch (error) {
      throw snowballEvidenceToolError(error);
    }
  }

  recalcEnrichment(input.contactId);

  return {
    ...serializeContactIdentity(identity),
    contactId: input.contactId,
    promotedCandidateIds,
    identityEvidenceReplay: false,
    provenanceWrite: provenanceWrite.outcome,
    message: provenanceWrite.outcome === "kept_existing"
      ? `Contact identity upserted; kept the stored ${identity.provenanceKind} provenance over the weaker ${input.provenance?.kind}.`
      : "Contact identity upserted.",
  };
}

/** Apply the #571 downgrade rule and persist provenance on an identity row. */
function applyIdentityProvenance(
  identity: ContactIdentity,
  provenance: z.infer<typeof upsertContactIdentitySchema>["provenance"],
): { identity: ContactIdentity; outcome: IdentityProvenanceWriteOutcome } {
  const decision = resolveIdentityProvenanceWrite(identity, provenance);
  if (!decision.columns) return { identity, outcome: decision.outcome };
  db.update(contactIdentities)
    .set({ ...decision.columns, updatedAt: Math.floor(Date.now() / 1000) })
    .where(eq(contactIdentities.id, identity.id))
    .run();
  return { identity: getIdentityById(identity.id) ?? identity, outcome: decision.outcome };
}

export async function handleUpsertContactIdentity(
  input: z.infer<typeof upsertContactIdentitySchema>,
  context?: AgentToolContext,
) {
  try {
    if (input.avatarUrl !== AUTO_AVATAR) {
      return db.transaction(() => upsertContactIdentityWithEvidence(input));
    }
    const result = db.transaction(() =>
      upsertContactIdentityWithEvidence({ ...input, avatarUrl: undefined }, undefined, true));
    return { ...result, avatarOutcome: queueContactAvatar(input.contactId, context?.afterResponse) };
  } catch (error) {
    if (error instanceof SnowballIdentityEvidenceError) {
      throw snowballEvidenceToolError(error);
    }
    throw error;
  }
}

export async function handleRemoveContactIdentity(
  input: z.infer<typeof removeContactIdentitySchema>,
) {
  const contact = getContactById(input.contactId);
  if (!contact) {
    throw new AgentToolError("NOT_FOUND", `Contact not found: ${input.contactId}`);
  }
  if (contact.isSelf) {
    throw new AgentToolError(
      "VALIDATION_ERROR",
      `Contact ${input.contactId} is the self contact. Its identities are the workspace owner's own accounts, which sync and publishing rely on, so agents can't remove them; use the Signals UI.`,
      { contactId: input.contactId },
    );
  }
  const result = removeIdentityForContact(input.contactId, input.identityId);
  if (!result) {
    throw new AgentToolError(
      "NOT_FOUND",
      `Identity not found for contact ${input.contactId}: ${input.identityId}`,
    );
  }
  recalcEnrichment(input.contactId);
  const { removed, promoted, remainingPrimary } = result;
  return {
    contactId: input.contactId,
    removed: serializeContactIdentity(removed),
    releasedClaim: { platform: removed.platform, platformUserId: removed.platformUserId },
    promotedIdentityId: promoted?.id ?? null,
    message:
      `Removed ${removed.platform} identity ${removed.platformUserId}; the account is free to claim.` +
      (promoted ? ` ${promoted.platform}/${promoted.platformUserId} is now primary.` : "") +
      (remainingPrimary
        ? ` ${remainingPrimary.platform}/${remainingPrimary.platformUserId} is still primary, so nothing was promoted.`
        : ""),
  };
}

export async function handleArchiveContact(input: z.infer<typeof archiveContactSchema>) {
  return archiveContactTool(input.contactId, input.reason);
}

export async function handleMergeOrgs(input: z.infer<typeof mergeOrgsSchema>) {
  const { primaryOrgId, secondaryOrgIds, includeLocalOnly, ...options } = input;
  try {
    const result = mergeOrgs({ primaryOrgId, secondaryOrgIds, options: { ...options, sharedOnly: !includeLocalOnly } });
    const hidden = includeLocalOnly
      ? new Set<string>()
      : listPrivateIds("org", [result.primaryOrgId, ...result.merged.map((org) => org.orgId)]);
    if (hidden.size === 0) return result;
    return {
      primaryOrgId: result.primaryOrgId,
      merged: result.merged.map(({ orgId, status }) => ({
        orgId,
        status,
        ...(hidden.has(orgId) ? { scope: "local_only" as const } : {}),
      })),
      dryRun: result.dryRun,
      redacted: true as const,
      message: "A private company is among these, so names, domains, reasons and counts are left out. includeLocalOnly: true returns them.",
    };
  } catch (error) {
    if (error instanceof MergeOrgsError) {
      throw new AgentToolError(
        error.code === "NOT_FOUND" ? "NOT_FOUND" : "VALIDATION_ERROR",
        error.message,
      );
    }
    throw error;
  }
}

export async function handleFindDuplicateOrgs(
  input: z.infer<typeof findDuplicateOrgsSchema>,
) {
  const { includeLocalOnly, ...options } = input;
  const candidates = findDuplicateOrgs({ ...options, sharedOnly: !includeLocalOnly });
  return {
    candidates: candidates.map((candidate) => ({
      primaryOrgId: candidate.primaryOrgId,
      secondaryOrgIds: candidate.secondaryOrgIds,
      tier: candidate.tier,
      confidence: candidate.confidence,
      reason: candidate.reason,
      orgs: candidate.members.map((member) => ({
        id: member.orgId,
        name: member.name,
        domain: member.domain,
        // The reviewer needs this to judge the suggested survivor: merging into the record with
        // fewer people means moving more employment edges.
        contactCount: member.contactCount,
        createdAt: member.createdAt,
      })),
    })),
    total: candidates.length,
  };
}

export async function handleFindDuplicateContacts(
  input: z.infer<typeof findDuplicateContactsSchema>,
  context?: AgentToolContext,
) {
  const { includeLocalOnly, ...options } = input;
  const { candidates, searched, found, leftOut } = await searchDuplicates(
    { ...options, sharedOnly: !includeLocalOnly },
    context?.signal,
  );
  const memberIds = candidates.flatMap(({ members }) => members.map((member) => member.contactId));
  const scores = includeLocalOnly ? undefined : readSharedScores(memberIds);
  return {
    candidates: candidates.map((candidate) => ({
      primaryContactId: candidate.primaryContactId,
      secondaryContactIds: candidate.secondaryContactIds,
      tier: candidate.tier,
      confidence: candidate.confidence,
      reason: candidate.reason,
      contacts: candidate.members.map((member) => ({
        id: member.contactId,
        name: member.name,
        enrichmentScore: scores?.get(member.contactId) ?? member.enrichmentScore,
        identityCount: member.identityCount,
        // Surfaced so an agent overriding the suggested primary can see which
        // member is the workspace owner — merge_contacts refuses to archive it.
        isSelf: member.isSelf,
      })),
    })),
    total: candidates.length,
    contactsCompared: searched,
    groupsFound: found,
    addressesLeftOut: leftOut.addresses,
    contactsWithLeftOutAddress: leftOut.contacts,
  };
}

export async function handleMergeContacts(input: z.infer<typeof mergeContactsSchema>) {
  const { includeLocalOnly, options, ...contacts } = input;
  try {
    const result = mergeContacts({ ...contacts, options: { ...options, sharedOnly: !includeLocalOnly } });
    return includeLocalOnly ? result : withSharedScore(result);
  } catch (error) {
    if (error instanceof MergeContactsError) {
      // invoke() turns a thrown Error into a 4xx/5xx envelope; keep the code
      // visible so the CLI can tell "bad id" from "server broke".
      throw new Error(`${error.code}: ${error.message}`);
    }
    throw error;
  }
}

export async function handleQueryAnalytics(_input: z.infer<typeof queryAnalyticsSchema>) {
  const metrics = getDashboardMetrics({ sharedOnly: true });
  return {
    totalContacts: metrics.totalContacts,
    activeWorkflows: metrics.activeWorkflows,
    pendingTasks: metrics.pendingTasks,
    contentItems: metrics.contentItems,
    goals: summarizeGoals(),
    recentContacts: metrics.recentContacts.map((c) => ({
      id: c.id,
      name: c.name,
      company: c.company,
      score: c.enrichmentScore,
    })),
  };
}

export async function handleQueryWorkflows(input: z.infer<typeof queryWorkflowsSchema>) {
  const result = listWorkflowRuns({
    id: input.runId,
    workflowType: input.workflowType as WorkflowType | undefined,
    status: input.status,
    page: input.page,
    pageSize: input.pageSize ?? DEFAULT_PAGE_SIZE,
  });

  return {
    total: result.total,
    runs: result.data.map((r) => ({
      id: r.id,
      type: r.workflowType,
      status: r.status,
      trigger: r.trigger,
      model: r.model,
      processedItems: r.processedItems,
      successItems: r.successItems,
      errorItems: r.errorItems,
      costUsd: r.costUsd,
      startedAt: r.startedAt,
      completedAt: r.completedAt,
    })),
  };
}

/**
 * The Contact Relationship Nurture workflow runs per contact through `dispatch_goal_tactic`, not
 * `start_workflow` (#593). Its system template and any copy of it (same nurture config) are retired
 * here: hidden from `list_workflow_templates`, and refused by id with a pointer, so an old caller
 * learns where it went instead of getting "unknown template".
 */
function isRetiredFromStartWorkflow(template: { name: string; isSystem: unknown; config: string | null }): boolean {
  return (
    (template.name === CONTACT_RELATIONSHIP_NURTURE_TEMPLATE_NAME && Boolean(template.isSystem))
    || isContactNurtureTemplateConfig(parseTemplateConfig(template.config))
  );
}

export async function handleListWorkflowTemplates(
  input: z.infer<typeof listWorkflowTemplatesSchema>
) {
  // Templates are few; read them all so the retired one doesn't leave a short page or a wrong total.
  const startable = listTemplates({
    status: input.status ?? "active",
    pageSize: 10_000,
  }).data.filter((template) => !isRetiredFromStartWorkflow(template));

  return {
    total: startable.length,
    templates: startable.slice(0, DEFAULT_PAGE_SIZE).map((t) => ({
      id: t.id,
      name: t.name,
      type: t.templateType,
      description: t.description,
    })),
  };
}

type RtxLaunchRefusal = Extract<Awaited<ReturnType<typeof runTemplateViaRtx>>, { success: false }>;
type PipelineRunRefusal = Extract<Awaited<ReturnType<typeof runPipelineTemplate>>, { success: false }>;

/**
 * The agent-tools error for a refused start. `message` and `details` carry what
 * `POST /api/workflows/templates/{id}/run` answers for the same refusal (`error`, `errorCode`,
 * `workflowRunId`, `details`, and its HTTP status as `httpStatus`); `code` is the closest
 * agent-tools code. `reason` says which runner refused: `rtx_launch_refused` (#611) or
 * `pipeline_run_refused` (#612). The route's owner-bound `eventReportCapability` stays out, as it
 * does on a successful start.
 */
function startWorkflowRefusal(
  refusal: RtxLaunchRefusal | PipelineRunRefusal,
  reason: "rtx_launch_refused" | "pipeline_run_refused" = "rtx_launch_refused",
): AgentToolError {
  const code: AgentToolErrorCode =
    refusal.errorCode === "approval_gate_locked" ? "APPROVAL_REQUIRED"
    : refusal.httpStatus === 400 || refusal.httpStatus === 422 ? "VALIDATION_ERROR"
    : refusal.httpStatus === 404 ? "NOT_FOUND"
    : refusal.httpStatus === 409 ? "CONFLICT"
    : refusal.httpStatus === 503 ? "WORKSPACE_UNAVAILABLE"
    : "EXECUTION_ERROR";
  const workflowRunId = "workflowRunId" in refusal ? refusal.workflowRunId : undefined;
  return new AgentToolError(code, refusal.error, {
    reason,
    errorCode: refusal.errorCode,
    httpStatus: refusal.httpStatus,
    ...(workflowRunId ? { workflowRunId } : {}),
    ...(refusal.details ? { details: refusal.details } : {}),
  });
}

/**
 * `targetContactIds`, deduplicated and checked to exist (#612). A run an agent scopes to contacts
 * must really be scoped, so an unknown id is refused before anything is recorded.
 */
function resolveStartWorkflowTargetContactIds(raw: string[] | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const ids = unionCohort(raw);
  if (ids.length === 0) {
    throw new AgentToolError(
      "VALIDATION_ERROR",
      "targetContactIds must name at least one contact; omit it to run unscoped.",
      { reason: "invalid_target_contact_ids", parameter: "targetContactIds", contactIds: [] },
    );
  }
  // Bound each SQLite IN query without adding a limit to valid agent-run cohorts.
  const lookupBatchSize = 500;
  const found = new Set<string>();
  for (let offset = 0; offset < ids.length; offset += lookupBatchSize) {
    for (const contact of getContactsByIds(ids.slice(offset, offset + lookupBatchSize))) {
      found.add(contact.id);
    }
  }
  const unknown = ids.filter((id) => !found.has(id));
  if (unknown.length > 0) {
    // #660: name the first 20 unknown ids and count the rest; a cohort can hold 40,000.
    const sample = sampleIdList(unknown);
    throw new AgentToolError(
      "VALIDATION_ERROR",
      `targetContactIds names contacts that do not exist: ${sample.text}`,
      {
        reason: "invalid_target_contact_ids",
        parameter: "targetContactIds",
        contactIds: sample.ids,
        unknownCount: sample.count,
        truncated: sample.truncated,
      },
    );
  }
  return ids;
}

function sameIdSet(a: string[], b: string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((id) => right.has(id));
}

/**
 * #612: routes a template exactly as `POST /api/workflows/templates/{id}/run` does
 * (`resolveTemplateRunRoute`), and honours or refuses each declared parameter:
 * - `targetContactIds` scopes the run: a pipeline plans only those contacts (its `contactIds`
 *   input); any other run carries them as `config.targetContactIds`, as a follow-on child run does.
 * - `parentWorkflowId` is refused. A parent is recorded only by `dispatch_follow_on_workflow`.
 */
export async function handleStartWorkflow(input: z.infer<typeof startWorkflowSchema>) {
  const template = getTemplate(input.templateId);
  if (template && isRetiredFromStartWorkflow(template)) {
    throw new AgentToolError(
      "VALIDATION_ERROR",
      `"${template.name}" is no longer started with start_workflow. Start it for one contact with dispatch_goal_tactic { contactId, goal }; it checks the acting target and voice profile first.`,
      {
        reason: "template_retired_from_start_workflow",
        templateId: template.id,
        templateName: template.name,
        use: "dispatch_goal_tactic",
      },
    );
  }
  if (input.parentWorkflowId !== undefined) {
    throw new AgentToolError(
      "VALIDATION_ERROR",
      "parentWorkflowId is not supported by start_workflow. Start a child run of a finished run with dispatch_follow_on_workflow { parentWorkflowRunId, followOnAction, contactIds }.",
      {
        reason: "parameter_not_supported",
        parameter: "parentWorkflowId",
        use: "dispatch_follow_on_workflow",
      },
    );
  }

  const route = template ? resolveTemplateRunRoute(parseTemplateConfig(template.config)) : "agent";
  if (route === "deploy_only") {
    throw new AgentToolError("VALIDATION_ERROR", DEPLOY_ONLY_TEMPLATE_ERROR, {
      reason: DEPLOY_ONLY_TEMPLATE_ERROR_CODE,
      errorCode: DEPLOY_ONLY_TEMPLATE_ERROR_CODE,
      httpStatus: 400,
      templateId: input.templateId,
    });
  }

  const targetContactIds = resolveStartWorkflowTargetContactIds(input.targetContactIds);

  if (route === "pipeline") {
    if (input.config?.scheduleDrain === true) {
      throw new AgentToolError(
        "VALIDATION_ERROR",
        "start_workflow runs one pipeline batch. Omit scheduleDrain or set it to false.",
        { reason: "parameter_not_supported", parameter: "scheduleDrain" },
      );
    }
    // Override the template default. The pipeline validator still rejects non-boolean inputs.
    const pipelineInput: Record<string, unknown> = {
      ...input.config,
      scheduleDrain: input.config?.scheduleDrain === undefined ? false : input.config.scheduleDrain,
    };
    if (targetContactIds) {
      const configIds = pipelineInput.contactIds;
      if (
        configIds !== undefined
        && !(Array.isArray(configIds)
          && configIds.every((id): id is string => typeof id === "string")
          && sameIdSet(unionCohort(configIds), targetContactIds))
      ) {
        throw new AgentToolError(
          "VALIDATION_ERROR",
          "targetContactIds and config.contactIds name different contacts; send one of them.",
          { reason: "conflicting_target_contact_ids", parameter: "targetContactIds" },
        );
      }
      // The planner would silently keep only the first PROFILE_PIPELINE_MAX_BATCH explicit ids.
      if (targetContactIds.length > PROFILE_PIPELINE_MAX_BATCH) {
        throw new AgentToolError(
          "VALIDATION_ERROR",
          `targetContactIds names ${targetContactIds.length} contacts; a pipeline run takes at most ${PROFILE_PIPELINE_MAX_BATCH}. Start one run per ${PROFILE_PIPELINE_MAX_BATCH} contacts.`,
          {
            reason: "too_many_target_contact_ids",
            parameter: "targetContactIds",
            max: PROFILE_PIPELINE_MAX_BATCH,
          },
        );
      }
      pipelineInput.contactIds = targetContactIds;
    }
    const result = await runPipelineTemplate({
      templateId: input.templateId,
      input: pipelineInput,
      trigger: "template",
      freshThread: input.freshThread,
      replyThread: input.replyThread,
    });
    if (!result.success) {
      throw startWorkflowRefusal(result, "pipeline_run_refused");
    }
    return {
      runId: result.workflowRunId,
      status: result.workflowRun.status,
      workflowType: result.workflowRun.workflowType,
      message: `Pipeline run started in Signals for ${result.plan.selectedContactIds.length} contact(s)`,
      ...(result.threadPath ? { threadPath: result.threadPath } : {}),
      ...(result.replyThread ? { replyThread: result.replyThread } : {}),
      pipeline: {
        backlogTotal: result.plan.backlogTotal,
        batchSize: result.plan.batchSize,
        selectedContactIds: result.plan.selectedContactIds,
      },
    };
  }

  const config = targetContactIds
    ? { ...(input.config ?? {}), targetContactIds }
    : input.config;

  if (isRtxEmbedded()) {
    const rtxResult = await runTemplateViaRtx({
      templateId: input.templateId,
      config,
      systemPrompt: input.systemPrompt,
      freshThread: input.freshThread,
      replyThread: input.replyThread,
    });
    if (!rtxResult.success) {
      // #611: return the refusal as the run route does, instead of recording a second run.
      throw startWorkflowRefusal(rtxResult);
    }
    const replyThread = rtxResult.replyThread ? { replyThread: rtxResult.replyThread } : {};
    if (rtxResult.waiting) {
      const { message, behindRunId } = rtxResult.waiting;
      return {
        runId: rtxResult.workflowRunId,
        status: rtxResult.workflowRun.status,
        workflowType: rtxResult.workflowRun.workflowType,
        message,
        waiting: { behindRunId },
        ...replyThread,
      };
    }
    return {
      runId: rtxResult.workflowRunId,
      status: "running",
      workflowType: rtxResult.workflowRun.workflowType,
      message: `Workflow launched in RealTimeX thread ${rtxResult.threadSlug}`,
      threadSlug: rtxResult.threadSlug,
      threadPath: rtxResult.threadPath,
      ...replyThread,
      // #581: RealTimeX could not confirm the handoff; poll the run, do not start it again.
      ...(rtxResult.dispatchState === "uncertain"
        ? { dispatchState: rtxResult.dispatchState, dispatchMessage: rtxResult.dispatchMessage }
        : {}),
    };
  }

  const run = startAgentWorkflow({
    templateId: input.templateId,
    workflowType: (input.workflowType as WorkflowType) ?? "agent",
    config,
  });

  return {
    runId: run.id,
    status: run.status,
    workflowType: run.workflowType,
    message: AGENT_ORCHESTRATION_MESSAGE,
  };
}

export async function handleDispatchFollowOnWorkflow(
  input: z.infer<typeof dispatchFollowOnWorkflowSchema>
) {
  const result = dispatchWorkflowCascade({
    parentRunId: input.parentWorkflowRunId,
    createdContactIds: input.contactIds ?? [],
    overrideAction: input.followOnAction,
  });
  const isParentCancelled = result.reason === PARENT_RUN_CANCELLED;

  const response: {
    success: boolean;
    childRunId: string | undefined;
    childRunStatus?: string;
    waiting?: { behindRunId: string | null };
    targetTemplateName: string | undefined;
    followOnAction: typeof result.followOnAction;
    reason: string | undefined;
    contactsNotPassedOn?: DispatchCascadeResult["contactsNotPassedOn"];
    terminalSessionTeardown?: { scheduled: true; sessionId: string } | { scheduled: false };
    browserSessionTeardown?: BrowserSessionTeardownResult;
    completionThreadMessage?: { posted: boolean; error?: string };
    message?: string;
  } = {
    success: result.triggered || isParentCancelled,
    childRunId: result.childRunId,
    targetTemplateName: result.targetTemplateName,
    followOnAction: result.followOnAction,
    reason: result.reason,
    ...(isParentCancelled
      ? { message: "This answer doesn't close your terminal and browser. Close them yourself when you are done." }
      : {}),
  };

  const childRunIds = isRtxEmbedded() ? result.childRunIds ?? [] : [];
  if (childRunIds.length > 0) {
    await Promise.all(childRunIds.map(launchFollowOnOnce));
    const childRun = result.childRunId ? getWorkflowRun(result.childRunId) : undefined;
    response.childRunStatus = childRun?.status;
    const waiting = readRunAhead(childRun);
    if (waiting) {
      response.waiting = waiting;
      response.message = WAITING_RUN_MESSAGE;
    }
    if (childRun?.status === "failed") {
      // The orchestrator isn't done, so this answer closes neither its terminal nor its browser.
      const errors = parseSerializedStrings(childRun.errors).join(" ");
      const { contactsNotPassedOn } = nameContactsNotPassedOn(result, input.contactIds ?? []);
      return {
        ...response,
        ...(contactsNotPassedOn ? { contactsNotPassedOn } : {}),
        success: false,
        reason: `The follow-on run ${childRun.id} was created, but it failed. ${errors}`.trim(),
      };
    }
  }

  if (result.contactsNotPassedOn) {
    // The orchestrator isn't done here either.
    return {
      ...response,
      contactsNotPassedOn: result.contactsNotPassedOn,
      message: `A run of this workflow takes at most ${PROFILE_PIPELINE_MAX_BATCH} contacts, so it got the first ${PROFILE_PIPELINE_MAX_BATCH}. Call dispatch_follow_on_workflow again for those in contactsNotPassedOn. This answer doesn't close your terminal and browser. If you don't start another run, close them yourself.`,
    };
  }

  if (childRunIds.length > 0) {

    try {
      const orchestratorThread = await getOrCreateOrchestratorThread();
      const terminalSessionTeardown = requestWorkflowOrchestratorTerminalCleanup(
        input.parentWorkflowRunId,
      );
      const [browserSessionTeardown, completionThreadMessage] = await Promise.all([
        stopOrchestratorOwnedBrowserSessions(input.parentWorkflowRunId, orchestratorThread),
        postOrchestratorDispatchThreadMessage({
          workspaceSlug: orchestratorThread.workspaceSlug,
          threadSlug: orchestratorThread.threadSlug,
          parentRunId: input.parentWorkflowRunId,
          followOnAction: result.followOnAction,
          targetTemplateName: result.targetTemplateName,
          childRunIds,
        }),
      ]);
      const teardownNote = formatDeferredTerminalTeardownNote({
        terminal: terminalSessionTeardown,
        browser: browserSessionTeardown,
      });
      response.terminalSessionTeardown = terminalSessionTeardown.sessionId
        ? {
            scheduled: true,
            sessionId: terminalSessionTeardown.sessionId,
          }
        : { scheduled: false };
      response.browserSessionTeardown = browserSessionTeardown;
      if (completionThreadMessage.posted) {
        response.completionThreadMessage = completionThreadMessage;
      }
      if (teardownNote) {
        response.message = [response.message, teardownNote.trim()].filter(Boolean).join(" ");
      }
    } catch (err) {
      console.warn(
        "[handleDispatchFollowOnWorkflow] Failed to schedule orchestrator terminal teardown:",
        err
      );
    }
  }

  return response;
}

export async function handleQueryContent(input: z.infer<typeof queryContentSchema>) {
  const result = listContentItems({
    contactId: input.contactId,
    contentType: input.contentType,
    status: input.status,
    page: input.page,
    pageSize: input.pageSize ?? DEFAULT_PAGE_SIZE,
  });

  const privateLaunchItems = input.includeLocalOnly
    ? new Set<string>()
    : listPrivateLaunchItemIds(result.data.map((item) => item.id));

  return {
    total: result.total,
    items: result.data.map((item) => {
      // The same rules as get_content, which also takes a stored approval.
      const isPrivateText = baseSensitivity(item).level === "private";
      const followsLaunch = privateLaunchItems.has(item.id);
      const redacted = isPrivateText || followsLaunch;
      return {
        id: item.id,
        title: redacted ? null : item.title,
        contentType: item.contentType,
        status: item.status,
        origin: item.origin,
        body: redacted || !item.body ? null : item.body.slice(0, 200),
        publishedAt: item.post?.publishedAt ?? null,
        ...(followsLaunch ? { platformTarget: item.platformTarget, ...PRIVATE_LAUNCH_ITEM } : {}),
        ...(isPrivateText ? { redacted: true, redactionReason: "context_approval_required" } : {}),
      };
    }),
  };
}

export async function handleQueryGoals(input: z.infer<typeof queryGoalsSchema>) {
  const result = listGoals({
    status: input.status,
    goalType: input.goalType,
    page: input.page,
    pageSize: input.pageSize ?? DEFAULT_PAGE_SIZE,
  });

  return {
    total: result.total,
    goals: (() => {
      const links = listGoalLinks(
        result.data.map((g) => g.id),
        { includeLocalOnly: input.includeLocalOnly ?? false },
      );
      return result.data.map((g) => ({
        id: g.id,
        name: g.name,
        goalType: g.goalType,
        targetValue: g.targetValue,
        currentValue: g.currentValue,
        unit: g.unit,
        status: g.status,
        deadline: g.deadline,
        progressPct: goalProgressPct(g.currentValue, g.targetValue),
        nicheIds: links.get(g.id)?.nicheIds ?? [],
        eventIds: links.get(g.id)?.eventIds ?? [],
        contactIds: links.get(g.id)?.contactIds ?? [],
        launchIds: links.get(g.id)?.launchIds ?? [],
      }));
    })(),
  };
}

/**
 * Create or update a goal (#565). Writes the existing goal fields only; omitted fields keep
 * their stored values. `currentValue` replaces the stored value with an absolute total;
 * the dashboard's Add Progress control adds the entered increment to the current value.
 * Neither changes `status`; template links are informational. Separately, an active goal linked to
 * exactly one contact is achieved when that contact's connection is (#620, `markConnectGoalAchieved`).
 */
export async function handleUpsertGoal(input: z.infer<typeof upsertGoalSchema>) {
  if (input.nicheId && !nodeExists("niche", input.nicheId)) {
    throw new AgentToolError("NOT_FOUND", `Niche not found: ${input.nicheId}`);
  }
  if (input.launchId && !nodeExists("launch", input.launchId)) {
    throw new AgentToolError("NOT_FOUND", `Launch not found: ${input.launchId}`);
  }
  if (input.eventId && !nodeExists("event", input.eventId)) {
    throw new AgentToolError("NOT_FOUND", `Event not found: ${input.eventId}`);
  }
  const removing = new Set(input.removeContactIds ?? []);
  const both = [...new Set(input.contactIds ?? [])].filter((id) => removing.has(id));
  if (both.length > 0) {
    throw new AgentToolError(
      "VALIDATION_ERROR",
      `A contact can't be both added and removed in one call: ${both.join(", ")}.`,
      { contactIds: both },
    );
  }
  // The contact lookup the other contact tools use (getContactById). An archived contact is refused
  // as well: archiving removes a contact's goal links, so a link to one would not hold.
  for (const contactId of new Set(input.contactIds ?? [])) assertContactCanJoinGoal(contactId);
  assertGoalMembers(input);

  return db.transaction(() => {
    let existing: ReturnType<typeof getGoalRow>;
    let matchedBy: "id" | "natural_key" | null = null;
    let note: string | undefined;
    if (input.id) {
      existing = getGoalRow(input.id);
      if (!existing) throw new AgentToolError("NOT_FOUND", `Goal not found: ${input.id}`);
      matchedBy = "id";
    } else {
      const matches = findGoalsByNaturalKey(input.name!, input.goalType!);
      existing = matches[0];
      if (existing) {
        matchedBy = "natural_key";
        if (matches.length > 1) {
          note = `${matches.length} open ${input.goalType} goals are named "${input.name!.trim()}"; updated the newest (${existing.id}). Pass id to choose another: ${matches.slice(1).map((g) => g.id).join(", ")}.`;
        }
      }
    }

    const fields = {
      // On a natural-key match the name is the key: a retry spelled differently must not rename
      // the stored goal. An update by id may rename.
      ...(input.name !== undefined && matchedBy !== "natural_key" ? { name: input.name } : {}),
      ...(input.goalType !== undefined ? { goalType: input.goalType } : {}),
      ...(input.targetValue !== undefined ? { targetValue: input.targetValue } : {}),
      ...(input.currentValue !== undefined ? { currentValue: input.currentValue } : {}),
      ...(input.unit !== undefined ? { unit: input.unit } : {}),
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
      ...(input.deadline !== undefined ? { deadline: input.deadline } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
    };

    let goal;
    if (existing) {
      goal = updateGoal(existing.id, fields)!;
    } else {
      const missing = (["targetValue", "unit"] as const).filter((field) => input[field] === undefined);
      if (missing.length > 0) {
        throw new AgentToolError(
          "VALIDATION_ERROR",
          `Creating a goal requires ${missing.join(" and ")} (no goal named "${input.name!.trim()}" of type ${input.goalType} is open to update).`,
          { missing },
        );
      }
      goal = createGoal({
        name: input.name!,
        goalType: input.goalType!,
        targetValue: input.targetValue!,
        currentValue: input.currentValue ?? 0,
        unit: input.unit!,
        platform: input.platform ?? null,
        deadline: input.deadline ?? null,
        status: input.status ?? "active",
      });
    }

    if (input.nicheId !== undefined) setGoalNiche(goal.id, input.nicheId);
    if (input.eventId !== undefined) setGoalEvent(goal.id, input.eventId);
    if (input.launchId) linkLaunchToGoal(goal.id, input.launchId);
    if (input.removeContactIds) removeGoalContacts(goal.id, input.removeContactIds);
    if (input.contactIds) addGoalContacts(goal.id, input.contactIds);
    const goalId = goal.id;
    const includeLocalOnly = input.includeLocalOnly ?? false;
    const removed = input.removeMembers && removeGoalMembers(goalId, input.removeMembers, includeLocalOnly);
    const members = input.members?.map((member) => setGoalMember(goalId, member, { includeLocalOnly }));
    if (input.removeMembers?.length && !includeLocalOnly) note = [note, PRIVATE_GOAL_MEMBER_REMOVAL_NOTE].filter(Boolean).join(" ");
    const links = listGoalLinks([goal.id], { includeLocalOnly, named: [input.nicheId, input.launchId] }).get(goal.id)!;

    return {
      id: goal.id,
      name: goal.name,
      goalType: goal.goalType,
      platform: goal.platform,
      targetValue: goal.targetValue,
      currentValue: goal.currentValue,
      unit: goal.unit,
      deadline: goal.deadline,
      status: goal.status,
      progressPct: goalProgressPct(goal.currentValue, goal.targetValue),
      nicheIds: links.nicheIds,
      eventIds: links.eventIds,
      contactIds: links.contactIds,
      launchIds: links.launchIds,
      ...(members ? { members } : {}),
      ...removed,
      created: !existing,
      matchedBy,
      ...(note ? { note } : {}),
      message: existing ? `Goal "${goal.name}" updated.` : `Goal "${goal.name}" created.`,
    };
  });
}

function assertContactCanJoinGoal(contactId: string): void {
  const contact = getContactById(contactId);
  if (!contact) throw new AgentToolError("NOT_FOUND", `Contact not found: ${contactId}`);
  if (!isContactArchived(contact)) return;
  // The survivor may have been merged on: then the last one is named.
  const into = mergedIntoContactId(contact.metadata) && resolveSurvivingContactId(contactId);
  throw new AgentToolError(
    "NOT_FOUND",
    into
      ? `Contact ${contactId} was merged into ${into}; link ${into} instead.`
      : `Contact ${contactId} is archived; restore it before linking it to a goal.`,
    { contactId, archived: true, ...(into ? { mergedIntoContactId: into } : {}) },
  );
}

/** Checked before anything is written. An error names a company by its ID only: it can be private. */
function assertGoalMembers({ members = [], removeMembers = [], includeLocalOnly }: z.infer<typeof upsertGoalSchema>): void {
  const keyOf = ({ type, id }: { type: string; id: string }) => `${type} ${id}`;
  const named = [...members.map(keyOf), ...new Set(removeMembers.map(keyOf))];
  const twice = [...new Set(named.filter((key, index) => named.indexOf(key) !== index))];
  if (twice.length > 0) {
    throw new AgentToolError("VALIDATION_ERROR", `Named more than once in members and removeMembers: ${twice.join(", ")}.`);
  }
  for (const { type, id } of members) {
    if (type === "contact") {
      assertContactCanJoinGoal(id);
      continue;
    }
    const org = getOrgById(id);
    const isArchived = readOrgArchive(org?.metadata) !== null;
    // A private company says only to a call with `includeLocalOnly` that it is archived.
    if (!org || (isArchived && org.scope === "local_only" && !includeLocalOnly)) {
      throw new AgentToolError("NOT_FOUND", `Company not found: ${id}`);
    }
    if (isArchived) {
      throw new AgentToolError("NOT_FOUND", `Company ${id} is archived; restore it before linking it to a goal.`, { orgId: id, archived: true });
    }
    if (mergedIntoOrgId(org.metadata)) {
      const into = resolveSurvivingOrgId(id);
      throw new AgentToolError("NOT_FOUND", `Company ${id} was merged into ${into}; link ${into} instead.`, {
        orgId: id, mergedIntoOrgId: into,
      });
    }
  }
}

function serializeGoalMemberLink(link: GoalMemberLink, includeLocalOnly: boolean) {
  return {
    edgeType: link.edgeType,
    scope: link.scope,
    properties: readEdgeProperties(link.properties),
    ...(includeLocalOnly && link.propertiesPrivate
      ? { propertiesPrivate: readPrivateEdgeProperties(link.propertiesPrivate) }
      : {}),
  };
}

function serializeRemovedLink(link: RemovedGoalLink, includeLocalOnly: boolean) {
  return {
    ...serializeGoalMemberLink(link, includeLocalOnly),
    ...(link.weight === null ? {} : { weight: link.weight }),
    ...(link.source === null ? {} : { source: link.source }),
  };
}

/** The removed links are in the answer, so that they can be put back. One named twice counts once. */
function removeGoalMembers(goalId: string, named: GoalMemberKey[], includeLocalOnly: boolean) {
  const removedMembers: (GoalMemberKey & { links: ReturnType<typeof serializeRemovedLink>[] })[] = [];
  const notLinkedMembers: GoalMemberKey[] = [];
  for (const { type, id } of new Map(named.map((member) => [`${member.type} ${member.id}`, member])).values()) {
    const links = removeGoalMember(goalId, { type, id }, { includeLocalOnly });
    if (links.length === 0) notLinkedMembers.push({ type, id });
    else removedMembers.push({ type, id, links: links.map((link) => serializeRemovedLink(link, includeLocalOnly)) });
  }
  return { removedMembers, notLinkedMembers };
}

export async function handleQueryGoalMembers(input: z.infer<typeof queryGoalMembersSchema>) {
  const { goalId, memberType, role, status, includeLocalOnly = false } = input;
  if (!getGoalRow(goalId)) throw new AgentToolError("NOT_FOUND", `Goal not found: ${goalId}`);
  const all = listGoalMembers(goalId, { includeLocalOnly });
  const found = all.filter((member) =>
    (memberType === undefined || member.type === memberType) &&
    (role === undefined || member.role === role) &&
    (status === undefined || member.status === status));
  const page = input.page ?? 1;
  const pageSize = input.pageSize ?? DEFAULT_PAGE_SIZE;
  return {
    goalId,
    total: found.length,
    members: found.slice((page - 1) * pageSize, page * pageSize).map(({ links, ...member }) => ({
      ...member, links: links.map((link) => serializeGoalMemberLink(link, includeLocalOnly)),
    })),
    counts: countGoalMembers(all),
    ...(includeLocalOnly ? {} : { note: PRIVATE_GOAL_MEMBERS_NOTE }),
  };
}

export async function handleCreateTask(input: z.infer<typeof createTaskSchema>) {
  const task = createTask({
    title: input.title,
    description: input.description ?? null,
    priority: input.priority ?? "medium",
    dueAt: input.dueDate ?? null,
    relatedContactId: input.relatedContactId ?? null,
    relatedOrgId: input.relatedOrgId ?? null,
    assignee: "user",
  });

  return {
    id: task.id,
    title: task.title,
    priority: task.priority,
    status: task.status,
    message: `Task "${task.title}" created successfully.`,
  };
}

export async function handleUpdateTask(input: z.infer<typeof updateTaskSchema>) {
  const { task, changed } = updateGoalTacticDispatchTask(input);
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    completedAt: task.completedAt ?? null,
    changed,
    message: changed
      ? `Task "${task.title}" is now ${task.status}.`
      : `Task "${task.title}" was already ${task.status}.`,
  };
}

export async function handleGetPersona(input: z.infer<typeof getPersonaSchema>) {
  const persona = getActivePersona(input.contactId, {
    includeLocalOnly: input.includeLocalOnly ?? false,
  });

  if (!persona) {
    return { error: `No persona found for contact: ${input.contactId}` };
  }

  return serializePersonaRow(persona);
}

function serializePersonaRow(persona: NonNullable<ReturnType<typeof getActivePersona>>) {
  return {
    id: persona.id,
    contactId: persona.contactId,
    archetype: persona.archetype,
    tone: persona.tone,
    summary: persona.summary,
    description: persona.description,
    interests: JSON.parse(persona.interests ?? "[]"),
    conversionTriggers: JSON.parse(persona.conversionTriggers ?? "[]"),
    engagementFormats: JSON.parse(persona.engagementFormats ?? "[]"),
    confidence: persona.confidence,
    scope: persona.scope,
    model: persona.model,
    sourceWindow: JSON.parse(persona.sourceWindow ?? "{}"),
    workflowRunId: persona.workflowRunId,
    generatedAt: persona.generatedAt,
  };
}

export async function handleGetPersonaEvidence(input: z.infer<typeof getPersonaEvidenceSchema>) {
  return assemblePersonaEvidence(input.contactId);
}

export async function handleGeneratePersona(input: z.infer<typeof generatePersonaSchema>) {
  const result = await generatePersona(input.contactId, {
    force: input.force,
    trigger: "user",
  });

  if (!result.generated) {
    return result;
  }

  return {
    generated: true,
    workflowRunId: result.workflowRunId,
    supersededPersonaId: result.supersededPersonaId,
    nicheEdgesUpserted: result.nicheEdgesUpserted,
    embedded: result.embedded,
    persona: serializePersonaRow(result.persona),
  };
}

function withPrivateTextRefusal<T>(write: () => T): T {
  try {
    return write();
  } catch (error) {
    if (error instanceof PersonaPrivateTextError) {
      throw new AgentToolError("VALIDATION_ERROR", error.message, {
        reason: "persona_evidence_private",
        contactId: error.contactId,
        personaId: error.personaId,
      });
    }
    throw error;
  }
}

export async function handleUpsertPersona(input: z.infer<typeof upsertPersonaSchema>) {
  // The store refuses a shared persona that would keep text derived from a private seen post
  // (#593, #610 review): an agent's call is not the operator's explicit act.
  const { includeLocalOnly, ...sent } = input;
  const { persona, metPrivate, kept } = withPrivateTextRefusal(() =>
    includeLocalOnly
      ? { persona: upsertPersona(sent), metPrivate: false, kept: [] }
      : upsertPersonaKeepingPrivate(sent));
  if (metPrivate) return describePrivateEntry(persona.id, sent, kept);

  return {
    id: persona.id,
    contactId: persona.contactId,
    archetype: persona.archetype,
    tone: persona.tone,
    summary: persona.summary,
    message: "Persona saved (previous active persona superseded if present).",
  };
}

/** Which follow-on runs this report started, which were there before it, and the state of each. */
function describeFollowOns(cascade: DispatchCascadeResult | undefined): string {
  if (!cascade?.childRuns?.length) return "";
  const known = new Set(cascade.existingChildRunIds);
  const runs = cascade.childRuns.map(({ runId, status, startedNow, waiting }) => {
    if (waiting) return `${runId} (${status}, waits for its turn, and Signals normally starts it by itself)`;
    if (startedNow) return `${runId} (${status}, started now)`;
    return known.has(runId)
      ? `${runId} (${status}, there already, not started again)`
      : `${runId} (${status}, created now)`;
  });
  return `Follow-on runs: ${runs.join(", ")}. ${
    cascade.contactsNotPassedOn
      ? "cascadeResult.contactsNotPassedOn names contacts that a follow-on workflow didn't get; dispatch_follow_on_workflow starts a run for them. "
      : ""
  }`;
}

export async function handleCompleteWorkflowRun(input: z.infer<typeof completeWorkflowRunSchema>) {
  const run = getWorkflowRun(input.runId);
  if (!run) {
    return { success: false as const, error: `Workflow run ${input.runId} not found` };
  }
  // No error: the agent has nothing to correct or repeat.
  if (run.status === "cancelled") {
    return {
      success: true as const,
      runId: run.id,
      status: run.status,
      completedAt: run.completedAt,
      processedItems: run.processedItems,
      createdContactIds: [],
      terminalSessionTeardown: { scheduled: false },
      completionThreadMessage: { posted: false as const },
      browserSessionTeardown: { stopped: [], failed: [] },
      // For the type only: the JSON leaves them out.
      cohortSources: undefined,
      snowballCandidates: undefined,
      leaseRelease: undefined,
      message:
        `Workflow run ${run.id} was cancelled before this report, so nothing was changed and no follow-on run was started. ` +
        "Stop working on it, and don't report it again.",
    };
  }

  const completedAt = Math.floor(Date.now() / 1000);
  // #572: the agent reporting back overrules a watchdog that failed the run as lost or timed out.
  // Its markers must not survive into the completed result or error list.
  const storedResult = parseJsonObject(run.result);
  const existingResult = clearWatchdogFailureMarkers(storedResult, completedAt);
  const overruledWatchdog = existingResult !== storedResult;
  const runConfig = parseJsonObject(run.config);
  const isContactResearch = isContactWebResearchTemplateConfig(runConfig);
  const isSnowball = isNetworkSnowballTemplateConfig(runConfig);
  const preparedTarget = getContactWebResearchTargetFromRunConfig(run.config);
  const callbackResult: Record<string, unknown> = { ...(input.result ?? {}) };
  delete callbackResult[SNOWBALL_IDENTITY_EVIDENCE_RESULT_KEY];
  delete callbackResult[SNOWBALL_CHECKS_STOPPED_RESULT_KEY];
  removeServerOwnedEventResult(callbackResult);
  removeServerOwnedSnowballSourceResult(callbackResult);
  removeWatchdogMarkersFromCallbackResult(callbackResult);
  delete callbackResult[CONTACT_EMAIL_DISCOVERY_RESULT_KEY];
  delete callbackResult[X_ONLY_PEOPLE_RESULT_KEY];
  delete callbackResult[REPORTED_ITEMS_RESULT_KEY];
  let effectiveStatus = input.status;
  let normalizedErrors = uniqueStrings([
    ...(overruledWatchdog
      ? withoutWatchdogErrors(parseSerializedStrings(run.errors))
      : parseSerializedStrings(run.errors)),
    ...(input.errors ?? []),
  ]);

  // #743: a reported search with one of the contact's own numbers or addresses makes the run partial. The
  // value goes out of every address before anything is stored, shown or passed on.
  const asReported = { ...callbackResult };
  let reportedSummary = input.summary;
  let earlierResult = existingResult;
  const privateValues = isContactResearch && typeof runConfig.contactId === "string"
    ? listPrivateValues(runConfig.contactId)
    : null;
  if (privateValues) {
    const reported = cutPrivateSearches({ result: callbackResult, errors: input.errors, summary: input.summary }, privateValues);
    // The names of the result's own entries can have the value, too.
    for (const key of Object.keys(callbackResult)) delete callbackResult[key];
    Object.assign(callbackResult, reported.report.result);
    reportedSummary = reported.report.summary;
    earlierResult = cutPrivateSearches(existingResult, privateValues).report;
    normalizedErrors = uniqueStrings([
      ...cutPrivateSearches(normalizedErrors, privateValues).report,
      ...(reported.hasSearch ? [PRIVATE_SEARCH_ERROR] : []),
    ]);
    if (normalizedErrors.includes(PRIVATE_SEARCH_ERROR)) callbackResult.partial = true;
  }

  if (isContactResearch) {
    const visitedUrls = Array.isArray(callbackResult.visitedUrls)
      ? callbackResult.visitedUrls.filter((url): url is string => typeof url === "string")
      : [];
    const explicitBlockedUrls = Array.isArray(callbackResult.blockedUrls)
      ? callbackResult.blockedUrls.filter((url): url is string => typeof url === "string")
      : [];
    const blockedUrls = uniqueStrings([
      ...explicitBlockedUrls,
      ...visitedUrls.filter(isBlockedResearchUrl),
    ]);
    if (blockedUrls.length > 0) {
      callbackResult.blockedUrls = blockedUrls;
      callbackResult.partial = true;
      normalizedErrors = uniqueStrings([
        ...normalizedErrors,
        ...blockedUrls.map((url) => `source_blocked:${url}`),
      ]);
      if (
        effectiveStatus === "completed" &&
        preparedTarget &&
        blockedUrls.some((url) => isTargetPlatformBlockedUrl(url, preparedTarget.platform))
      ) {
        effectiveStatus = "failed";
      }
    } else {
      callbackResult.blockedUrls = [];
    }

    if (effectiveStatus === "completed") {
      const audit = auditContactWebResearchCompletion(runConfig, callbackResult);
      if (audit.errors.length > 0) {
        callbackResult.unresolvedFields = audit.unresolvedFields;
        callbackResult.partial = audit.partial;
        normalizedErrors = uniqueStrings([...normalizedErrors, ...audit.errors]);
      }
    }
  }

  // Judged by the pages as reported: a published address can stand in the address of its own page.
  const emailDiscovery = privateValues && typeof runConfig.contactId === "string"
    ? cutPrivateSearches(buildContactEmailDiscovery(runConfig.contactId, asReported, existingResult), privateValues).report
    : null;
  if (isContactResearch) delete callbackResult[EMAIL_PAGES_RESULT_KEY];
  if (emailDiscovery) callbackResult[CONTACT_EMAIL_DISCOVERY_RESULT_KEY] = emailDiscovery;

  const cohort = resolveRunCohort(run, input.createdContactIds);
  let xOnlyPeople: XOnlyPerson[] = [];
  if (isSnowball && getNetworkSnowballTargetFromRunConfig(run.config)?.platform === "linkedin") {
    const split = splitXOnlyPeople(run, cohort.contactIds, callbackResult[PEOPLE_WITH_ONLY_X_RESULT_KEY], existingResult);
    delete callbackResult[PEOPLE_WITH_ONLY_X_RESULT_KEY];
    // Stored also when it is empty, so that nobody stays from an earlier report who no longer belongs there.
    callbackResult[X_ONLY_PEOPLE_RESULT_KEY] = xOnlyPeople = split.people;
    cohort.contactIds = split.contactIds;
  }
  if (isSnowball && effectiveStatus === "completed") {
    const audit = auditSnowballLinkedInIdentityEvidence(run, cohort.contactIds);
    callbackResult.identityEvidenceAudit = {
      auditedIdentityIds: audit.auditedIdentityIds,
      passed: audit.errors.length === 0,
      violationCount: audit.errors.length,
      violations: audit.errors,
    };
    if (audit.errors.length > 0) {
      effectiveStatus = "failed";
      callbackResult.partial = true;
      normalizedErrors = uniqueStrings([...normalizedErrors, ...audit.errors]);
    }
  }
  const snowballCandidateSummary = isSnowball
    ? summarizeSnowballCandidates(run.id)
    : null;
  const snowballCandidateOutcome = snowballCandidateSummary
    ? {
        discovered:
          cohort.contactIds.length +
          snowballCandidateSummary.awaitingVerification +
          snowballCandidateSummary.dismissed +
          snowballCandidateSummary.known,
        committed: cohort.contactIds.length,
        awaitingVerification: snowballCandidateSummary.awaitingVerification,
        checkUnfinished: snowballCandidateSummary.checkUnfinished,
        promotedFromQuarantine: snowballCandidateSummary.promoted,
        dismissed: snowballCandidateSummary.dismissed,
        known: snowballCandidateSummary.known,
      }
    : null;
  if (snowballCandidateOutcome) {
    callbackResult.snowballCandidates = snowballCandidateOutcome;
    if (snowballCandidateOutcome.awaitingVerification > 0) {
      callbackResult.partial = true;
    }
  }
  const snowballOutcomeSummary = snowballCandidateOutcome
    ? [
        `${snowballCandidateOutcome.discovered} discovered`,
        `${snowballCandidateOutcome.committed} committed`,
        `${snowballCandidateOutcome.awaitingVerification - snowballCandidateOutcome.checkUnfinished} awaiting verification`,
        ...(snowballCandidateOutcome.checkUnfinished > 0
          ? [`${snowballCandidateOutcome.checkUnfinished} not checked`]
          : []),
      ].join(" · ")
    : null;
  const completionSummary = [reportedSummary, snowballOutcomeSummary]
    .filter((value): value is string => Boolean(value))
    .join("\n") || undefined;
  // Our line would replace the agent's words, which a run of another kind keeps when a report has none.
  const isText = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
  const snowballWords = [
    input.summary,
    callbackResult.summary,
    readRunSummary({ config: run.config, result: JSON.stringify(existingResult) })?.reported,
  ].find(isText);
  const storedSummary = snowballOutcomeSummary
    ? [snowballWords, snowballOutcomeSummary].filter(isText).join("\n")
    : completionSummary;
  const resultJson = JSON.stringify({
    ...earlierResult,
    ...callbackResult,
    ...(storedSummary ? { summary: storedSummary } : {}),
    ...(cohort.contactIds.length > 0 || xOnlyPeople.length > 0 ? { createdContactIds: cohort.contactIds } : {}),
    ...(input.processedItems !== undefined ? { [REPORTED_ITEMS_RESULT_KEY]: input.processedItems } : {}),
  });

  const reportedContactIds = cohort.contactIds.length > 0 ? cohort.contactIds : undefined;
  // #812: the end and its follow-on runs are normally stored together, so that a stop of Signals can't
  // come between them. They start further down, for contact research and Network Snowball after
  // the step that stops the browser. A failure here doesn't cost the end: it is stored all the same, and
  // emitWorkflowCompletedEvent then tries to create what is missing.
  const { updatedRun, followOns } = db.transaction(() => {
    const updatedRun = updateWorkflowRun(input.runId, {
      status: effectiveStatus,
      completedAt,
      ...(input.processedItems !== undefined
        ? { processedItems: input.processedItems }
        : cohort.contactIds.length > run.processedItems
          ? { processedItems: cohort.contactIds.length }
          : {}),
      ...(input.successItems !== undefined ? { successItems: input.successItems } : {}),
      result: resultJson,
      ...(isContactResearch || isSnowball || input.errors || overruledWatchdog
        ? {
            errors: JSON.stringify(normalizedErrors),
            errorItems: normalizedErrors.length,
          }
        : {}),
    });
    try {
      return { updatedRun, followOns: createRunEndFollowOns(input.runId, reportedContactIds) };
    } catch (error) {
      console.warn(`[complete_workflow_run] Follow-on runs of ${input.runId} could not be created with its end:`, error);
      return { updatedRun, followOns: undefined };
    }
  }, { behavior: "immediate" });
  // Settle a failed goal-tactic run or an explicitly reported refusal with no draft (#623).
  settleFailedGoalTacticDispatch(updatedRun);

  let browserSessionTeardown: BrowserSessionTeardownResult | null = null;
  let leaseRelease: ReturnType<typeof releaseContactWebResearchTargetFromRunConfig> = null;
  if (isContactResearch) {
    try {
      browserSessionTeardown = await stopReportedRunBrowserSessions(run);
    } finally {
      await giveBackResearchTab(run.id);
      leaseRelease = releaseContactWebResearchTargetFromRunConfig(run.config);
    }
  } else if (isSnowball) {
    try {
      browserSessionTeardown = await stopReportedRunBrowserSessions(run);
    } finally {
      leaseRelease = releaseNetworkSnowballTargetForRun(run.id);
    }
  }

  const [eventResult, completionMessage, parallelBrowserTeardown] = await Promise.all([
    emitWorkflowCompletedEvent(input.runId, {
      summary: completionSummary,
      createdContactIds: reportedContactIds,
      followOns,
      reportedStatus: effectiveStatus,
    }),
    postWorkflowCompletionThreadMessage(updatedRun ?? run),
    isContactResearch || isSnowball
      ? Promise.resolve(null)
      : stopReportedRunBrowserSessions(run),
  ]);
  browserSessionTeardown ??= parallelBrowserTeardown;
  browserSessionTeardown ??= { stopped: [], failed: [] };

  const terminalSessionTeardown = requestWorkflowTerminalCleanup(input.runId);
  const teardownNote = formatDeferredTerminalTeardownNote({
    terminal: terminalSessionTeardown,
    browser: browserSessionTeardown,
  });

  return {
    success: true as const,
    runId: updatedRun?.id ?? input.runId,
    status: updatedRun?.status ?? effectiveStatus,
    completedAt: updatedRun?.completedAt ?? completedAt,
    processedItems: updatedRun?.processedItems ?? input.processedItems ?? 0,
    createdContactIds: cohort.contactIds,
    cohortSources: cohort.sources,
    ...(snowballCandidateOutcome
      ? { snowballCandidates: snowballCandidateOutcome }
      : {}),
    ...(emailDiscovery ? { emailDiscovery } : {}),
    ...(xOnlyPeople.length > 0 ? { xOnlyPeople } : {}),
    cascadeResult: eventResult.cascadeResult,
    routingRecommendation: eventResult.routingRecommendation,
    terminalSessionTeardown: terminalSessionTeardown.sessionId
      ? { scheduled: true, sessionId: terminalSessionTeardown.sessionId }
      : { scheduled: false },
    completionThreadMessage: completionMessage,
    ...(updatedRun && isNurtureRun(updatedRun) ? { completionCard: buildNurtureCompletionCard(updatedRun) } : {}),
    browserSessionTeardown,
    ...(isContactResearch || isSnowball ? { leaseRelease } : {}),
    message: `Workflow run ${input.runId} marked as ${updatedRun?.status ?? effectiveStatus}. ${describeFollowOns(eventResult.cascadeResult)}${eventResult.noMessageReason ?? "Follow-on cascades and webhook dispatch completed."}${teardownNote}`,
  };
}

export async function handleRecordWorkflowRunContacts(
  input: z.infer<typeof recordWorkflowRunContactsSchema>,
) {
  try {
    return recordRunCohort(input);
  } catch (error) {
    if (error instanceof RunCohortError) {
      const code = error.code === "RUN_NOT_FOUND" || error.code === "TEMPLATE_NOT_FOUND"
        ? "NOT_FOUND"
        : "VALIDATION_ERROR";
      throw new AgentToolError(code, error.message, { reason: error.code });
    }
    throw error;
  }
}
