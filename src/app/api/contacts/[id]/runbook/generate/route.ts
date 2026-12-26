import { NextRequest, NextResponse } from "next/server";
import { generateContactRunbookSchema } from "@/lib/agent-tools/schemas";
import { badRequestResponse, toErrorResponse } from "@/lib/api/errors";
import { resolveSignalsBaseUrlFromRequest } from "@/lib/rtx/resolve-signals-base-url";
import { describeRunbookResearchStart, requestRunbookResearch } from "@/lib/runbook/research-job";

const bodySchema = generateContactRunbookSchema.omit({ contactId: true });

/** Starts the research, or returns the job already open for this contact and goal. Poll `pollPath`. */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return badRequestResponse("Invalid JSON body");
  }
  try {
    const { goal } = bodySchema.parse(body);
    const started = await requestRunbookResearch({
      contactId: id,
      goal,
      signalsBaseUrl: resolveSignalsBaseUrlFromRequest(req),
    });
    return NextResponse.json(describeRunbookResearchStart(started), { status: 202 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
