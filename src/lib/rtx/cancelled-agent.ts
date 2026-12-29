/**
 * What became of the agent of a run that was cancelled at work (#850). No database and no RealTimeX, so
 * that the page can read it here.
 */
import { z } from "zod";
import type { WorkflowStep } from "@/lib/db/types";
import { readRunThreadRecord } from "@/lib/rtx/run-thread-record";
import { getRtxRuntimeSessionIdFromRunConfig } from "@/lib/rtx/workflow-run-refs";
import { parseWorkflowRunConfig, readWorkflowTerminalLifecycle } from "@/lib/rtx/workflow-terminal-lifecycle";

/** The error that a run cancelled at work has. */
export const CANCELLED_AT_WORK = "Cancelled after the run was handed to an agent.";

/** The run step that records each try to end the agent's session. The last one counts. */
export const CANCEL_RUN_TOOL = "cancel_run";

const outputSchema = z.object({
  /**
   * `ended`: RealTimeX said so. `shared`: another unfinished run has the conversation, so nobody
   * should end a session there. `no_session`: Signals has no id of a session from the hand-over, so
   * nothing was ended.
   */
  agent: z.enum(["ended", "unknown", "shared", "no_session"]),
});
export type CancelledAgent = z.infer<typeof outputSchema>["agent"];

/** When Signals began to hand the run to an agent, in epoch milliseconds. Null for any other run. */
export function readHandOverStart(config: string | null | undefined): number | null {
  return readWorkflowTerminalLifecycle(config)?.dispatch.startedAt ?? readRunThreadRecord(config)?.claimedAt ?? null;
}

/** RealTimeX took the run. Before that, or when it didn't confirm, nobody knows whether an agent has it. */
export function isWithAgent(config: string | null | undefined): boolean {
  return readWorkflowTerminalLifecycle(config)?.dispatch.state === "accepted";
}

/** False for a run that was cancelled while it waited: no agent had it. */
export function wasCancelledAtWork(run: { status: string; errors: string | null }): boolean {
  return run.status === "cancelled" && run.errors === JSON.stringify([CANCELLED_AT_WORK]);
}

/** Null for a run that wasn't cancelled at work. Without a record, nobody knows. */
export function readCancelledAgent(
  run: { status: string; errors: string | null; config: string | null },
  steps: Array<Pick<WorkflowStep, "tool" | "output">>,
): CancelledAgent | null {
  if (!wasCancelledAtWork(run)) return null;
  const last = steps.findLast((step) => step.tool === CANCEL_RUN_TOOL);
  const output = outputSchema.safeParse(parseWorkflowRunConfig(last?.output));
  const agent = output.success ? output.data.agent : "unknown";
  // RealTimeX named the session after that try, so the next one can end it.
  return agent === "no_session" && getRtxRuntimeSessionIdFromRunConfig(run.config) ? "unknown" : agent;
}
