import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { resolveSignalsBaseUrlFromRequest } from "@/lib/rtx/resolve-signals-base-url";
import { dispatchSnowballCalendarTask } from "@/lib/rtx/snowball-calendar-dispatch";
import { NETWORK_SNOWBALL_TEMPLATE_NAME } from "@/lib/workflows/network-snowball";

const calendarDispatchSchema = z.object({
  calendarEventUuid: z.string().min(1),
  taskUuid: z.string().uuid(),
  dispatchKind: z.literal("workflow.run"),
  workflowTemplate: z.literal(NETWORK_SNOWBALL_TEMPLATE_NAME),
  workflowRunConfig: z.record(z.unknown()),
  queueMeta: z.object({ seedValue: z.string().url() }).optional(),
}).passthrough();

/**
 * Stable, idempotent target for the otherwise free-form Calendar dispatcher.
 * The Calendar agent forwards its injected context; Signals owns launch; the assigned terminal reports through realtimex-task.
 *
 * `calendarTaskAction` tells the agent what to do with its Calendar task (#679): `complete`, `fail`
 * (with `calendarTaskError` as the reason) or `wait` (send the same request again later).
 *
 * Deprecated response fields (#648), kept only so the response shape does not change:
 * `calendarTaskAcknowledged` is always `false`, `dispatcherTerminalSessionId` is always `null`
 * and `dispatcherReleaseScheduled` is always `false`. Signals does not report the Calendar task
 * and does not end the dispatcher's terminal session. Every dispatch is a turn in the one
 * Snowball Scheduler thread, which keeps one dispatcher session open until RealTimeX ends it:
 * the app quits, the session is terminated, the thread is deleted, or the workspace's idle
 * termination (if turned on) ends it.
 */
export async function POST(req: NextRequest) {
  try {
    const context = calendarDispatchSchema.parse(await req.json());
    const result = await dispatchSnowballCalendarTask(
      context,
      resolveSignalsBaseUrlFromRequest(req),
    );
    return NextResponse.json(result, { status: result.success ? 201 : 502 });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { success: false, error: "Invalid Snowball calendar dispatch context", details: error.flatten() },
        { status: 400 },
      );
    }
    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error ? error.message : "Snowball calendar dispatch failed",
      },
      { status: 500 },
    );
  }
}
