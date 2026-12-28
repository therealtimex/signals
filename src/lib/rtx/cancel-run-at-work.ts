/**
 * Cancels a run that an agent is working on, after a person's click (#850).
 *
 * The end is stored first, then RealTimeX is asked to end the session. If Signals stops in between, the
 * run is cancelled and nothing says that its agent has stopped; the usual clean-up of ended runs closes
 * the session once it is idle. The other way round, the run would go on as running without an agent.
 *
 * Only a click may cut off a turn that is running. Later nobody knows who uses the session, so the clean-up
 * never does.
 */
import { db } from "@/lib/db/client";
import { createWorkflowStep, getWorkflowRun, nextStepIndex, updateWorkflowRun } from "@/lib/db/queries/workflows";
import type { EnvLike } from "@/lib/rtx/env";
import {
  CANCEL_RUN_TOOL,
  CANCELLED_AT_WORK,
  readCancelledAgent,
  readHandOverStart,
  wasCancelledAtWork,
  type CancelledAgent,
} from "@/lib/rtx/cancelled-agent";
import { stopRunOwnedBrowserSessions } from "@/lib/rtx/run-browser-teardown";
import { PREPARING_LIMIT_MS } from "@/lib/rtx/run-thread";
import {
  hasTerminalSessionEnded,
  inspectTerminalRuntimeSessions,
  terminateTerminalRuntimeSession,
  withTerminalThreadAdmission,
} from "@/lib/rtx/runtime-sessions";
import { readRunSessionAliases } from "@/lib/rtx/template-thread-liveness";
import { settleGoalOfRun } from "@/lib/rtx/waiting-runs";
import { postWorkflowCompletionThreadMessage } from "@/lib/rtx/workflow-completion-thread";
import { readWorkflowTerminalLifecycle } from "@/lib/rtx/workflow-terminal-lifecycle";
import { hasNonTerminalOwnerInThread, requestWorkflowTerminalCleanup } from "@/lib/rtx/workflow-terminal-reconciler";
import { releaseContactWebResearchTargetFromRunConfig } from "@/lib/workflows/contact-web-research-target";
import { releaseNetworkSnowballTargetForRun } from "@/lib/workflows/network-snowball-target";
import { hasRunEnded } from "@/lib/workflows/run-end-notice";

const CALL_TIMEOUT_MS = 10_000;
const BROWSER_CALL_TIMEOUT_MS = 60_000;
/** After this time a click ends no session any more, and the person gets an answer. */
export const CLICK_COUNTS_MS = 20_000;

const STEP_STATUS = {
  ended: "completed", unknown: "pending", shared: "skipped", no_session: "skipped",
} as const satisfies Record<CancelledAgent, string>;

export type CancelRunAtWorkResult =
  | { status: "cancelled"; agent: CancelledAgent }
  | { status: "not_at_work" | "being_handed_over" | "already_ended" };

const withTimeout = (fetchImpl: typeof fetch, ms: number): typeof fetch =>
  (url, init) => fetchImpl(url, { ...init, signal: AbortSignal.timeout(ms) });

function storeEnd(runId: string): CancelRunAtWorkResult["status"] {
  return db.transaction(() => {
    const run = getWorkflowRun(runId);
    const handOverStart = readHandOverStart(run?.config);
    if (!run || handOverStart === null) return "not_at_work";
    if (wasCancelledAtWork(run)) return "cancelled";
    if (hasRunEnded(run)) return "already_ended";
    // The message to the agent may be on its way. After the limit, Signals was stopped before it was settled.
    const state = readWorkflowTerminalLifecycle(run.config)?.dispatch.state ?? "dispatching";
    if (state === "dispatching" && Date.now() - handOverStart < PREPARING_LIMIT_MS) return "being_handed_over";
    updateWorkflowRun(runId, {
      status: "cancelled",
      completedAt: Math.floor(Date.now() / 1000),
      errors: JSON.stringify([CANCELLED_AT_WORK]),
    });
    settleGoalOfRun(run, CANCELLED_AT_WORK, "cancelled");
    return "cancelled";
  }, { behavior: "immediate" });
}

/** Ends the session that this run recorded, and no other one. */
async function endOwnSession(runId: string, env: EnvLike, fetchImpl: typeof fetch): Promise<CancelledAgent> {
  const clickedAt = Date.now();
  const run = getWorkflowRun(runId);
  const lifecycle = readWorkflowTerminalLifecycle(run?.config);
  const own = new Set(run ? readRunSessionAliases(run) : []);
  if (!lifecycle || own.size === 0) return "no_session";

  const { workspaceSlug, threadSlug } = lifecycle.dispatch.routing;
  const boundedFetch = withTimeout(fetchImpl, CALL_TIMEOUT_MS);
  const listOwn = async (includeClosed: boolean) => {
    const { available, sessions } =
      await inspectTerminalRuntimeSessions({ workspaceSlug, threadSlug, includeClosed }, env, boundedFetch);
    return available
      ? sessions.filter((session) =>
          session.workspaceSlug === workspaceSlug && session.threadSlug === threadSlug
          && [session.id, ...(session.aliases ?? [])].some((alias) => own.has(alias)))
      : null;
  };
  // Signals sends into a thread one after the other with this, too.
  const ending = withTerminalThreadAdmission(workspaceSlug, threadSlug, async (): Promise<CancelledAgent> => {
    const open = await listOwn(false);
    if (!open || open.length > 1) return "unknown";
    if (open.length === 0) {
      // The list of open sessions leaves out a closed one and an unknown one alike.
      const all = await listOwn(true);
      return all?.length && all.every(hasTerminalSessionEnded) ? "ended" : "unknown";
    }
    // A run that can't wait joins an agent that works, so two runs can have one session.
    if (hasNonTerminalOwnerInThread(runId, lifecycle)) return "shared";
    if (Date.now() - clickedAt >= CLICK_COUNTS_MS) return "unknown";
    // Without the guard: with it, RealTimeX refuses to end a session whose turn is running.
    const result = await terminateTerminalRuntimeSession(open[0]!.id, env, boundedFetch, {
      reason: "workflow_cancelled_resumable",
    });
    return result.success && result.terminated ? "ended" : "unknown";
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLate = new Promise<CancelledAgent>((resolve) => {
    timer = setTimeout(() => resolve("unknown"), CLICK_COUNTS_MS);
  });
  return Promise.race([ending, tooLate]).finally(() => clearTimeout(timer));
}

/** Nobody waits for this. The clean-up comes last: it can send the next run into the thread. */
async function tidyUp(runId: string, env: EnvLike, fetchImpl: typeof fetch): Promise<void> {
  const run = getWorkflowRun(runId);
  if (!run) return;
  await Promise.allSettled([
    stopRunOwnedBrowserSessions(run, env, withTimeout(fetchImpl, BROWSER_CALL_TIMEOUT_MS)),
    postWorkflowCompletionThreadMessage({ id: runId }, env, fetchImpl),
  ]);
  requestWorkflowTerminalCleanup(runId, "workflow_cancelled_resumable", env, fetchImpl);
}

/** Call it only for a person who was asked before. For a run that is cancelled already, it tries again. */
export async function cancelRunAtWork(
  runId: string,
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<CancelRunAtWorkResult> {
  const status = storeEnd(runId);
  if (status !== "cancelled") return { status };
  const run = getWorkflowRun(runId)!;
  if (readCancelledAgent(run, run.steps) === "ended") return { status, agent: "ended" };

  const agent = await endOwnSession(runId, env, fetchImpl).catch((error): CancelledAgent => {
    console.warn(`[cancel-run] Could not end the session of run ${runId}:`, error);
    return "unknown";
  });
  createWorkflowStep({
    workflowRunId: runId,
    stepIndex: nextStepIndex(runId),
    stepType: "tool_call",
    status: STEP_STATUS[agent],
    tool: CANCEL_RUN_TOOL,
    output: JSON.stringify({ agent }),
    durationMs: 0,
  });
  if (agent === "ended") {
    // While the agent may still work, its browser stays reserved until the lease runs out.
    releaseContactWebResearchTargetFromRunConfig(run.config);
    releaseNetworkSnowballTargetForRun(runId);
  }
  void tidyUp(runId, env, fetchImpl).catch((error) =>
    console.warn(`[cancel-run] Clean-up after run ${runId} failed:`, error));
  return { status, agent };
}
