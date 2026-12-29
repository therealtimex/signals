/**
 * Which runs can be continued (#850), and the one run that continues each.
 *
 * The workflows are listed by name: their agents read and store, and send no messages. The id of the new
 * run follows from the earlier one, so its row can be there only once.
 */
import { createHash } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { isContactArchived } from "@/lib/db/contact-archive";
import { getContactById } from "@/lib/db/queries/contacts";
import { getOrgById } from "@/lib/db/queries/orgs";
import { getTemplate } from "@/lib/db/queries/workflow-templates";
import { createWorkflowRun, getWorkflowRun, listEarlierRuns } from "@/lib/db/queries/workflows";
import { workflowRuns } from "@/lib/db/schema";
import {
  COMPANY_PROFILE_ENRICHMENT_TEMPLATE_NAME,
  COMPANY_SIGNAL_SCAN_TEMPLATE_NAME,
  CONTACT_WEB_RESEARCH_TEMPLATE_NAME,
  DEDUPE_MERGE_ORGS_TEMPLATE_NAME,
  SEED_TEMPLATES,
} from "@/lib/db/seed-templates";
import type { WorkflowRun, WorkflowTemplate } from "@/lib/db/types";
import {
  CONTINUES_CONFIG_KEY,
  RUN_START_CONFIG_KEY,
  WAITING_RUN_CONFIG_KEY,
  isWaitingRun,
  readContinuedRunId,
  readRunStart,
  readWaitingRunRecord,
} from "@/lib/rtx/waiting-run-record";
import { parseWorkflowRunConfig } from "@/lib/rtx/workflow-terminal-lifecycle";
import { mergedIntoOrgId } from "@/lib/orgs/tombstone";
import { readWorkflowCascadeConfig } from "@/lib/workflows/cascade-types";
import { listBirthAttributedContactIds } from "@/lib/workflows/run-cohort";
import { mergeRunConfig } from "@/lib/workflows/template-brief";
import { LIMIT_CONFIG_KEYS, parseTemplateConfig } from "@/lib/workflows/template-config";

/**
 * The number a run was started with that holds for it and the runs that continue it, together. Signals
 * counts new contacts itself. Contacts done are what the agent reported, and groups only the agent knows.
 */
export type RunLimit = {
  read: (config: Record<string, unknown>) => unknown;
  of: string;
  counts: "created" | "contacts" | "groups";
};

const newContacts: RunLimit = { read: (config) => config.maxResults, of: "new contacts", counts: "created" };
const contactsDone: RunLimit = { read: (config) => config.maxContacts, of: "contacts", counts: "contacts" };

/** With the limit of each; null for one that works on a single contact or company. */
export const CONTINUABLE_WORKFLOWS: ReadonlyMap<string, RunLimit | null> = new Map([
  [CONTACT_WEB_RESEARCH_TEMPLATE_NAME, null],
  [COMPANY_PROFILE_ENRICHMENT_TEMPLATE_NAME, null],
  [COMPANY_SIGNAL_SCAN_TEMPLATE_NAME, null],
  ["Top AI Influencers", newContacts],
  ["Fintech Leaders", newContacts],
  ["Developer Advocates", newContacts],
  ["Enrich Low-Score Contacts", contactsDone],
  ["Fill Email Gaps", contactsDone],
  ["Prune Inactive Contacts", contactsDone],
  ["Prune by Company", contactsDone],
  ["Deduplicate & Merge Contacts", { read: (config) => config.limit, of: "groups of duplicates", counts: "groups" }],
  [DEDUPE_MERGE_ORGS_TEMPLATE_NAME, {
    read: (config) => (config.orgDedupe as { limit?: unknown } | undefined)?.limit,
    of: "groups of duplicates", counts: "groups",
  }],
]);

/** One of the workflows above, with the instructions it came with, and no run that follows on its end. */
export function canKindBeContinued(template: WorkflowTemplate, config: Record<string, unknown>): boolean {
  return (
    template.isSystem === 1 &&
    CONTINUABLE_WORKFLOWS.has(template.name) &&
    SEED_TEMPLATES.some(({ name, systemPrompt }) => name === template.name && systemPrompt === template.systemPrompt) &&
    readWorkflowCascadeConfig(config).followOnActions.length === 0
  );
}

/** Null without a limit. */
export function readMost(limit: RunLimit | null | undefined, config: Record<string, unknown>): number | null {
  const value = limit?.read(config);
  const most = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof most === "number" && Number.isFinite(most) && most >= 0 ? most : null;
}

export const listCreatedContactIds = (runs: WorkflowRun[]) => runs.flatMap(({ id }) => listBirthAttributedContactIds(id));

/**
 * Whether the same input still means the same: the kind can be continued, and each setting of the workflow
 * that the caller left to it is as the nearest of these runs had it. A run that an agent got has them all,
 * so one that is missing there wasn't set. The version of the seed is no setting.
 */
function isWorkflowAsBefore(template: WorkflowTemplate, sent: Record<string, unknown>, runs: WorkflowRun[]): boolean {
  if (!canKindBeContinued(template, mergeRunConfig(template, sent))) return false;
  const now = parseTemplateConfig(template.config);
  const shipped = SEED_TEMPLATES.find(({ name }) => name === template.name)?.config;
  const used = runs.map((run) => parseWorkflowRunConfig(run.config));
  return [...Object.keys({ ...shipped, ...now }), ...LIMIT_CONFIG_KEYS].every((key) => {
    if (key in sent || key === "_seedVersion") return true;
    const before = used.find((config) => key in config || typeof config.rtxThreadSlug === "string");
    return !before || JSON.stringify(before[key]) === JSON.stringify(now[key]);
  });
}

type Refusal = { reason: string; underWayRunId?: string };
export type LinkedRun = { id: string; end: string };
export type Continuation = {
  /** The run that this one continues, and the one that continues it. */
  earlier: LinkedRun | null;
  next: LinkedRun | null;
  /** Null when there is nothing to say: the run is open or complete, or was continued. */
  offer: { canContinue: true } | ({ canContinue: false } & Refusal) | null;
};

const OTHER_KIND = "This kind of run can't be continued. You can start it again.";
const NOTHING_TO_CONTINUE = "Only a run that failed, was cancelled or ended incomplete can be continued.";

export const CONTINUED_RUN_FINISHED =
  "An earlier run has finished after all, so Signals cancelled this one. No agent got it.";
export const WORKFLOW_CHANGED =
  "The workflow was changed while this run waited to continue another one, so Signals cancelled it. No agent got it.";

const isPartial = (run: WorkflowRun) => parseWorkflowRunConfig(run.result).partial === true;

const isComplete = (run: WorkflowRun) => run.status === "completed" && !isPartial(run);

/** How a run stands, to follow "it" or "which". */
export function describeRunEnd(run: WorkflowRun): string {
  if (run.status === "failed") return "has failed";
  if (run.status === "cancelled") return "was cancelled";
  if (run.status === "completed") return isPartial(run) ? "ended incomplete" : "has completed";
  return isWaitingRun(run) ? "waits for its turn" : "is under way";
}

const SUBJECTS = [["contactId", "contact"], ["orgId", "company"]] as const;

/** Why no run may work on this contact or company any more, as the first half of a sentence. */
function describeLostSubject(config: Record<string, unknown>): string | null {
  for (const [key, what] of SUBJECTS) {
    const id = config[key];
    if (typeof id !== "string") continue;
    const contact = key === "contactId" ? getContactById(id) : undefined;
    const org = key === "orgId" ? getOrgById(id) : undefined;
    if (contact?.isSelf) return "This contact is you";
    const isThere = (contact && !isContactArchived(contact.metadata)) || (org && !mergedIntoOrgId(org.metadata));
    if (!isThere) return `This ${what} was deleted, merged or archived`;
  }
  return null;
}

function readSubjectRefusal(run: WorkflowRun, config: Record<string, unknown>): Refusal | null {
  const lost = describeLostSubject(config);
  if (lost) return { reason: `${lost}, so the run can't be continued.` };
  for (const [key, what] of SUBJECTS) {
    const id = config[key];
    if (typeof id !== "string") continue;
    const underWay = db.select({ id: workflowRuns.id }).from(workflowRuns).where(and(
      eq(workflowRuns.templateId, run.templateId!),
      inArray(workflowRuns.status, ["pending", "running", "paused"]),
      sql`json_valid(${workflowRuns.config}) AND json_extract(${workflowRuns.config}, ${`$.${key}`}) = ${id}`,
    )).get();
    if (underWay) return { reason: `Another run works on this ${what} already.`, underWayRunId: underWay.id };
  }
  return null;
}

function readOffer(run: WorkflowRun): Continuation["offer"] {
  const endedEarly = run.status === "failed" || run.status === "cancelled" || (run.status === "completed" && isPartial(run));
  if (!endedEarly) return null;
  const earlier = listEarlierRuns(run.config);
  if (earlier.some(isComplete)) {
    return { canContinue: false, reason: "An earlier run has finished after all, so there is nothing left to continue." };
  }
  const start = readRunStart(run.config);
  const template = run.templateId ? getTemplate(run.templateId) : undefined;
  if (!start || !template || !isWorkflowAsBefore(template, start.config, [run, ...earlier])) {
    const hadAgent = typeof parseWorkflowRunConfig(run.config).rtxThreadSlug === "string" || readWaitingRunRecord(run.config) !== null;
    return start || hadAgent ? { canContinue: false, reason: OTHER_KIND } : null;
  }
  const refusal = readSubjectRefusal(run, start.config);
  if (refusal) return { canContinue: false, ...refusal };
  const limit = CONTINUABLE_WORKFLOWS.get(template.name);
  const most = limit?.counts === "created" ? readMost(limit, mergeRunConfig(template, start.config)) : null;
  return most !== null && listCreatedContactIds([run, ...earlier]).length >= most
    ? { canContinue: false, reason: "The limit of this run is used up." }
    : { canContinue: true };
}

const continuationId = (runId: string) =>
  createHash("sha256").update(`continue:${runId}`).digest("base64url").slice(0, 21);

const link = (run: WorkflowRun | undefined): LinkedRun | null => (run ? { id: run.id, end: describeRunEnd(run) } : null);

export function readContinuation(run: WorkflowRun): Continuation {
  const next = link(getWorkflowRun(continuationId(run.id)));
  const earlierId = readContinuedRunId(run.config);
  return { earlier: link(earlierId ? getWorkflowRun(earlierId) : undefined), next, offer: next ? null : readOffer(run) };
}

/**
 * Why a run that waits to continue another one isn't sent any more: an earlier one reported a complete end
 * after all, the contact or company is gone, or the workflow was changed. Null for every other run.
 */
export function readReasonNotToSend(run: WorkflowRun): string | null {
  const earlier = listEarlierRuns(run.config);
  if (earlier.length === 0) return null;
  if (earlier.some(isComplete)) return CONTINUED_RUN_FINISHED;
  const template = run.templateId ? getTemplate(run.templateId) : undefined;
  const sent = readRunStart(run.config)?.config ?? {};
  const lost = describeLostSubject(sent);
  if (lost) return `${lost}, so Signals cancelled this run. No agent got it.`;
  return template && !isWorkflowAsBefore(template, sent, earlier) ? WORKFLOW_CHANGED : null;
}

/**
 * Make the run that continues this one, or find it. The check and the new row are one step for the database.
 * The new run waits, so that a stop of Signals before the hand-over doesn't lose it (#556).
 */
export function createContinuation(runId: string): { runId: string; isNew: boolean } | Refusal {
  return db.transaction(() => {
    const id = continuationId(runId);
    if (getWorkflowRun(id)) return { runId: id, isNew: false };
    const earlier = getWorkflowRun(runId);
    const offer = earlier ? readOffer(earlier) : null;
    if (!earlier || !offer) return { reason: NOTHING_TO_CONTINUE };
    if (!offer.canContinue) return { reason: offer.reason, underWayRunId: offer.underWayRunId };
    const { config: sent } = readRunStart(earlier.config)!;
    createWorkflowRun({
      id,
      templateId: earlier.templateId,
      workflowType: earlier.workflowType,
      status: "pending",
      trigger: "template",
      config: JSON.stringify({
        // Whom it is about. Signals trusts what stands in this row, so the caller's other words come in with the start.
        contactId: sent.contactId,
        orgId: sent.orgId,
        [RUN_START_CONFIG_KEY]: { config: sent },
        [CONTINUES_CONFIG_KEY]: { runId },
        [WAITING_RUN_CONFIG_KEY]: { since: Date.now(), behindRunId: null, start: { config: sent } },
      }),
    });
    return { runId: id, isNew: true };
  }, { behavior: "immediate" });
}
