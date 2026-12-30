/**
 * Sends the report of a finished run (#553, #556): once to the run's own thread, and once to the
 * thread that started the run, if the caller named another one.
 *
 * The run step `completion_card` is the record, one for each thread. It is written before the message
 * goes out, in one transaction that also looks for an earlier one, so of two reports that arrive
 * together only one sends. After an outcome that nobody knows (a timeout, a crash) nothing is sent
 * again: no second card is better than two. Only a certain refusal lets a later report of the run try
 * again.
 *
 * A stop of Signals can come before that record. Then the next start sends the report, and one that was
 * refused is tried again, `TRIES_AFTER_STOP` times over all starts.
 *
 * One exception: when Signals itself had failed the run, its card said so, and the agent reports back
 * after all, one correcting card follows. It has its own step, so it goes out at most once, too. Signals
 * does that when an agent doesn't report back, and when nobody confirmed that the agent got the run.
 *
 * Nothing here changes the end of the run: a report that fails is a failed step, and never throws.
 */
import { and, asc, eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { createWorkflowStep, getWorkflowRun, nextStepIndex } from "@/lib/db/queries/workflows";
import { workflowSteps } from "@/lib/db/schema";
import type { WorkflowRun } from "@/lib/db/types";
import type { EnvLike } from "@/lib/rtx/env";
import { readReplyThread } from "@/lib/rtx/reply-thread";
import { appendRtxThreadMessage } from "@/lib/rtx/runtime-sessions";
import { getRtxRefsFromRunConfig } from "@/lib/rtx/workflow-run-refs";
import { WATCHDOG_RELEASE_OVERRULED_RESULT_KEY, isWatchdogReleased } from "@/lib/rtx/workflow-run-watchdog-markers";
import {
  COMPLETION_CARD_TOOL,
  readCompletionCardStep,
  type CompletionCardKind,
  type CompletionCardState,
  type CompletionCardStep,
} from "@/lib/workflows/completion-card-step";
import { buildRunReport } from "@/lib/workflows/run-report";
import { parseTemplateConfig } from "@/lib/workflows/template-config";

/** The reports go out at the same time, so a caller waits no longer than this for all of them. */
const REPORT_TIMEOUT_MS = 10_000;

const STEP_STATUS = {
  sending: "pending", posted: "completed", refused: "failed", unknown: "pending",
} as const satisfies Record<CompletionCardState, string>;

const TRIES_AFTER_STOP = 3;

type Claim = { stepId: string; kind: CompletionCardKind };

type EndedRun = Pick<WorkflowRun, "id"> & {
  /** Signals failed the run at its hand-off, and an agent may have it all the same. */
  agentMayHaveIt?: boolean;
  /** A later start of Signals sends the report. */
  isAfterStop?: boolean;
};
type Destination = {
  thread: CompletionCardStep["thread"];
  /** The run was started from its own thread. 0.2.46 recorded a report there as one to `reply_thread`. */
  isBoth?: boolean;
};

/** Which card is due for the thread, and the one of this kind that is there already. */
function findCard(run: WorkflowRun, { thread, isBoth }: Destination) {
  const steps = db.select().from(workflowSteps)
    .where(and(eq(workflowSteps.workflowRunId, run.id), eq(workflowSteps.tool, COMPLETION_CARD_TOOL)))
    .orderBy(asc(workflowSteps.stepIndex))
    .all()
    .flatMap((step) => {
      const card = readCompletionCardStep(step);
      return card && (isBoth || card.thread === thread) ? [{ id: step.id, ...card }] : [];
    });
  const report = steps.find((step) => step.kind === "report");
  // A failed report that certainly never arrived leaves nothing to correct.
  const corrects = report !== undefined && report.saidWatchdogFailed && report.state !== "refused"
    && (run.status === "completed" || parseTemplateConfig(run.result)[WATCHDOG_RELEASE_OVERRULED_RESULT_KEY] !== undefined);
  const kind: CompletionCardKind = corrects ? "correction" : "report";
  const earlier = corrects ? steps.find((step) => step.kind === "correction") : report;
  const tries = earlier?.triesAfterStop ?? 0;
  return { kind, earlier, tries, isOpenAfterStop: !earlier || (earlier.state === "refused" && tries < TRIES_AFTER_STOP) };
}

/** The right to send, or the state of the card that already used it. */
function claimCard(
  run: WorkflowRun,
  destination: Destination,
  { agentMayHaveIt = false, isAfterStop = false }: Omit<EndedRun, "id">,
): Claim | CompletionCardState {
  return db.transaction((tx) => {
    const { kind, earlier, tries, isOpenAfterStop } = findCard(run, destination);
    if (earlier && (earlier.state !== "refused" || (isAfterStop && !isOpenAfterStop))) return earlier.state;
    const input = JSON.stringify({
      kind,
      thread: destination.thread,
      saidWatchdogFailed: isWatchdogReleased(parseTemplateConfig(run.result)) || agentMayHaveIt,
      runStatus: run.status,
      ...(isAfterStop || tries > 0 ? { triesAfterStop: tries + (isAfterStop ? 1 : 0) } : {}),
    });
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

type ThreadRef = { workspaceSlug: string; threadSlug: string };
type ReportResult = { posted: boolean; error?: string; state?: CompletionCardState };
export type RunReportResult = ReportResult & {
  /** The same for the thread that started the run, when it is another one. */
  replyThread?: ReportResult;
};

async function sendReport(
  run: WorkflowRun,
  destination: Destination,
  target: ThreadRef,
  ended: Omit<EndedRun, "id">,
  env: EnvLike,
  fetchImpl: typeof fetch,
): Promise<ReportResult> {
  try {
    const claim = claimCard(run, destination, ended);
    if (typeof claim === "string") return { posted: false, state: claim };

    // Until the call is made, nothing can have arrived.
    let state: CompletionCardState = "refused";
    let error: string | undefined = "The report could not be sent.";
    try {
      const message = buildRunReport(run, claim.kind);
      state = "unknown";
      const sent = await appendRtxThreadMessage(
        { ...target, message, reason: `Workflow run ${run.id} ended` },
        env,
        fetchImpl,
      );
      state = sent.success ? "posted" : sent.delivery;
      error = sent.success ? undefined : sent.error;
    } finally {
      db.update(workflowSteps)
        .set({ status: STEP_STATUS[state], output: JSON.stringify({ state }), error: error ?? null })
        .where(eq(workflowSteps.id, claim.stepId))
        .run();
    }
    return { posted: state === "posted", state, ...(error === undefined ? {} : { error }) };
  } catch (thrown) {
    return notSent(run.id, thrown);
  }
}

/** The run has ended and is stored. A report that fails doesn't change that. */
function notSent(runId: string, thrown: unknown): ReportResult {
  console.warn(`[workflow-completion-thread] Report of run ${runId} failed:`, thrown);
  return { posted: false, error: "The report could not be sent." };
}

/** The run's own thread, and the one that started it when that is another one. */
function listDestinations(config: string | null) {
  const { workspaceSlug, threadSlug } = getRtxRefsFromRunConfig(config);
  const own = workspaceSlug && threadSlug ? { workspaceSlug, threadSlug } : null;
  const named = readReplyThread(config);
  const isBoth = named !== null && own?.workspaceSlug === named.workspaceSlug && own.threadSlug === named.threadSlug;
  return { own, other: isBoth ? null : named, isBoth };
}

/** For a run of an earlier start of Signals: a thread has no record of its report, or refused it. */
export function lacksReport(run: WorkflowRun): boolean {
  const { own, other, isBoth } = listDestinations(run.config);
  return (own !== null && findCard(run, { thread: "run_thread", isBoth }).isOpenAfterStop)
    || (other !== null && findCard(run, { thread: "reply_thread" }).isOpenAfterStop);
}

/** Reads the run again, so that the report says what is stored now. */
export async function postWorkflowCompletionThreadMessage(
  { id, ...ended }: EndedRun,
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<RunReportResult> {
  try {
    const run = getWorkflowRun(id);
    if (!run) return { posted: false };
    const { own, other, isBoth } = listDestinations(run.config);
    const signal = AbortSignal.timeout(REPORT_TIMEOUT_MS);
    // The watchdog's calls have a limit of their own (15 seconds by default), which replaces this one.
    const boundedFetch: typeof fetch = (url, init) => fetchImpl(url, { ...init, signal });
    const [report, replyThread] = await Promise.all([
      // A run without a thread, as without RealTimeX: the run page has it all.
      own ? sendReport(run, { thread: "run_thread", isBoth }, own, ended, env, boundedFetch) : { posted: false },
      other ? sendReport(run, { thread: "reply_thread" }, other, ended, env, boundedFetch) : undefined,
    ]);
    return { ...report, ...(replyThread ? { replyThread } : {}) };
  } catch (thrown) {
    return notSent(id, thrown);
  }
}
