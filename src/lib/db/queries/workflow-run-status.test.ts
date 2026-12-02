import { describe, expect, it } from "vitest";
import {
  WORKFLOW_RUN_STATUSES,
  isAllowedWorkflowRunTransition,
  workflowRunStatusesThatMayBecome,
  type WorkflowRunStatus,
} from "@/lib/db/queries/workflow-run-status";

// Every from → to pair, spelled out: "+" allowed, "." refused. Rows are FROM, columns TO, both in
// the order pending, running, paused, completed, failed, cancelled.
const EXPECTED: Record<WorkflowRunStatus, string> = {
  pending: "+ + . + + +",
  running: ". + + + + +",
  paused: ". + + + + +",
  completed: ". . . + . .",
  failed: ". . . + + .",
  cancelled: ". . . . . +",
};

describe("workflow run status transitions", () => {
  it("matches the table for all 36 pairs", () => {
    for (const from of WORKFLOW_RUN_STATUSES) {
      const row = WORKFLOW_RUN_STATUSES.map((to) => (isAllowedWorkflowRunTransition(from, to) ? "+" : ".")).join(" ");
      expect({ from, row }).toEqual({ from, row: EXPECTED[from] });
    }
  });

  it("never lets a finished run go back to pending, running or paused", () => {
    for (const from of ["completed", "failed", "cancelled"] as const) {
      for (const to of ["pending", "running", "paused"] as const) {
        expect(isAllowedWorkflowRunTransition(from, to), `${from} → ${to}`).toBe(false);
      }
    }
  });

  it("lists the statuses a write of each status may apply to", () => {
    expect(workflowRunStatusesThatMayBecome("pending")).toEqual(["pending"]);
    expect(workflowRunStatusesThatMayBecome("running")).toEqual(["pending", "running", "paused"]);
    expect(workflowRunStatusesThatMayBecome("paused")).toEqual(["running", "paused"]);
    expect(workflowRunStatusesThatMayBecome("completed")).toEqual(["pending", "running", "paused", "completed", "failed"]);
    expect(workflowRunStatusesThatMayBecome("failed")).toEqual(["pending", "running", "paused", "failed"]);
    expect(workflowRunStatusesThatMayBecome("cancelled")).toEqual(["pending", "running", "paused", "cancelled"]);
  });
});
