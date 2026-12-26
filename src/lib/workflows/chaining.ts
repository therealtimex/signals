import { createHash } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { workflowRuns, workflowTemplates } from "@/lib/db/schema";
import { createWorkflowRun } from "@/lib/db/queries/workflows";
import type { WorkflowRun, WorkflowTemplate } from "@/lib/db/types";
import { parseTemplateConfig } from "@/lib/workflows/template-config";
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
   * The follow-ons that a run is set up to start when it ends (#812): each action starts one run,
   * however often the end is reported. Without it, every call starts new runs.
   */
  atRunEnd?: boolean;
}

/** Contacts of the parent run that a follow-on from an earlier report doesn't know. */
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
  /** Those of `childRunIds` that an earlier report of the run's end had started. */
  existingChildRunIds?: string[];
  contactsNotPassedOn?: ContactsNotPassedOn[];
  reason?: string;
}

/** Who made a child run; kept in its `cascadeConfig`. Runs from before #812 have none. */
const STARTED_BY_KEY = "startedBy";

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

function findRunEndFollowOn(
  parentRunId: string,
  action: FollowOnActionType,
  templateId: string | undefined,
): WorkflowRun | undefined {
  const own = db.select().from(workflowRuns)
    .where(eq(workflowRuns.id, runEndFollowOnId(parentRunId, action))).get();
  if (own || !templateId) return own;
  // An older version started it and gave it any id: Signals may have been updated between two reports.
  return db.select().from(workflowRuns)
    .where(and(eq(workflowRuns.parentWorkflowId, parentRunId), eq(workflowRuns.templateId, templateId)))
    .orderBy(asc(workflowRuns.createdAt))
    .all()
    .find((run) => {
      const cascade = readCascadeRecord(run);
      return Object.keys(cascade).length > 0 && cascade[STARTED_BY_KEY] === undefined;
    });
}

function contactsUnknownTo(child: WorkflowRun, contactIds: string[]): string[] {
  const passedOn = readCascadeRecord(child).targetContactIds;
  if (!Array.isArray(passedOn)) return [];
  const known = new Set<unknown>(passedOn);
  return contactIds.filter((id) => !known.has(id));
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
  const contactsNotPassedOn: ContactsNotPassedOn[] = [];
  const targetTemplateNames: string[] = [];

  for (const action of input.atRunEnd ? new Set(actionsToExecute) : actionsToExecute) {
    const targetTemplate = resolveFollowOnTemplate(action);
    const existing = input.atRunEnd
      ? findRunEndFollowOn(parentRun.id, action, targetTemplate?.id)
      : undefined;
    if (existing) {
      childRunIds.push(existing.id);
      existingChildRunIds.push(existing.id);
      if (targetTemplate) targetTemplateNames.push(targetTemplate.name);
      const contactIds = contactsUnknownTo(existing, input.createdContactIds);
      if (contactIds.length > 0) {
        contactsNotPassedOn.push({ followOnAction: action, childRunId: existing.id, contactIds });
      }
      continue;
    }
    if (!targetTemplate) continue;

    const templateConfig = JSON.parse(targetTemplate.config ?? "{}") as Record<string, unknown>;
    const childConfig = {
      ...templateConfig,
      parentWorkflowId: parentRun.id,
      targetContactIds: input.createdContactIds,
      [CASCADE_CONFIG_KEY]: {
        ...buildWorkflowCascadeConfig({
          followOnActions: [], // Prevent uncontrolled recursive fan-out on child
          currentDepth: currentDepth + 1,
          maxCascadeDepth,
          targetContactIds: input.createdContactIds,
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

  if (childRunIds.length === 0) {
    return {
      triggered: false,
      followOnActions: actionsToExecute,
      reason: "Could not resolve templates for specified actions",
    };
  }

  return {
    triggered: true,
    childRunIds,
    childRunId: childRunIds[0],
    targetTemplateNames,
    targetTemplateName: targetTemplateNames[0],
    followOnActions: actionsToExecute,
    followOnAction: actionsToExecute[0],
    ...(existingChildRunIds.length > 0 ? { existingChildRunIds } : {}),
    ...(contactsNotPassedOn.length > 0 ? { contactsNotPassedOn } : {}),
  };
}
