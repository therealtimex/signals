import { NextResponse } from "next/server";
import { getWorkflowRun } from "@/lib/db/queries/workflows";
import { countContactsByCreatedWorkflowRun } from "@/lib/db/queries/contacts";
import { countOrgsByCreatedWorkflowRun } from "@/lib/db/queries/orgs";
import { summarizeWorkflowRunProposals } from "@/lib/writing/workflow-run-proposals";
import { listSnowballCandidates } from "@/lib/workflows/snowball-candidates";
import { withoutStoredStop } from "@/lib/workflows/snowball-stop";
import { withoutWaitingStart } from "@/lib/rtx/waiting-run-record";

/**
 * GET /api/workflows/[id]
 * Get a workflow run with all its steps.
 */
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const run = getWorkflowRun(id);

  if (!run) {
    return NextResponse.json({ error: "Workflow run not found" }, { status: 404 });
  }

  return NextResponse.json({
    ...withoutWaitingStart(withoutStoredStop(run)),
    contactsCreated: countContactsByCreatedWorkflowRun(id),
    orgsCreated: countOrgsByCreatedWorkflowRun(id),
    proposalSummary: summarizeWorkflowRunProposals(id),
    snowballCandidates: listSnowballCandidates({ workflowRunId: id, pageSize: 100 }).data,
  });
}
