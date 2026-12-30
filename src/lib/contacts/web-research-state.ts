import { listWorkflowRuns } from "@/lib/db/queries/workflows";
import { getSystemTemplateByName } from "@/lib/db/queries/workflow-templates";
import { CONTACT_WEB_RESEARCH_TEMPLATE_NAME } from "@/lib/db/seed-templates";
import { readContactEmailDiscovery, type ContactEmailDiscovery } from "@/lib/workflows/contact-email-outcome";
import { PRIVATE_SEARCH_ERROR } from "@/lib/privacy/private-search-text";
import { isWaitingRun } from "@/lib/rtx/waiting-run-record";
import { hasStoredErrors } from "@/lib/workflows/stored-errors";

export type ContactWebResearchState = {
  status: "idle" | "pending" | "succeeded" | "partial" | "failed";
  workflowRunId: string | null;
  lastRunAt: number | null;
  fieldsUpdated: string[];
  unresolvedFields: string[];
  identityLinked: boolean;
  visitedUrls: string[];
  blockedUrls: string[];
  ambiguous: boolean;
  serpCandidates: Array<{ url: string; totalScore: number; reason: string }>;
  message: string | null;
  /** The agent reported a web search with one of the contact's own numbers or addresses (#743). */
  hasPrivateSearch?: boolean;
  /** The run waits in Signals for its turn (#556). `status` is `pending` then, too. */
  waiting?: boolean;
  /** Machine-readable failure cause when the run failed, e.g. `dispatch_lost` (#572). */
  errorCode?: string | null;
  // #571 completion fields, read from the run result (#583). Always present in the route's
  // answer; optional only so client-side placeholders need not repeat them.
  /** Which identity provenance the research trusted: `self_declared`, `agent_verified`, `inferred` or `unknown`. */
  identityProvenanceUsed?: string | null;
  /** Name variants the research recorded as aliases. */
  aliasesAdded?: string[];
  /** LinkedIn profile sections the agent read, e.g. `linkedin_experience`. */
  profileSectionsInspected?: string[];
  /** Experience rows the agent wrote or updated; null when the run did not report it. */
  experiencesUpserted?: number | null;
  /** What came of the search for a business email (#385); null when the run recorded none. */
  emailDiscovery?: ContactEmailDiscovery | null;
};

const IDLE_STATE: ContactWebResearchState = {
  status: "idle",
  workflowRunId: null,
  lastRunAt: null,
  fieldsUpdated: [],
  unresolvedFields: [],
  identityLinked: false,
  visitedUrls: [],
  blockedUrls: [],
  ambiguous: false,
  serpCandidates: [],
  message: null,
  errorCode: null,
  identityProvenanceUsed: null,
  aliasesAdded: [],
  profileSectionsInspected: [],
  experiencesUpserted: null,
  emailDiscovery: null,
};

/**
 * An email address in the list of missing fields doesn't by itself make the run partial (#385). These
 * spellings count, also with `_` or `-` for a space and with a remark in brackets at the end.
 */
const EMAIL_FIELD = /^(?:(?:business|work|published|public|contact|primary) )?e ?mails?(?: address(?:es)?)?$/;

function isEmailField(field: string): boolean {
  return EMAIL_FIELD.test(field.replace(/\([^()]*\)\s*$/, "").replace(/[\s_-]+/g, " ").trim().toLowerCase());
}

function parseObject(value: string | null): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value ?? "{}");
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function parseSerpCandidates(
  value: unknown,
): ContactWebResearchState["serpCandidates"] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((candidate) => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return [];
    const row = candidate as Record<string, unknown>;
    if (typeof row.url !== "string" || typeof row.totalScore !== "number") return [];
    return [{
      url: row.url,
      totalScore: row.totalScore,
      reason: typeof row.reason === "string" ? row.reason : "",
    }];
  });
}

export function getContactWebResearchState(contactId: string): ContactWebResearchState {
  const template = getSystemTemplateByName(CONTACT_WEB_RESEARCH_TEMPLATE_NAME);
  if (!template) return { ...IDLE_STATE };

  const run = listWorkflowRuns({ templateId: template.id, pageSize: 100 }).data.find(
    (candidate) => parseObject(candidate.config).contactId === contactId,
  );
  if (!run) return { ...IDLE_STATE };

  const result = parseObject(run.result);
  const unresolvedFields = stringArray(result.unresolvedFields);
  const errors = stringArray(result.errors).length > 0 || hasStoredErrors(run.errors);
  let status: ContactWebResearchState["status"];
  if (run.status === "pending" || run.status === "running" || run.status === "paused") {
    status = "pending";
  } else if (run.status === "failed" || run.status === "cancelled") {
    status = "failed";
  } else if (
    result.partial === true ||
    result.ambiguous === true ||
    errors ||
    unresolvedFields.some((field) => !isEmailField(field))
  ) {
    status = "partial";
  } else {
    status = "succeeded";
  }

  return {
    status,
    workflowRunId: run.id,
    lastRunAt: run.completedAt ?? run.startedAt ?? run.createdAt,
    fieldsUpdated: stringArray(result.fieldsUpdated),
    unresolvedFields,
    identityLinked: result.identityLinked === true,
    visitedUrls: stringArray(result.visitedUrls),
    blockedUrls: stringArray(result.blockedUrls),
    ambiguous: result.ambiguous === true,
    serpCandidates: parseSerpCandidates(result.serpCandidates),
    message: typeof result.message === "string" ? result.message : null,
    ...(run.errors?.includes(`"${PRIVATE_SEARCH_ERROR}"`) ? { hasPrivateSearch: true } : {}),
    ...(isWaitingRun(run) ? { waiting: true } : {}),
    errorCode:
      status === "failed" && typeof result.errorCode === "string" ? result.errorCode : null,
    identityProvenanceUsed:
      typeof result.identityProvenanceUsed === "string" ? result.identityProvenanceUsed : null,
    aliasesAdded: stringArray(result.aliasesAdded),
    profileSectionsInspected: stringArray(result.profileSectionsInspected),
    experiencesUpserted:
      typeof result.experiencesUpserted === "number" && Number.isFinite(result.experiencesUpserted)
        ? result.experiencesUpserted
        : null,
    emailDiscovery: readContactEmailDiscovery(result),
  };
}

export { shouldRunWebResearch } from "@/lib/contacts/web-research-router";
