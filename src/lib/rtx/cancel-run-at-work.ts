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
  type TerminalRuntimeSessionSnapshot,
} from "@/lib/rtx/runtime-sessions";
import { readRunSessionAliases } from "@/lib/rtx/template-thread-liveness";
import { settleGoalOfRun } from "@/lib/rtx/waiting-runs";
import { postWorkflowCompletionThreadMessage } from "@/lib/rtx/workflow-completion-thread";
import { readWorkflowTerminalLifecycle } from "@/lib/rtx/workflow-terminal-lifecycle";
import { getRtxRuntimeSessionIdFromRunConfig } from "@/lib/rtx/workflow-run-refs";
import { hasNonTerminalOwnerInThread, requestWorkflowTerminalCleanup } from "@/lib/rtx/workflow-terminal-reconciler";
import { giveBackResearchTab } from "@/lib/workflows/contact-web-research-tab";
import { releaseContactWebResearchTargetFromRunConfig } from "@/lib/workflows/contact-web-research-target";
import { releaseNetworkSnowballTargetForRun } from "@/lib/workflows/network-snowball-target";
import { hasRunEnded } from "@/lib/workflows/run-end-notice";

const CALL_TIMEOUT_MS = 10_000;
const BROWSER_CALL_TIMEOUT_MS = 60_000;
/** After this time a click ends no session any more, and the person gets an answer. */
export const CLICK_COUNTS_MS = 20_000;

const CLEANUP_REASON = "workflow_cancelled_resumable";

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
    settleGoalOfRun(run, CANCELLED_AT_WORK, "cancelled_at_work");
    return "cancelled";
  }, { behavior: "immediate" });
}

/** RealTimeX names a session by the id of its terminal, with and without this prefix. */
const withoutPrefix = (id: string) => id.trim().replace(/^cli-agent:/, "");

/**
 * Ends the session that RealTimeX named when it took the run, and no other one. A session that continues
 * it has its activity card, but may be at work for the person by now.
 */
async function endOwnSession(runId: string, env: EnvLike, fetchImpl: typeof fetch): Promise<CancelledAgent> {
  const clickedAt = Date.now();
  const run = getWorkflowRun(runId);
  const lifecycle = readWorkflowTerminalLifecycle(run?.config);
  // Not the session in the lifecycle: the clean-up replaces it with one that continues it.
  const recorded = withoutPrefix(getRtxRuntimeSessionIdFromRunConfig(run?.config) ?? "");
  if (!run || !lifecycle || !recorded) return "no_session";

  const isOwn = (session: TerminalRuntimeSessionSnapshot) =>
    (session.ownIds ?? [session.id]).some((id) => withoutPrefix(id) === recorded);
  /** The agent may go on with the run in another session that shares something with its own. */
  const isContinued = (sessions: TerminalRuntimeSessionSnapshot[]) => {
    const shared = new Set([
      ...readRunSessionAliases(run),
      ...sessions.flatMap((session) => (isOwn(session) ? (session.aliases ?? []) : [])),
    ]);
    return sessions.some((session) =>
      !isOwn(session) && !hasTerminalSessionEnded(session)
      && (session.aliases ?? []).some((alias) => shared.has(alias)));
  };

  const { workspaceSlug, threadSlug } = lifecycle.dispatch.routing;
  const boundedFetch = withTimeout(fetchImpl, CALL_TIMEOUT_MS);
  const listThread = async (includeClosed: boolean) => {
    const { available, sessions } =
      await inspectTerminalRuntimeSessions({ workspaceSlug, threadSlug, includeClosed }, env, boundedFetch);
    return available
      ? sessions.filter((session) =>
          session.workspaceSlug === workspaceSlug && session.threadSlug === threadSlug)
      : null;
  };
  let wasAskedToEnd = false;
  // Signals sends into a thread one after the other with this, too.
  const ending = withTerminalThreadAdmission(workspaceSlug, threadSlug, async (): Promise<CancelledAgent> => {
    const open = await listThread(false);
    const own = open?.filter(isOwn) ?? [];
    if (!open || own.length > 1) return "unknown";
    if (own.length === 0) {
      // Any open one may have taken over: RealTimeX can start a new agent with a briefing, which shares
      // nothing with the old one.
      if (open.length > 0) return "unknown";
      // The list of open sessions leaves out a closed one and an unknown one alike.
      const all = (await listThread(true)) ?? [];
      const closed = all.filter(isOwn);
      if (closed.length === 0 || !closed.every(hasTerminalSessionEnded) || isContinued(all)) return "unknown";
      // A new agent can have started since the first list. The full list can't tell: it also has old sessions
      // from RealTimeX's history, whose status needn't say that they have ended.
      return (await listThread(false))?.length === 0 ? "ended" : "unknown";
    }
    // A run that can't wait joins an agent that works, so two runs can have one session.
    if (hasNonTerminalOwnerInThread(runId, lifecycle)) return "shared";
    if (Date.now() - clickedAt >= CLICK_COUNTS_MS) return "unknown";
    wasAskedToEnd = true;
    // Without the guard: with it, RealTimeX refuses to end a session whose turn is running.
    const result = await terminateTerminalRuntimeSession(own[0]!.id, env, boundedFetch, {
      reason: CLEANUP_REASON,
    });
    return result.success && result.terminated && !isContinued(open) ? "ended" : "unknown";
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLate = new Promise<CancelledAgent>((resolve) => {
    timer = setTimeout(() => resolve("unknown"), CLICK_COUNTS_MS);
  });
  const agent = await Promise.race([ending, tooLate]).finally(() => clearTimeout(timer));
  // For "unknown", the page asks the person to stop the agent, and here that would be the other run's.
  return agent === "unknown" && !wasAskedToEnd && hasNonTerminalOwnerInThread(runId, lifecycle) ? "shared" : agent;
}

/** Stores the outcome of a try, and returns the one that counts: once ended, the session stays ended. */
function storeOutcome(runId: string, agent: CancelledAgent): CancelledAgent {
  return db.transaction(() => {
    const run = getWorkflowRun(runId);
    if (run && readCancelledAgent(run, run.steps) === "ended") return "ended";
    createWorkflowStep({
      workflowRunId: runId,
      stepIndex: nextStepIndex(runId),
      stepType: "tool_call",
      status: STEP_STATUS[agent],
      tool: CANCEL_RUN_TOOL,
      output: JSON.stringify({ agent }),
      durationMs: 0,
    });
    return agent;
  }, { behavior: "immediate" });
}

/** Nobody waits for this. The clean-up comes last: it can send the next run into the thread. */
async function tidyUp(runId: string, env: EnvLike, fetchImpl: typeof fetch): Promise<void> {
  const run = getWorkflowRun(runId);
  if (!run) return;
  await Promise.allSettled([
    stopRunOwnedBrowserSessions(run, env, withTimeout(fetchImpl, BROWSER_CALL_TIMEOUT_MS)),
    postWorkflowCompletionThreadMessage({ id: runId }, env, fetchImpl),
  ]);
  // Asked once, it goes on by itself. Asking again would change the run, like a sign of its agent.
  const cleanup = readWorkflowTerminalLifecycle(getWorkflowRun(runId)?.config)?.cleanup;
  if (cleanup?.state === "released" || cleanup?.reason === CLEANUP_REASON) return;
  requestWorkflowTerminalCleanup(runId, CLEANUP_REASON, env, fetchImpl);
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

  const outcome = await endOwnSession(runId, env, fetchImpl).catch((error): CancelledAgent => {
    console.warn(`[cancel-run] Could not end the session of run ${runId}:`, error);
    return "unknown";
  });
  const agent = storeOutcome(runId, outcome);
  if (agent === "ended") {
    // While the agent may still work, its browser stays reserved until the lease runs out.
    await giveBackResearchTab(runId, env, fetchImpl);
    releaseContactWebResearchTargetFromRunConfig(run.config);
    releaseNetworkSnowballTargetForRun(runId);
  }
  void tidyUp(runId, env, fetchImpl).catch((error) =>
    console.warn(`[cancel-run] Clean-up after run ${runId} failed:`, error));
  return { status, agent };
}
