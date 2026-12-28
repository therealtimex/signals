import { NextResponse } from "next/server";
import { getWorkflowRun } from "@/lib/db/queries/workflows";
import { cancelRunAtWork } from "@/lib/rtx/cancel-run-at-work";
import { readWaitingRunRecord } from "@/lib/rtx/waiting-run-record";
import { cancelWaitingRun } from "@/lib/rtx/waiting-runs";
import { requestPipelineRunStop } from "@/lib/workflows/pipeline/stop-pipeline-run";

const REFUSALS = {
  not_found: { error: "Workflow run not found", httpStatus: 404 },
  not_a_pipeline_run: { error: "Only pipeline runs and runs that wait can be stopped here", httpStatus: 400 },
  already_sent: { error: "This run no longer waits, so it can't be cancelled here", httpStatus: 409 },
  being_handed_over: { error: "This run is being handed to an agent. Try again in a moment", httpStatus: 409 },
  already_ended: { error: "This run has already ended", httpStatus: 409 },
} as const;

/**
 * POST /api/workflows/[id]/stop
 * Ask a running pipeline run to stop after the contact it is at, or cancel a run that still waits.
 *
 * `{ endAgentSession: true }` also cancels a run that an agent works on, and cuts off that agent. Only the
 * run page sends it, after its question.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  if (cancelWaitingRun(id)) {
    return NextResponse.json({ status: "cancelled", workflowRunId: id });
  }
  const answer = requestPipelineRunStop(id);
  if (answer.status === "stopping") {
    return NextResponse.json({ status: "stopping", workflowRunId: answer.runId }, { status: 202 });
  }
  const body = (await request.json().catch(() => null)) as { endAgentSession?: unknown } | null;
  if (answer.status === "not_a_pipeline_run" && body?.endAgentSession === true) {
    const cancelled = await cancelRunAtWork(id);
    if (cancelled.status === "cancelled") {
      return NextResponse.json({ status: "cancelled", workflowRunId: id, agent: cancelled.agent });
    }
    if (cancelled.status !== "not_at_work") {
      const { error, httpStatus } = REFUSALS[cancelled.status];
      return NextResponse.json({ error, errorCode: cancelled.status }, { status: httpStatus });
    }
  }
  const hasWaited = readWaitingRunRecord(getWorkflowRun(id)?.config) !== null;
  const status = answer.status === "not_a_pipeline_run" && hasWaited ? "already_sent" : answer.status;
  const { error, httpStatus } = REFUSALS[status];
  return NextResponse.json({ error, errorCode: status }, { status: httpStatus });
}
