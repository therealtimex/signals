import { after, NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authorizeAgentToolRequest } from "@/lib/agent-tools/auth";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { AgentToolError } from "@/lib/agent-tools/types";
import { agentToolErrorStatus } from "@/lib/agent-tools/http-status";
import { resolveSignalsBaseUrlFromRequest } from "@/lib/rtx/resolve-signals-base-url";

const invokeBodySchema = z.object({
  tool: z.string().min(1),
  input: z.unknown().optional(),
});

/** Invoke a named agent tool with structured JSON input. */
export async function POST(request: NextRequest) {
  const denied = authorizeAgentToolRequest(request);
  if (denied) return denied;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { success: false, error: "Invalid JSON body", code: "BAD_REQUEST" },
      { status: 400 }
    );
  }

  const parsed = invokeBodySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        success: false,
        error: "Request body must include a tool name",
        code: "VALIDATION_ERROR",
        details: parsed.error.flatten(),
      },
      { status: 400 }
    );
  }

  try {
    const result = await invokeAgentTool(parsed.data.tool, parsed.data.input ?? {}, {
      signalsBaseUrl: resolveSignalsBaseUrlFromRequest(request),
      signal: request.signal,
      afterResponse: after,
    });
    return NextResponse.json({
      success: true,
      tool: parsed.data.tool,
      result,
    });
  } catch (error) {
    if (error instanceof AgentToolError) {
      return NextResponse.json(
        {
          success: false,
          error: error.message,
          code: error.code,
          details: error.details,
        },
        { status: agentToolErrorStatus(error.code) }
      );
    }

    return NextResponse.json(
      { success: false, error: "Internal server error", code: "EXECUTION_ERROR" },
      { status: 500 }
    );
  }
}
