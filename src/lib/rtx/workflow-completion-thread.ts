/**
 * Sends the report of a finished nurture run (#553) to one thread, once.
 *
 * The run step `completion_card` is the record. It is written before the message goes out, in one
 * transaction that also looks for an earlier one, so of two reports that arrive together only one
 * sends. After an outcome that nobody knows (a timeout, a crash) nothing is sent again: no second
 * card is better than two. Only a certain refusal lets a later report of the run try again.
 *
 * One exception: when the watchdog had failed the run, its card said so, and the agent reports back
 * after all, one correcting card follows. It has its own step, so it goes out at most once, too.
 */
import { and, asc, eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { getTemplate } from "@/lib/db/queries/workflow-templates";
import { createWorkflowStep, getWorkflowRun, nextStepIndex } from "@/lib/db/queries/workflows";
import { workflowSteps } from "@/lib/db/schema";
import type { WorkflowRun } from "@/lib/db/types";
import type { EnvLike } from "@/lib/rtx/env";
import { readReplyThread } from "@/lib/rtx/reply-thread";
import { appendRtxThreadMessage } from "@/lib/rtx/runtime-sessions";
import { getRtxRefsFromRunConfig } from "@/lib/rtx/workflow-run-refs";
import { WATCHDOG_RELEASE_OVERRULED_RESULT_KEY, isWatchdogReleased } from "@/lib/rtx/workflow-run-watchdog-markers";
import { buildNurtureCompletionCard, isNurtureRun } from "@/lib/workflows/nurture-completion-card";
import {
  COMPLETION_CARD_TOOL,
  readCompletionCardStep,
  type CompletionCardKind,
  type CompletionCardState,
} from "@/lib/workflows/completion-card-step";
import { formatRunLabelPrefix } from "@/lib/workflows/template-brief";
import { parseTemplateConfig } from "@/lib/workflows/template-config";

const STEP_STATUS = {
  sending: "pending", posted: "completed", refused: "failed", unknown: "pending",
} as const satisfies Record<CompletionCardState, string>;

type Claim = { stepId: string; kind: CompletionCardKind };

/** The right to send, or the state of the card that already used it. */
function claimCard(run: WorkflowRun, thread: "reply_thread" | "run_thread"): Claim | CompletionCardState {
  const result = parseTemplateConfig(run.result);
  return db.transaction((tx) => {
    const steps = tx.select().from(workflowSteps)
      .where(and(eq(workflowSteps.workflowRunId, run.id), eq(workflowSteps.tool, COMPLETION_CARD_TOOL)))
      .orderBy(asc(workflowSteps.stepIndex))
      .all()
      .flatMap((step) => {
        const card = readCompletionCardStep(step);
        return card ? [{ id: step.id, ...card }] : [];
      });
    const report = steps.find((step) => step.kind === "report");
    // A failed report that certainly never arrived leaves nothing to correct.
    const corrects = report !== undefined && report.saidWatchdogFailed && report.state !== "refused"
      && result[WATCHDOG_RELEASE_OVERRULED_RESULT_KEY] !== undefined;
    const kind: CompletionCardKind = corrects ? "correction" : "report";
    const earlier = corrects ? steps.find((step) => step.kind === "correction") : report;
    if (earlier && earlier.state !== "refused") return earlier.state;
    const input = JSON.stringify({ kind, thread, saidWatchdogFailed: isWatchdogReleased(result), runStatus: run.status });
    const output = JSON.stringify({ state: "sending" });
    if (earlier) {
      tx.update(workflowSteps).set({ status: STEP_STATUS.sending, input, output, error: null })
        .where(eq(workflowSteps.id, earlier.id)).run();
      return { stepId: earlier.id, kind };
    }
    const step = createWorkflowStep({
      workflowRunId: run.id,
      stepIndex: nextStepIndex(run.id),
      stepType: "tool_call",
      status: STEP_STATUS.sending,
      tool: COMPLETION_CARD_TOOL,
      input,
      output,
      durationMs: 0,
    });
    return { stepId: step.id, kind };
  }, { behavior: "immediate" });
}

export type NurtureCardResult = { posted: boolean; error?: string; state?: CompletionCardState };

export async function postNurtureCompletionCard(
  runId: string,
  env: EnvLike,
  fetchImpl: typeof fetch,
): Promise<NurtureCardResult> {
  const run = getWorkflowRun(runId);
  if (!run) return { posted: false };
  const own = getRtxRefsFromRunConfig(run.config);
  const reply = readReplyThread(run.config);
  const target = reply ?? own;
  // A run without a thread, as without RealTimeX: the run page has it all.
  if (!target.workspaceSlug || !target.threadSlug) return { posted: false };

  const claim = claimCard(run, reply ? "reply_thread" : "run_thread");
  if (typeof claim === "string") return { posted: false, state: claim };

  // Until the call is made, nothing can have arrived.
  let state: CompletionCardState = "refused";
  let error: string | undefined;
  try {
    const message = buildNurtureCompletionCard(run, claim.kind);
    state = "unknown";
    const sent = await appendRtxThreadMessage(
      {
        workspaceSlug: target.workspaceSlug,
        threadSlug: target.threadSlug,
        message,
        reason: `Workflow run ${run.id} completed`,
      },
      env,
      fetchImpl,
    );
    if (sent.success) state = "posted";
    else {
      state = sent.delivery;
      error = sent.error;
    }
  } catch (thrown) {
    // The run has ended and is stored. A report that fails doesn't change that.
    console.warn(`[nurture-completion-card] Report of run ${run.id} failed:`, thrown);
    error = "The report could not be sent.";
  } finally {
    db.update(workflowSteps)
      .set({ status: STEP_STATUS[state], output: JSON.stringify({ state }), error: error ?? null })
      .where(eq(workflowSteps.id, claim.stepId))
      .run();
  }
  return { posted: state === "posted", state, ...(error === undefined ? {} : { error }) };
}

export function formatWorkflowCompletionThreadMessage(
  run: WorkflowRun,
  input: {
    status: string;
    summary?: string;
    processedItems?: number;
    successItems?: number;
  }
): string {
  let templateName = "Workflow";
  try {
    const config = JSON.parse(run.config ?? "{}") as Record<string, unknown>;
    if (typeof config.templateName === "string" && config.templateName.trim()) {
      templateName = config.templateName.trim();
    }
  } catch {
    // Malformed config must not block completion messaging.
  }

  const lines = [
    `**${templateName} — Done**`,
    "",
    `Run \`${run.id}\``,
    `Status: **${input.status}**`,
  ];

  if (input.summary?.trim()) {
    lines.push("", input.summary.trim());
  } else if (input.processedItems !== undefined) {
    const success =
      input.successItems !== undefined ? ` · Success: ${input.successItems}` : "";
    lines.push("", `Processed: ${input.processedItems}${success}`);
  }

  return lines.join("\n");
}

export async function postWorkflowCompletionThreadMessage(
  run: WorkflowRun,
  input: {
    status: string;
    summary?: string;
    processedItems?: number;
    successItems?: number;
  },
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<NurtureCardResult> {
  // A nurture run reports with fixed text, once, to the thread that started it (#553).
  if (isNurtureRun(run)) return postNurtureCompletionCard(run.id, env, fetchImpl);
  const { workspaceSlug, threadSlug } = getRtxRefsFromRunConfig(run.config);
  if (!workspaceSlug || !threadSlug) {
    return { posted: false };
  }

  const template = run.templateId ? getTemplate(run.templateId) : null;
  const runNumber =
    template?.totalRuns && template.totalRuns > 0 ? template.totalRuns : undefined;
  const message = `${formatRunLabelPrefix(runNumber)}${formatWorkflowCompletionThreadMessage(run, input)}`;

  const result = await appendRtxThreadMessage(
    {
      workspaceSlug,
      threadSlug,
      message,
      reason: `Workflow run ${run.id} completed`,
    },
    env,
    fetchImpl
  );

  if (!result.success) {
    return { posted: false, error: result.error };
  }

  return { posted: true };
}
