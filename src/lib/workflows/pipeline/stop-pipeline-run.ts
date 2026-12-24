import { eq, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { workflowRuns } from "@/lib/db/schema";
import { isPipelineRun } from "@/lib/workflows/pipeline/interrupted-pipeline-runs";

export type StopPipelineRunResult =
  | { status: "stopping"; runId: string }
  | { status: "not_found" | "not_a_pipeline_run" | "already_ended" };

function nextRunIdOf(result: string | null): string | undefined {
  try {
    return (JSON.parse(result ?? "{}") as { continuation?: { nextRunId?: string } }).continuation?.nextRunId;
  } catch {
    return undefined;
  }
}

/**
 * Ask a pipeline run to stop (#183). The run finishes the contact it is at, ends as cancelled and
 * starts no next batch. If the run has just ended and its next batch works already, that one stops:
 * the person's page can be a moment behind.
 *
 * The wish is stored in the run, because the route and the run can live in different server bundles.
 */
export function requestPipelineRunStop(requestedRunId: string): StopPipelineRunResult {
  let runId = requestedRunId;
  for (;;) {
    const run = db.select({ status: workflowRuns.status, result: workflowRuns.result, isPipelineRun })
      .from(workflowRuns).where(eq(workflowRuns.id, runId)).get();
    if (!run) return { status: runId === requestedRunId ? "not_found" : "already_ended" };
    if (!run.isPipelineRun) return { status: "not_a_pipeline_run" };
    if (run.status === "running") break;
    const nextRunId = nextRunIdOf(run.result);
    if (!nextRunId) return { status: "already_ended" };
    runId = nextRunId;
  }
  db.update(workflowRuns)
    .set({ config: sql`json_set(${workflowRuns.config}, '$.stopRequestedAt', ${Math.floor(Date.now() / 1000)})` })
    .where(eq(workflowRuns.id, runId))
    .run();
  return { status: "stopping", runId };
}

export function isPipelineRunStopRequested(runId: string): boolean {
  const row = db.select({ at: sql<number | null>`json_extract(${workflowRuns.config}, '$.stopRequestedAt')` })
    .from(workflowRuns).where(eq(workflowRuns.id, runId)).get();
  return row?.at != null;
}

