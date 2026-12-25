import type { WorkflowRun } from "@/lib/db/types";

export type WorkflowRunStatus = WorkflowRun["status"];

export const WORKFLOW_RUN_STATUSES: readonly WorkflowRunStatus[] = [
  "pending",
  "running",
  "paused",
  "completed",
  "failed",
  "cancelled",
];

/**
 * The status changes a workflow run may make, built from every writer in the code:
 *
 * - pending: launched (running), failed by the dispatch watchdog or a cascade launch error, or
 *   completed by an agent that reports before the launcher marks it running.
 * - running and paused: any outcome. A pipeline run that a person stops becomes cancelled (#183).
 *   Nothing writes paused today; it is kept open so a later pause needs no change here.
 * - failed → completed: `complete_workflow_run` lets the agent overrule a dispatch-lost or timeout
 *   failure, and a persona job that succeeds after its run timed out completes the run.
 * - Each status may be written again (a persona completion rewrites completed, a cascade catch
 *   rewrites failed).
 *
 * Nothing else: a finished run never goes back to pending, running or paused, a completed run is
 * never failed or cancelled afterwards, and a cancelled run stays cancelled.
 */
export const WORKFLOW_RUN_TRANSITIONS: Readonly<Record<WorkflowRunStatus, readonly WorkflowRunStatus[]>> = {
  pending: ["pending", "running", "completed", "failed", "cancelled"],
  running: ["running", "paused", "completed", "failed", "cancelled"],
  paused: ["paused", "running", "completed", "failed", "cancelled"],
  failed: ["failed", "completed"],
  completed: ["completed"],
  cancelled: ["cancelled"],
};

export function isAllowedWorkflowRunTransition(from: WorkflowRunStatus, to: WorkflowRunStatus): boolean {
  return WORKFLOW_RUN_TRANSITIONS[from].includes(to);
}

/** Every status a run may be in for a write of `to` to apply. */
export function workflowRunStatusesThatMayBecome(to: WorkflowRunStatus): WorkflowRunStatus[] {
  return WORKFLOW_RUN_STATUSES.filter((from) => isAllowedWorkflowRunTransition(from, to));
}
