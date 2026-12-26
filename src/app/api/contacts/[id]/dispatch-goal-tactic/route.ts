import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { agentToolErrorStatus } from "@/lib/agent-tools/http-status";
import { AgentToolError } from "@/lib/agent-tools/types";
import { getContactById } from "@/lib/db/queries/contacts";
import { RELATIONSHIP_GOAL_ENUM } from "@/lib/relationship-goals";
import { INVALID_REPLY_THREAD, replyThreadSchema } from "@/lib/rtx/reply-thread";
import { resolveSignalsBaseUrlFromRequest } from "@/lib/rtx/resolve-signals-base-url";
import { dispatchGoalTactic, DISPATCH_PREFLIGHT_FAILED } from "@/lib/workflows/dispatch-goal-tactic";

const dispatchSchema = z.object({
  goal: z.enum(RELATIONSHIP_GOAL_ENUM).optional(),
  customPrompt: z.string().optional(),
  // Ignored before #550, so a value that is no number still changes nothing.
  waitDaysAfterTouch: z.number().optional().catch(undefined),
  replyThread: replyThreadSchema.optional().catch(INVALID_REPLY_THREAD),
});

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;

  try {
    if (!getContactById(id)) {
      return NextResponse.json(
        { error: "Contact not found", errorCode: "not_found" },
        { status: 404 },
      );
    }

    const body = await req.json().catch(() => ({}));
    const data = dispatchSchema.parse(body);

    const result = await dispatchGoalTactic({
      contactId: id,
      goal: data.goal,
      customPrompt: data.customPrompt,
      waitDaysAfterTouch: data.waitDaysAfterTouch,
      replyThread: data.replyThread,
      signalsBaseUrl: resolveSignalsBaseUrlFromRequest(req),
      fromContactPage: true,
    });
    return NextResponse.json(result, { status: 201 });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: "Validation failed", details: error.flatten() },
        { status: 400 },
      );
    }
    if (error instanceof AgentToolError) {
      const details = error.details as { reason?: string; preflight?: unknown } | undefined;
      if (error.code === "CONFLICT" && details?.reason === DISPATCH_PREFLIGHT_FAILED) {
        return NextResponse.json(
          { error: error.message, errorCode: DISPATCH_PREFLIGHT_FAILED, preflight: details.preflight },
          { status: 409 },
        );
      }
      if (error.code === "NOT_FOUND") {
        return NextResponse.json({ error: error.message, errorCode: "not_found" }, { status: 404 });
      }
      // The status every agent-tools route uses, so a busy or conflicted store isn't a 500. A
      // refusal with a reason (goal_platform_unsupported) keeps it as errorCode, with its details.
      const status = agentToolErrorStatus(error.code);
      if (typeof details?.reason === "string") {
        return NextResponse.json({ error: error.message, errorCode: details.reason, details: error.details }, { status });
      }
      // Any other refusal gets its lower-cased code, as the objectives routes give it.
      return NextResponse.json({ error: error.message, errorCode: error.code.toLowerCase() }, { status });
    }
    const message = error instanceof Error ? error.message : "Internal server error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
