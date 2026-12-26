import { NextResponse } from "next/server";
import { ExternalEffectDeniedError, externalEffectDeniedResponse } from "@/lib/instance/guard";
import { retryPublishJob } from "@/lib/publish/retry-publish-job";
import { resolveSignalsBaseUrlFromRequest } from "@/lib/rtx/resolve-signals-base-url";

type RouteContext = { params: Promise<{ id: string }> };

/** Sends a failed publish job again. It takes no body: what is posted comes from the job (#823). */
export async function POST(req: Request, context: RouteContext) {
  const { id } = await context.params;
  try {
    const result = await retryPublishJob({
      jobId: id,
      signalsBaseUrl: resolveSignalsBaseUrlFromRequest(req),
    });
    if (!result.success) {
      const { error, errorCode, httpStatus } = result;
      return NextResponse.json({ success: false, error, errorCode }, { status: httpStatus });
    }
    const { jobId, rtxWorkspaceSlug, rtxThreadSlug, status } = result;
    return NextResponse.json({ success: true, jobId, rtxWorkspaceSlug, rtxThreadSlug, status }, { status: 202 });
  } catch (error) {
    if (error instanceof ExternalEffectDeniedError) return externalEffectDeniedResponse(error);
    return NextResponse.json(
      { success: false, error: error instanceof Error ? error.message : "Internal server error" },
      { status: 500 },
    );
  }
}
