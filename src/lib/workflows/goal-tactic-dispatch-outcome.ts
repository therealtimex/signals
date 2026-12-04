/**
 * What a goal-tactic dispatch leaves behind when its run ends failed (#623).
 *
 * `dispatchGoalTactic` creates a high-priority agent task and moves the contact's relationship goal
 * to `in_progress` before the run starts. When the run then ends failed (the agent reports it
 * failed or refused, the watchdog times it out or loses it, or RealTimeX refuses the handoff):
 *
 * - the task, if still open (`todo` or `in_progress`), becomes `blocked`, and its description
 *   gets the run id and the reason. Tasks have no cancelled status, and `blocked` keeps the record
 *   of what was tried, and why it stopped, on the contact page and the Tasks list;
 * - the goal goes back to the goal and status it had before the dispatch (none, or not started),
 *   but only while it is exactly as the dispatch set it: same goal, `in_progress`, and the same
 *   `relationshipGoalUpdatedAt`. A goal the run or anyone else moved since is left alone.
 *
 * The record lives in the run's config under a `_` key, which the agent brief never shows;
 * `runTemplateViaRtx` writes it only from its own typed input, never from caller config.
 */

import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { contacts } from "@/lib/db/schema";
import { getTaskById, updateTask } from "@/lib/db/queries/tasks";
import type { WorkflowRun } from "@/lib/db/types";
import {
  RELATIONSHIP_GOAL_ENUM,
  RELATIONSHIP_GOAL_STATUS_ENUM,
  type RelationshipGoal,
  type RelationshipGoalStatus,
} from "@/lib/relationship-goals";

export const GOAL_TACTIC_DISPATCH_CONFIG_KEY = "_goalTacticDispatch" as const;

export type GoalTacticDispatchRecord = {
  contactId: string;
  taskId: string;
  goal: RelationshipGoal;
  /** True when this dispatch moved the goal to `in_progress`; the prior values are then restored. */
  goalSet: boolean;
  priorGoal: RelationshipGoal | null;
  priorStatus: RelationshipGoalStatus | null;
  /** `relationshipGoalUpdatedAt` the dispatch wrote; a different value means someone moved it since. */
  goalUpdatedAt: number | null;
};

export type GoalTacticDispatchSettlement = {
  task: "blocked" | "unchanged";
  goal: "reverted" | "unchanged";
};

function isGoal(value: unknown): value is RelationshipGoal {
  return typeof value === "string" && (RELATIONSHIP_GOAL_ENUM as readonly string[]).includes(value);
}

function isGoalStatus(value: unknown): value is RelationshipGoalStatus {
  return typeof value === "string" && (RELATIONSHIP_GOAL_STATUS_ENUM as readonly string[]).includes(value);
}

function parseConfig(config: string | null | undefined): Record<string, unknown> {
  if (!config) return {};
  try {
    const parsed: unknown = JSON.parse(config);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function readGoalTacticDispatchRecord(
  config: string | null | undefined,
): GoalTacticDispatchRecord | null {
  const raw = parseConfig(config)[GOAL_TACTIC_DISPATCH_CONFIG_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.contactId !== "string" || typeof record.taskId !== "string") return null;
  if (!isGoal(record.goal)) return null;
  return {
    contactId: record.contactId,
    taskId: record.taskId,
    goal: record.goal,
    goalSet: record.goalSet === true,
    priorGoal: isGoal(record.priorGoal) ? record.priorGoal : null,
    priorStatus: isGoalStatus(record.priorStatus) ? record.priorStatus : null,
    goalUpdatedAt: typeof record.goalUpdatedAt === "number" ? record.goalUpdatedAt : null,
  };
}

/** The last error the run recorded, else its result summary. */
function failureReason(run: Pick<WorkflowRun, "errors" | "result">): string | null {
  try {
    const errors: unknown = JSON.parse(run.errors ?? "[]");
    if (Array.isArray(errors)) {
      const last = [...errors].reverse().find((e): e is string => typeof e === "string" && e.trim() !== "");
      if (last) return last.trim();
    }
  } catch {
    // fall through to the summary
  }
  const summary = parseConfig(run.result).summary;
  return typeof summary === "string" && summary.trim() !== "" ? summary.trim() : null;
}

/**
 * Block the task and revert the goal a failed goal-tactic dispatch run left behind. Returns null for
 * a run that is not failed or carries no dispatch record. Safe to call twice: the second call finds
 * the task blocked and the goal moved, and changes nothing.
 *
 * It never throws: its callers (`complete_workflow_run`, the watchdog) have already failed the run
 * and still owe its teardown, which an error here must not skip.
 */
export function settleFailedGoalTacticDispatch(
  run: Pick<WorkflowRun, "id" | "status" | "config" | "errors" | "result"> | null | undefined,
): GoalTacticDispatchSettlement | null {
  if (!run || run.status !== "failed") return null;
  const record = readGoalTacticDispatchRecord(run.config);
  if (!record) return null;
  try {
    return settleGoalTacticDispatchFailure(record, { runId: run.id, reason: failureReason(run) });
  } catch (error) {
    console.warn(`[goal-tactic-dispatch] could not settle failed run ${run.id}:`, error);
    return null;
  }
}

/**
 * The same for a dispatch whose handoff failed before any run reported back: `runTemplateViaRtx`
 * returned `success: false`, with or without a run id.
 */
export function settleGoalTacticDispatchFailure(
  record: GoalTacticDispatchRecord,
  failure: { runId: string | null; reason: string | null },
): GoalTacticDispatchSettlement {
  let taskOutcome: GoalTacticDispatchSettlement["task"] = "unchanged";
  const task = getTaskById(record.taskId);
  if (task && task.relatedContactId === record.contactId && (task.status === "todo" || task.status === "in_progress")) {
    const reason = failure.reason?.trim() || "no reason was recorded";
    const subject = failure.runId ? `the dispatch run ${failure.runId}` : "the dispatch";
    const note = `Blocked: ${subject} ended failed, so this tactic was not carried out. Reason: ${reason}`;
    updateTask(task.id, {
      status: "blocked",
      description: task.description ? `${task.description}\n\n${note}` : note,
    });
    taskOutcome = "blocked";
  }

  let goalOutcome: GoalTacticDispatchSettlement["goal"] = "unchanged";
  if (record.goalSet && record.goalUpdatedAt !== null) {
    const now = Math.floor(Date.now() / 1000);
    const reverted = db
      .update(contacts)
      .set({
        relationshipGoal: record.priorGoal,
        relationshipGoalStatus: record.priorStatus,
        relationshipGoalUpdatedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(contacts.id, record.contactId),
          eq(contacts.relationshipGoal, record.goal),
          eq(contacts.relationshipGoalStatus, "in_progress"),
          eq(contacts.relationshipGoalUpdatedAt, record.goalUpdatedAt),
        ),
      )
      .run();
    if (reverted.changes > 0) goalOutcome = "reverted";
  }

  return { task: taskOutcome, goal: goalOutcome };
}
