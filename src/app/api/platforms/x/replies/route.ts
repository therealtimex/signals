import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authorizeAgentToolRequest } from "@/lib/agent-tools/auth";
import { agentToolErrorStatus } from "@/lib/agent-tools/http-status";
import { AgentToolError } from "@/lib/agent-tools/types";
import { denyExternalEffect } from "@/lib/instance/guard";
import { beginXReply, confirmXReply, rejectBrowserReply, replyRequestSchema } from "@/lib/platforms/x/replies";
import { xReplySourceId } from "@/lib/writing/x-reply-source";

const requestSchema = z.discriminatedUnion("action", [
  replyRequestSchema.extend({
    action: z.literal("begin"),
    contentItemId: z.string().min(1),
    sourcePostUrl: z.string().url(),
    browserHandle: z.string().min(1),
  }),
  z.object({
    action: z.literal("reject"), contentItemId: z.string().min(1), attemptId: z.string().min(1),
  }),
  z.object({
    action: z.literal("confirm"), contentItemId: z.string().min(1), attemptId: z.string().min(1),
    platformPostId: z.string().regex(/^\d+$/),
  }),
]);

/** Browser adapter callbacks. A submit without confirmation stays reserved for reconciliation. */
export async function POST(request: NextRequest) {
  const denied = authorizeAgentToolRequest(request) ?? denyExternalEffect("publish.browser");
  if (denied) return denied;
  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid reply or missing approval" }, { status: 400 });
  const input = parsed.data;
  try {
    if (input.action === "reject") {
      rejectBrowserReply(input.contentItemId, input.attemptId);
      return NextResponse.json({ released: true });
    }
    if (input.action === "confirm") {
      const engagementId = confirmXReply(input.contentItemId, input.platformPostId, input.attemptId, true);
      return NextResponse.json({ engagementId });
    }
    if (xReplySourceId([{ kind: "url", url: input.sourcePostUrl }]) !== input.tweetId) {
      return NextResponse.json({ error: "Source post mismatch" }, { status: 400 });
    }
    return NextResponse.json(await beginXReply(input, { browserHandle: input.browserHandle }));
  } catch (error) {
    if (error instanceof AgentToolError) {
      return NextResponse.json({ error: error.message }, { status: agentToolErrorStatus(error.code) });
    }
    return NextResponse.json({ error: "Could not record X reply" }, { status: 500 });
  }
}
