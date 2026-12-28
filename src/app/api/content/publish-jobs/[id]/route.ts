import { NextResponse } from "next/server";
import { z } from "zod";
import { changeRepostRun, whyNotForThisSkill } from "@/lib/publish/linkedin-repost";
import { getPublishJobById } from "@/lib/db/queries/publish-jobs";

type RouteContext = { params: Promise<{ id: string }> };

function serializeJob(job: NonNullable<ReturnType<typeof getPublishJobById>>) {
  return {
    id: job.id,
    contentItemId: job.contentItemId,
    status: job.status,
    targets: job.targetsParsed,
    payload: job.payloadParsed,
    rtxWorkspaceSlug: job.rtxWorkspaceSlug,
    rtxThreadSlug: job.rtxThreadSlug,
    rtxRuntimeSessionId: job.rtxRuntimeSessionId,
    error: job.error,
    errorCode: job.errorCode,
    stale: job.stale ?? false,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    completedAt: job.completedAt,
    threadPath:
      job.rtxWorkspaceSlug && job.rtxThreadSlug
        ? `/workspace/${job.rtxWorkspaceSlug}/t/${job.rtxThreadSlug}`
        : null,
  };
}

export async function GET(req: Request, context: RouteContext) {
  const { id } = await context.params;
  const job = getPublishJobById(id);
  if (!job) {
    return NextResponse.json({ success: false, error: "Publish job not found" }, { status: 404 });
  }
  // The publish script names what it can do. One that doesn't gets no LinkedIn repost (#563).
  const refusal = whyNotForThisSkill(job.payloadParsed, new URL(req.url).searchParams.get("adapter"));
  if (refusal) return NextResponse.json({ success: false, ...refusal }, { status: 409 });
  return NextResponse.json({ success: true, job: serializeJob(job) });
}

const repostRunSchema = z.object({
  action: z.enum(["take", "give_back"]),
  run: z.string().min(16).max(200),
  adapter: z.string().optional(),
  targetId: z.string().min(1).optional(),
});

/**
 * One run of the publish script takes the job of a LinkedIn repost before it clicks, or gives it back (#563).
 * A dry run doesn't take it.
 */
export async function POST(req: Request, context: RouteContext) {
  const { id } = await context.params;
  const parsed = repostRunSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ success: false, error: "Invalid request", details: parsed.error.flatten() }, { status: 400 });
  }
  const refusal = changeRepostRun(id, parsed.data);
  return refusal
    ? NextResponse.json({ success: false, ...refusal }, { status: 409 })
    : NextResponse.json({ success: true });
}
