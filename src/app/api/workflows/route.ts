import { NextRequest, NextResponse } from "next/server";
import { listWorkflowRuns } from "@/lib/db/queries/workflows";
import { withoutStoredStop } from "@/lib/workflows/snowball-stop";
import { withoutWaitingStart } from "@/lib/rtx/waiting-run-record";
import { readPageParams } from "@/lib/pagination";

/**
 * GET /api/workflows
 * List workflow runs with optional filtering.
 * Query params: status, workflowType, templateId, page, pageSize
 */
export async function GET(req: NextRequest) {
  const url = req.nextUrl;
  const status = url.searchParams.get("status") as
    | "pending" | "running" | "paused" | "completed" | "failed" | "cancelled"
    | null;
  const workflowType = url.searchParams.get("workflowType") as
    | "sync" | "import" | "enrich" | "search" | "prune" | "sequence" | "agent"
    | null;
  const templateId = url.searchParams.get("templateId") ?? undefined;
  const { page, pageSize } = readPageParams(url.searchParams);

  const result = listWorkflowRuns({
    status: status ?? undefined,
    workflowType: workflowType ?? undefined,
    templateId,
    page,
    pageSize,
  });

  return NextResponse.json({ ...result, data: result.data.map((run) => withoutWaitingStart(withoutStoredStop(run))) });
}
