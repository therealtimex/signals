/**
 * The messages about the end of a run that leave Signals (#812): the webhook and the orchestrator's
 * brief, normally once for each end.
 *
 * An end is the status that the run has when it is reported. The same status again is a repetition;
 * `completed` after `failed` is a corrected end, with a message of its own.
 *
 * One run step for each end and channel is the record. It is written before the message goes out, in
 * one transaction that also looks for an earlier one, so while one report sends,
 * no other report of the same end does. After an outcome that nobody knows (a timeout, a stop of
 * Signals) nothing is sent again.
 * Only a certain refusal lets a later report of the same end send again.
 */
import { createHash } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db/client";
import { createWorkflowStep, nextStepIndex } from "@/lib/db/queries/workflows";
import { workflowRuns, workflowSteps } from "@/lib/db/schema";
import type { WorkflowRun } from "@/lib/db/types";
import { parseTemplateConfig } from "@/lib/workflows/template-config";

export const RUN_END_NOTICE_TOOL = "run_end_notice";

export type RunEndChannel = "webhook" | "orchestrator";
/** `refused`: certainly not taken. `unknown`, and `sending` that stays: it may have arrived. */
export type RunEndNoticeState = "sending" | "sent" | "refused" | "unknown";
/** The earlier end of the same run that this one replaces. */
export type CorrectedRunEnd = { eventId: string; status: "failed" };

const inputSchema = z.object({
  notice: z.enum(["webhook", "orchestrator"]),
  end: z.string(),
  eventId: z.string(),
});
const outputSchema = z.object({
  state: z.enum(["sending", "sent", "refused", "unknown"]),
  attempt: z.number().int().positive(),
});

const STEP_STATUS = {
  sending: "pending", sent: "completed", refused: "failed", unknown: "pending",
} as const satisfies Record<RunEndNoticeState, string>;

/** The same for each report of one end of a run, in the form of a UUID. */
export function runEndEventId(runId: string, status: string): string {
  const hex = createHash("sha256").update(`run-end:${runId}:${status}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Has the run ended? Only an end has an event id and a record of its messages. */
export function hasRunEnded(run: Pick<WorkflowRun, "status">): boolean {
  return run.status === "completed" || run.status === "failed" || run.status === "cancelled";
}

/** The record of one message. `attempt` counts the tries to send it, from 1. */
export type RunEndNotice = { stepId: string; attempt: number; corrects?: CorrectedRunEnd };
export type RunEndClaim = { send: true; record: RunEndNotice } | { send: false };

/**
 * The right to send the message about this end. Not when a message about it went out already, nor
 * when the run has another state by now: the report of that one normally sends its own
 * message, and this one would no longer be true.
 */
export function claimRunEndNotice(
  run: Pick<WorkflowRun, "id" | "status">,
  notice: RunEndChannel,
): RunEndClaim {
  return db.transaction((tx) => {
    const current = tx.select({ status: workflowRuns.status }).from(workflowRuns)
      .where(eq(workflowRuns.id, run.id)).get();
    if (current?.status !== run.status) return { send: false };
    const notices = tx.select().from(workflowSteps)
      .where(and(eq(workflowSteps.workflowRunId, run.id), eq(workflowSteps.tool, RUN_END_NOTICE_TOOL)))
      .orderBy(asc(workflowSteps.stepIndex))
      .all()
      .flatMap((step) => {
        const input = inputSchema.safeParse(parseTemplateConfig(step.input));
        const output = outputSchema.safeParse(parseTemplateConfig(step.output));
        return input.success && output.success && input.data.notice === notice
          ? [{ id: step.id, ...input.data, ...output.data }]
          : [];
      });
    const earlier = notices.find((entry) => entry.end === run.status);
    if (earlier && earlier.state !== "refused") return { send: false };

    // A refused message left nothing that this one could correct.
    const failed = run.status === "completed"
      ? notices.find((entry) => entry.end === "failed" && entry.state !== "refused")
      : undefined;
    const corrects = failed ? { corrects: { eventId: failed.eventId, status: "failed" as const } } : {};
    const attempt = (earlier?.attempt ?? 0) + 1;
    const output = JSON.stringify({ notice, end: run.status, state: "sending", attempt });
    if (earlier) {
      tx.update(workflowSteps).set({ status: STEP_STATUS.sending, output, error: null })
        .where(eq(workflowSteps.id, earlier.id)).run();
      return { send: true, record: { stepId: earlier.id, attempt, ...corrects } };
    }
    const step = createWorkflowStep({
      workflowRunId: run.id,
      stepIndex: nextStepIndex(run.id),
      stepType: "tool_call",
      status: STEP_STATUS.sending,
      tool: RUN_END_NOTICE_TOOL,
      input: JSON.stringify({ notice, end: run.status, eventId: runEndEventId(run.id, run.status), ...corrects }),
      output,
      durationMs: 0,
    });
    return { send: true, record: { stepId: step.id, attempt, ...corrects } };
  }, { behavior: "immediate" });
}

export function settleRunEndNotice(
  run: Pick<WorkflowRun, "status">,
  notice: RunEndChannel,
  record: RunEndNotice,
  state: Exclude<RunEndNoticeState, "sending">,
  error?: string,
): void {
  db.update(workflowSteps)
    .set({
      status: STEP_STATUS[state],
      output: JSON.stringify({ notice, end: run.status, state, attempt: record.attempt }),
      error: error ?? null,
    })
    .where(eq(workflowSteps.id, record.stepId))
    .run();
}
