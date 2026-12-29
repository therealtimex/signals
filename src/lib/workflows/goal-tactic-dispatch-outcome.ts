/**
 * Settle a failed goal-tactic dispatch or an explicitly reported writing refusal with no draft (#623).
 *
 * `dispatchGoalTactic` creates a high-priority agent task and moves the contact's relationship goal
 * to `in_progress`, where needed, before the run starts. Settlement applies to persisted failed
 * runs, failures to start, and completed runs with `result.writingOutcome: refused_no_draft`:
 *
 * - the task, if still open (`todo` or `in_progress`), becomes `blocked`, and its description
 *   gets the run id when available and the reason (or says none was recorded). `blocked` keeps the record
 *   of what was tried, and why it stopped, on the contact page and the Tasks list;
 * - the goal goes back to the goal and status it had before the dispatch (none, or not started),
 *   but only while it is exactly as the dispatch set it: same goal, `in_progress`, and the same
 *   `relationshipGoalUpdatedAt`. `updateContact` moves that stamp only when the goal or status
 *   changes, so the run's own same-value write (the nurture brief's N7d re-sends `in_progress`)
 *   keeps the restore (#623, second fix). The comparison uses a timestamp with one-second
 *   resolution; a later write that returns the goal to the same goal and in-progress status within
 *   that second can still be reverted.
 *
 * The record lives in the run's config under a `_` key, which the agent brief never shows;
 * `runTemplateViaRtx` writes it only from its own typed input, never from caller config.
 */

import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { getWorkflowRun, nextStepIndex } from "@/lib/db/queries/workflows";
import { getTaskById } from "@/lib/db/queries/tasks";
import { AgentToolError } from "@/lib/agent-tools/types";
import { contacts, tasks, workflowSteps } from "@/lib/db/schema";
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

function refusedWithoutDraft(run: Pick<WorkflowRun, "status" | "result">) {
  return run.status === "completed" && parseConfig(run.result).writingOutcome === "refused_no_draft";
}

// Agent-reported steps receive generated IDs. Only server settlement writes this ID.
function settlementStepId(runId: string) {
  return `goal-tactic-settlement:${runId}`;
}

/** Serialize the run check with goal writes so settlement cannot land between them. */
export function withGoalWriteRun<T>(runId: string | undefined, write: () => T): T {
  if (!runId) return write();
  return db.transaction(() => {
    const run = getWorkflowRun(runId);
    if (!run) throw new AgentToolError("NOT_FOUND", `Workflow run not found: ${runId}`);
    const record = readGoalTacticDispatchRecord(run.config);
    const task = record && getTaskById(record.taskId);
    const blockedBySettlement = task?.status === "blocked" &&
      task.description?.includes(`Blocked: the dispatch run ${runId} ended `);
    const settlement = db.select({ id: workflowSteps.id }).from(workflowSteps)
      .where(eq(workflowSteps.id, settlementStepId(runId))).get();
    if (settlement || run.status === "failed" || refusedWithoutDraft(run) || blockedBySettlement) {
      throw new AgentToolError("CONFLICT", `Workflow run ${runId} has settled. Stop this run.`);
    }
    return write();
  }, { behavior: "immediate" });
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

/**
 * Move the contact's goal to `goal` `in_progress` for a dispatch, only while its goal and status are
 * still `expected` (#623 v3). Returns the `relationshipGoalUpdatedAt` it wrote, or null when the goal
 * changed since it was read and nothing was written.
 */
export function claimRelationshipGoalForDispatch(
  contactId: string,
  expected: { relationshipGoal: RelationshipGoal | null; relationshipGoalStatus: RelationshipGoalStatus | null },
  goal: RelationshipGoal,
): number | null {
  const now = Math.floor(Date.now() / 1000);
  const claimed = db
    .update(contacts)
    .set({ relationshipGoal: goal, relationshipGoalStatus: "in_progress", relationshipGoalUpdatedAt: now, updatedAt: now })
    .where(
      and(
        eq(contacts.id, contactId),
        expected.relationshipGoal === null
          ? isNull(contacts.relationshipGoal)
          : eq(contacts.relationshipGoal, expected.relationshipGoal),
        expected.relationshipGoalStatus === null
          ? isNull(contacts.relationshipGoalStatus)
          : eq(contacts.relationshipGoalStatus, expected.relationshipGoalStatus),
      ),
    )
    .run();
  return claimed.changes > 0 ? now : null;
}

export type DispatchTaskStatus = "in_progress" | "done";

/**
 * The agent's own write to its dispatch's task (#614): `update_task`.
 *
 * A run can change only the task its dispatch created (the record in the run's hidden config), and
 * only forward: `todo` → `in_progress`, or `todo`/`in_progress` → `done`. It runs under
 * `withGoalWriteRun`, so once settlement has blocked the task, or the run failed or reported a
 * refusal, the write is refused; and the update itself is conditional on the task still being open,
 * so a task already `done` or `blocked` is never reopened or flipped. A task no longer linked to the
 * dispatch's contact is refused. Repeating the same status is a no-op (`changed: false`), so a retry
 * is safe.
 */
export function updateGoalTacticDispatchTask(input: {
  runId: string;
  taskId: string;
  status: DispatchTaskStatus;
}) {
  return withGoalWriteRun(input.runId, () => {
    const run = getWorkflowRun(input.runId);
    const record = run ? readGoalTacticDispatchRecord(run.config) : null;
    if (!record || record.taskId !== input.taskId) {
      throw new AgentToolError(
        "VALIDATION_ERROR",
        `Task ${input.taskId} is not the task of workflow run ${input.runId}. A run can update only the task its goal-tactic dispatch created.`,
      );
    }
    const now = Math.floor(Date.now() / 1000);
    const from: ("todo" | "in_progress")[] = input.status === "done" ? ["todo", "in_progress"] : ["todo"];
    const result = db
      .update(tasks)
      .set({
        status: input.status,
        ...(input.status === "done" ? { completedAt: now } : {}),
        updatedAt: now,
      })
      .where(
        and(
          eq(tasks.id, record.taskId),
          eq(tasks.relatedContactId, record.contactId),
          inArray(tasks.status, from),
        ),
      )
      .run();
    const task = getTaskById(record.taskId);
    if (!task) throw new AgentToolError("NOT_FOUND", `Task not found: ${input.taskId}`);
    // Checked before the idempotent-retry branch: a task moved to another contact is no longer this
    // dispatch's task, even when it already has the requested status.
    if (task.relatedContactId !== record.contactId) {
      throw new AgentToolError(
        "CONFLICT",
        `Task ${task.id} is no longer linked to the dispatch's contact ${record.contactId}; a run cannot update it.`,
      );
    }
    if (result.changes === 0 && task.status !== input.status) {
      throw new AgentToolError(
        "CONFLICT",
        `Task ${task.id} is ${task.status}; a run cannot move it to ${input.status}.`,
      );
    }
    return { task, changed: result.changes > 0 };
  });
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
 * Block the open task and conditionally revert the goal of a failed or explicitly refused dispatch.
 * Returns null unless the persisted run is failed, or completed with the explicit refusal signal,
 * and carries a dispatch record. Safe to call twice: the second call finds
 * the task blocked and the goal moved, and changes nothing.
 *
 * It never throws: its callers (`complete_workflow_run`, the watchdog) have already saved the run
 * and still owe its teardown, which an error here must not skip.
 */
export function settleFailedGoalTacticDispatch(
  run: Pick<WorkflowRun, "id" | "status" | "config" | "errors" | "result"> | null | undefined,
): GoalTacticDispatchSettlement | null {
  if (!run) return null;
  const refused = refusedWithoutDraft(run);
  if (run.status !== "failed" && !refused) return null;
  const record = readGoalTacticDispatchRecord(run.config);
  if (!record) return null;
  try {
    return settleGoalTacticDispatchFailure(record, {
      runId: run.id,
      reason: failureReason(run),
      outcome: refused ? "refused" : "failed",
    });
  } catch (error) {
    console.warn(`[goal-tactic-dispatch] could not settle run ${run.id}:`, error);
    return null;
  }
}

/** `cancelled_at_work`: a person cancelled the run after it was handed to an agent. */
type DispatchEnd = "failed" | "refused" | "cancelled" | "cancelled_at_work";

/**
 * The same for a dispatch whose handoff failed before any run reported back: `runTemplateViaRtx`
 * returned `success: false`, with or without a run id.
 */
export function settleGoalTacticDispatchFailure(
  record: GoalTacticDispatchRecord,
  failure: { runId: string | null; reason: string | null; outcome?: DispatchEnd },
): GoalTacticDispatchSettlement {
  return db.transaction(() => {
    if (failure.runId && getWorkflowRun(failure.runId)) {
      db.insert(workflowSteps).values({
        id: settlementStepId(failure.runId),
        workflowRunId: failure.runId,
        stepIndex: nextStepIndex(failure.runId),
        stepType: "decision",
        status: "completed",
        tool: "settle_goal_tactic_dispatch",
        output: JSON.stringify({ outcome: failure.outcome ?? "failed", taskId: record.taskId }),
      }).onConflictDoNothing().run();
    }
    return settleTaskAndGoal(record, failure);
  }, { behavior: "immediate" });
}

function settleTaskAndGoal(
  record: GoalTacticDispatchRecord,
  failure: { runId: string | null; reason: string | null; outcome?: DispatchEnd },
): GoalTacticDispatchSettlement {
  // One conditional statement (#623 v3): the task changes only while it is still open and the
  // contact's, and the note is appended in the same write, so a task completed after any earlier
  // read is never set back to blocked.
  const reason = failure.reason?.trim() || "no reason was recorded";
  const subject = failure.runId ? `the dispatch run ${failure.runId}` : "the dispatch";
  const note = failure.outcome === "cancelled_at_work"
    ? `Blocked: ${subject} was cancelled after it was handed to an agent, so this tactic may have been carried out in part.`
    : `Blocked: ${subject} ended ${failure.outcome ?? "failed"}, so this tactic was not carried out. Reason: ${reason}`;
  const blocked = db
    .update(tasks)
    .set({
      status: "blocked",
      description: sql`CASE WHEN ${tasks.description} IS NULL OR ${tasks.description} = '' THEN ${note} ELSE ${tasks.description} || ${"\n\n" + note} END`,
      completedAt: null,
      updatedAt: Math.floor(Date.now() / 1000),
    })
    .where(
      and(
        eq(tasks.id, record.taskId),
        eq(tasks.relatedContactId, record.contactId),
        inArray(tasks.status, ["todo", "in_progress"]),
      ),
    )
    .run();
  const taskOutcome: GoalTacticDispatchSettlement["task"] = blocked.changes > 0 ? "blocked" : "unchanged";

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
