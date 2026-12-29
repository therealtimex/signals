import { NextRequest, NextResponse } from "next/server";
import { getWorkflowRun } from "@/lib/db/queries/workflows";
import { isRtxEmbedded } from "@/lib/rtx/env";
import { sendWaitingRuns } from "@/lib/rtx/waiting-runs";
import { createContinuation } from "@/lib/workflows/continuation";

/**
 * POST /api/workflows/[id]/continue
 * Start the run that continues this one (#850). Only the page of a run asks for it. Every further call
 * answers with that same run, also when its start failed: its page says why, and it can be continued.
 */
export async function POST(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const earlier = getWorkflowRun(id);
  if (!earlier) return NextResponse.json({ error: "Workflow run not found" }, { status: 404 });
  if (!isRtxEmbedded()) {
    return NextResponse.json({ error: "Agent workflows require the RealTimeX Local App" }, { status: 400 });
  }
  const made = createContinuation(id);
  if ("reason" in made) {
    return NextResponse.json({ error: made.reason, underWayRunId: made.underWayRunId }, { status: 409 });
  }
  if (made.isNew) {
    // It waits already. Now, if its turn has come; otherwise a later pass sends it.
    await sendWaitingRuns({ templateId: earlier.templateId! })
      .catch((error) => console.warn(`[continue] run ${made.runId} still waits:`, error));
  }
  return NextResponse.json({ workflowRunId: made.runId });
}
