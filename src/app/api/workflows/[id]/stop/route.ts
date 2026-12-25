import { NextResponse } from "next/server";
import { requestPipelineRunStop } from "@/lib/workflows/pipeline/stop-pipeline-run";

const REFUSALS = {
  not_found: { error: "Workflow run not found", httpStatus: 404 },
  not_a_pipeline_run: { error: "Only pipeline runs can be stopped here", httpStatus: 400 },
  already_ended: { error: "This run has already ended", httpStatus: 409 },
} as const;

/**
 * POST /api/workflows/[id]/stop
 * Ask a running pipeline run to stop after the contact it is at.
 */
export async function POST(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const answer = requestPipelineRunStop(id);
  if (answer.status === "stopping") {
    return NextResponse.json({ status: "stopping", workflowRunId: answer.runId }, { status: 202 });
  }
  const { error, httpStatus } = REFUSALS[answer.status];
  return NextResponse.json({ error, errorCode: answer.status }, { status: httpStatus });
}
