import { NextRequest, NextResponse } from "next/server";
import { badRequestResponse, toErrorResponse } from "@/lib/api/errors";
import { applyRunbookDeltas, applyRunbookDeltasSchema } from "@/lib/db/queries/runbook-profile-deltas";

/**
 * Applies the suggested profile changes that the person using Signals chose and confirmed, all or
 * none. It is for that confirmation only: no agent tool calls it. A private runbook needs
 * `?includeLocalOnly=true`, as reading it does.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; runbookId: string }> },
) {
  const { id, runbookId } = await params;
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return badRequestResponse("Invalid JSON body");
  }
  try {
    const { changes } = applyRunbookDeltasSchema.parse(body);
    return NextResponse.json(
      applyRunbookDeltas({
        contactId: id,
        runbookId,
        changes,
        includeLocalOnly: req.nextUrl.searchParams.get("includeLocalOnly") === "true",
      }),
    );
  } catch (error) {
    return toErrorResponse(error);
  }
}
