import { createHash } from "node:crypto";
import { and, asc, eq, gte, lte, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { workflowRuns, workflowTemplates } from "@/lib/db/schema";
import { createWorkflowRun } from "@/lib/db/queries/workflows";
import type { WorkflowRun, WorkflowTemplate } from "@/lib/db/types";
import { isWaitingRun, withoutContinuationRecords } from "@/lib/rtx/waiting-run-record";
import { parseTemplateConfig } from "@/lib/workflows/template-config";
import { PROFILE_PIPELINE_MAX_BATCH } from "@/lib/workflows/pipeline/types";
import type { WorkflowType } from "@/lib/workflows/types";
import {
  CASCADE_CONFIG_KEY,
  FOLLOW_ON_ACTION_OPTIONS,
  MAX_CASCADE_DEPTH_DEFAULT,
  buildWorkflowCascadeConfig,
  readWorkflowCascadeConfig,
  type FollowOnActionType,
  type WorkflowCascadeConfig,
} from "@/lib/workflows/cascade-types";

export * from "@/lib/workflows/cascade-types";

export function mapTemplateTypeToWorkflowType(templateType: string): WorkflowType {
  switch (templateType) {
    case "prospecting":
      return "search";
    case "enrichment":
      return "enrich";
    case "pruning":
      return "prune";
    default:
      return "agent";
  }
}

export function resolveFollowOnTemplate(action: FollowOnActionType): WorkflowTemplate | null {
  const option = FOLLOW_ON_ACTION_OPTIONS.find((opt) => opt.value === action);
  if (!option?.targetTemplateName) return null;

  return (
    db
      .select()
      .from(workflowTemplates)
      .where(eq(workflowTemplates.name, option.targetTemplateName))
      .get() ?? null
  );
}

export interface DispatchCascadeInput {
  parentRunId: string;
  createdContactIds: string[];
  overrideActions?: FollowOnActionType[];
  // Legacy single action alias
  overrideAction?: FollowOnActionType;
  /**
   * The follow-ons that a run is set up to start when it ends (#812): each action starts at most one
   * run, however often the end is reported. Without it, every call starts new runs.
   */
  atRunEnd?: boolean;
}

/**
 * Contacts that a follow-on didn't get: an earlier report started it without them, there are more than
 * one run takes, or the run certainly failed at its start.
 */
export interface ContactsNotPassedOn {
  followOnAction: FollowOnActionType;
  childRunId: string;
  contactIds: string[];
}

export interface DispatchCascadeResult {
  triggered: boolean;
  childRunIds?: string[];
  childRunId?: string;
  targetTemplateNames?: string[];
  targetTemplateName?: string;
  followOnActions: FollowOnActionType[];
  followOnAction?: FollowOnActionType;
  /** Those of `childRunIds` that were there already. */
  existingChildRunIds?: string[];
  /** The state of each of `childRunIds` once this report has started what was left to start. */
  childRuns?: Array<{
    runId: string;
    status: string;
    startedNow: boolean;
    /** Signals normally starts this run by itself when the agent of its workflow is done (#556). */
    waiting?: { behindRunId: string | null };
  }>;
  contactsNotPassedOn?: ContactsNotPassedOn[];
  reason?: string;
}

/** Who made a child run; kept in its `cascadeConfig`. Runs from before #812 have none. */
const STARTED_BY_KEY = "startedBy";

/** In the same place: the run failed at its start, and certainly nobody works with its contacts. */
const START_FAILED_KEY = "startFailed";

/** Whoever cancelled a run didn't ask for what comes after it. */
export const PARENT_RUN_CANCELLED = "The run was cancelled, so no follow-on run was started.";

/** The `config` of a follow-on run whose start failed. Any other run keeps its own. */
export function withFailedStart(config: string | null): string | null {
  const parsed = parseTemplateConfig(config);
  if (!parsed[CASCADE_CONFIG_KEY]) return config;
  return JSON.stringify({
    ...parsed,
    [CASCADE_CONFIG_KEY]: { ...(parsed[CASCADE_CONFIG_KEY] as object | undefined), [START_FAILED_KEY]: true },
  });
}

/**
 * The id of the run that a parent's end starts for an action. It depends on nothing else, so the
 * primary key allows no second one.
 */
function runEndFollowOnId(parentRunId: string, action: FollowOnActionType): string {
  return createHash("sha256").update(`follow-on:${parentRunId}:${action}`).digest("base64url").slice(0, 21);
}

function readCascadeRecord(run: WorkflowRun): Record<string, unknown> {
  return parseTemplateConfig(JSON.stringify(parseTemplateConfig(run.config)[CASCADE_CONFIG_KEY] ?? {}));
}

/** Its own report normally starts a run within this time, so a younger one isn't left behind. */
const STORED_START_AFTER_S = 2 * 60;
/** An older one stays: nobody expects it any more, and it can come from a time without RealTimeX. */
const STORED_START_BEFORE_S = 24 * 60 * 60;

/** Made at the end of a run, and still young enough to be started from there. */
export function isRecentRunEndFollowOn(run: WorkflowRun, nowMs = Date.now()): boolean {
  return readCascadeRecord(run)[STARTED_BY_KEY] === "run_end" &&
    run.createdAt >= Math.floor(nowMs / 1000) - STORED_START_BEFORE_S;
}

/**
 * Follow-on runs that the end of a run stored and that nothing started, for example because Signals
 * stopped in between. Whoever starts one goes through `launchFollowOnOnce`.
 */
export function listStoredRunEndFollowOns(nowMs = Date.now()): string[] {
  const nowS = Math.floor(nowMs / 1000);
  return db.select().from(workflowRuns)
    .where(and(
      eq(workflowRuns.status, "pending"),
      gte(workflowRuns.createdAt, nowS - STORED_START_BEFORE_S),
      lte(workflowRuns.createdAt, nowS - STORED_START_AFTER_S),
      sql`json_valid(${workflowRuns.config})`,
      sql`json_extract(${workflowRuns.config}, ${`$.${CASCADE_CONFIG_KEY}.${STARTED_BY_KEY}`}) = 'run_end'`,
    ))
    .orderBy(asc(workflowRuns.createdAt))
    .all()
    .flatMap((run) => (isWaitingRun(run) ? [] : [run.id]));
}

/** The profile pipeline works on the contacts it is given and can do nothing without them. */
const needsContacts = (action: FollowOnActionType) => action === "profile_pipeline";

/** A run of the pipeline drops what is over its limit, so it gets no more, and the rest is named. */
const contactsForOneRun = (action: FollowOnActionType, contactIds: string[]) =>
  needsContacts(action) ? contactIds.slice(0, PROFILE_PIPELINE_MAX_BATCH) : contactIds;

function contactsPassedTo(run: WorkflowRun): string[] {
  const contactIds = readCascadeRecord(run).targetContactIds;
  return Array.isArray(contactIds) ? contactIds.filter((id): id is string => typeof id === "string") : [];
}

function findRunEndFollowOn(
  parentRunId: string,
  action: FollowOnActionType,
  templateId: string | undefined,
): WorkflowRun | undefined {
  const own = db.select().from(workflowRuns)
    .where(eq(workflowRuns.id, runEndFollowOnId(parentRunId, action))).get();
  if (own || !templateId) return own;
  // An older version made it and gave it any id: Signals may have been updated between two reports.
  // One that an agent had dispatched itself looks the same there, and counts as well.
  return db.select().from(workflowRuns)
    .where(and(eq(workflowRuns.parentWorkflowId, parentRunId), eq(workflowRuns.templateId, templateId)))
    .orderBy(asc(workflowRuns.createdAt))
    .all()
    .find((run) => {
      const cascade = readCascadeRecord(run);
      if (Object.keys(cascade).length === 0 || cascade[STARTED_BY_KEY] !== undefined) return false;
      // Such a run could only fail, so it doesn't stand for the one that has contacts.
      return !needsContacts(action) || contactsPassedTo(run).length > 0;
    });
}

/** Contacts that neither this run got nor another one that the same parent started from its template. */
function contactsUnknownTo(child: WorkflowRun, contactIds: string[]): string[] {
  if (!Array.isArray(readCascadeRecord(child).targetContactIds)) return [];
  const siblings = child.parentWorkflowId && child.templateId
    ? db.select().from(workflowRuns)
        .where(and(eq(workflowRuns.parentWorkflowId, child.parentWorkflowId), eq(workflowRuns.templateId, child.templateId)))
        .all()
    : [];
  return contactsMissingFrom([child, ...siblings], contactIds);
}

function contactsMissingFrom(runs: WorkflowRun[], contactIds: string[]): string[] {
  const known = new Set<string>();
  for (const run of runs) {
    if (run.status === "failed" && readCascadeRecord(run)[START_FAILED_KEY] === true) continue;
    for (const id of contactsPassedTo(run)) known.add(id);
  }
  return contactIds.filter((id) => !known.has(id));
}

/**
 * Name the contacts that the follow-on runs of an answer don't have. Once more after their start,
 * because a run that fails there has nobody.
 */
export function nameContactsNotPassedOn(
  result: DispatchCascadeResult,
  contactIds: string[],
): DispatchCascadeResult {
  const all = [...new Set(contactIds)];
  const contactsNotPassedOn = (result.childRunIds ?? []).flatMap((childRunId): ContactsNotPassedOn[] => {
    const child = db.select().from(workflowRuns).where(eq(workflowRuns.id, childRunId)).get();
    const template = child?.templateId
      ? db.select().from(workflowTemplates).where(eq(workflowTemplates.id, child.templateId)).get()
      : undefined;
    const action = FOLLOW_ON_ACTION_OPTIONS.find(({ value, targetTemplateName }) =>
      // By its id too, because somebody can have renamed the workflow since.
      (template && targetTemplateName === template.name) ||
      (child?.parentWorkflowId && runEndFollowOnId(child.parentWorkflowId, value) === child.id))?.value;
    if (!child || !action) return [];
    // At the end of a run, an agent may have started a run for some of the rest before. An agent that
    // dispatches a run itself hears only about that one.
    const rest = readCascadeRecord(child)[STARTED_BY_KEY] === "dispatch"
      ? contactsMissingFrom([child], all)
      : contactsUnknownTo(child, all);
    return rest.length > 0 ? [{ followOnAction: action, childRunId, contactIds: rest }] : [];
  });
  const { contactsNotPassedOn: _before, ...others } = result;
  return contactsNotPassedOn.length > 0 ? { ...others, contactsNotPassedOn } : others;
}

/**
 * Executes a deterministic or agentic workflow cascade upon parent workflow completion.
 * Supports multiple follow-on workflows simultaneously.
 */
export function dispatchWorkflowCascade(input: DispatchCascadeInput): DispatchCascadeResult {
  const parentRun = db
    .select()
    .from(workflowRuns)
    .where(eq(workflowRuns.id, input.parentRunId))
    .get();

  if (!parentRun) {
    return { triggered: false, followOnActions: [], reason: "Parent workflow run not found" };
  }
  if (parentRun.status === "cancelled") {
    return { triggered: false, followOnActions: [], reason: PARENT_RUN_CANCELLED };
  }

  const rawParentConfig = JSON.parse(parentRun.config ?? "{}") as Record<string, unknown>;
  const cascadeConfig = readWorkflowCascadeConfig(rawParentConfig);
  const actionsToExecute = input.overrideActions ?? (input.overrideAction ? [input.overrideAction] : cascadeConfig.followOnActions);

  if (actionsToExecute.length === 0) {
    return { triggered: false, followOnActions: [], reason: "No follow-on action configured" };
  }

  const currentDepth = cascadeConfig.currentDepth ?? 0;
  const maxCascadeDepth = cascadeConfig.maxCascadeDepth ?? MAX_CASCADE_DEPTH_DEFAULT;

  if (currentDepth >= maxCascadeDepth) {
    return {
      triggered: false,
      followOnActions: actionsToExecute,
      reason: `Max cascade depth (${maxCascadeDepth}) reached`,
    };
  }

  if (actionsToExecute.includes("agentic_router")) {
    return {
      triggered: true,
      followOnActions: actionsToExecute,
      followOnAction: "agentic_router",
      reason: "Routed to agentic webhook orchestrator",
    };
  }

  const childRunIds: string[] = [];
  const existingChildRunIds: string[] = [];
  const targetTemplateNames: string[] = [];
  const leftOut: FollowOnActionType[] = [];
  const createdContactIds = [...new Set(input.createdContactIds)];

  for (const action of input.atRunEnd ? new Set(actionsToExecute) : actionsToExecute) {
    const targetTemplate = resolveFollowOnTemplate(action);
    const existing = input.atRunEnd
      ? findRunEndFollowOn(parentRun.id, action, targetTemplate?.id)
      : undefined;
    if (existing) {
      childRunIds.push(existing.id);
      existingChildRunIds.push(existing.id);
      if (targetTemplate) targetTemplateNames.push(targetTemplate.name);
      continue;
    }
    if (!targetTemplate) continue;
    if (needsContacts(action) && createdContactIds.length === 0) {
      leftOut.push(action);
      continue;
    }

    const passedOn = contactsForOneRun(action, createdContactIds);
    const templateConfig = JSON.parse(targetTemplate.config ?? "{}") as Record<string, unknown>;
    const childConfig = {
      ...withoutContinuationRecords(templateConfig),
      parentWorkflowId: parentRun.id,
      targetContactIds: passedOn,
      [CASCADE_CONFIG_KEY]: {
        ...buildWorkflowCascadeConfig({
          followOnActions: [], // Prevent uncontrolled recursive fan-out on child
          currentDepth: currentDepth + 1,
          maxCascadeDepth,
          targetContactIds: passedOn,
        }),
        [STARTED_BY_KEY]: input.atRunEnd ? "run_end" : "dispatch",
      },
    };

    const childRun = createWorkflowRun({
      ...(input.atRunEnd ? { id: runEndFollowOnId(parentRun.id, action) } : {}),
      templateId: targetTemplate.id,
      workflowType: mapTemplateTypeToWorkflowType(targetTemplate.templateType),
      status: "pending",
      trigger: "template",
      parentWorkflowId: parentRun.id,
      config: JSON.stringify(childConfig),
    });

    childRunIds.push(childRun.id);
    targetTemplateNames.push(targetTemplate.name);
  }

  const reason = leftOut.length > 0
    ? `No run was created for ${leftOut.join(", ")}, because there is no contact to pass on.`
    : undefined;
  if (childRunIds.length === 0) {
    return {
      triggered: false,
      followOnActions: actionsToExecute,
      reason: reason ?? "Could not resolve templates for specified actions",
    };
  }

  return nameContactsNotPassedOn({
    triggered: true,
    childRunIds,
    childRunId: childRunIds[0],
    targetTemplateNames,
    targetTemplateName: targetTemplateNames[0],
    followOnActions: actionsToExecute,
    followOnAction: actionsToExecute[0],
    ...(existingChildRunIds.length > 0 ? { existingChildRunIds } : {}),
    ...(reason ? { reason } : {}),
  }, createdContactIds);
}
