import { listRecentDispatchedTemplateRunsOnThread } from "@/lib/db/queries/workflows";
import type { WorkflowRun } from "@/lib/db/types";
import type { EnvLike } from "@/lib/rtx/env";
import {
  inspectTerminalRuntimeSessions,
  isTerminalRuntimeSessionBusy,
  type TerminalRuntimeSessionInspection,
  type TerminalRuntimeSessionSnapshot,
} from "@/lib/rtx/runtime-sessions";
import {
  parseWorkflowRunConfig,
  readWorkflowTerminalLifecycle,
} from "@/lib/rtx/workflow-terminal-lifecycle";

/**
 * Why a template's shared RTX thread must not receive the next dispatch (#572).
 *
 * - `previous_dispatch_unconfirmed`: the last handoff into the thread was never confirmed by the
 *   terminal (RTX `SEND_MESSAGE_OUTCOME_UNKNOWN`, relay timeout, or a process that died mid-send).
 *   The terminal may still hold that turn, and a new one there may never run. Not while
 *   that run is still live, nor once its agent has reported back (#581).
 * - `previous_dispatch_failed`: the last handoff was refused by the terminal for a non-configuration
 *   reason (`launch_failed`, relay error).
 * - `previous_dispatch_lost`: the last run that was accepted never reported back and was failed by
 *   the watchdog (`dispatch_lost`, or the overall terminal-run timeout).
 * - `dispatched_session_missing`: a run in this thread is still `running`, but RTX no longer lists
 *   the terminal session that accepted it: the thread's terminal is gone. Not while another session
 *   works in the thread (#556): a person wrote there, and RealTimeX started the agent again.
 */
export type TemplateThreadDeadReason =
  | "previous_dispatch_unconfirmed"
  | "previous_dispatch_failed"
  | "previous_dispatch_lost"
  | "dispatched_session_missing";

export type TemplateThreadLiveness =
  | { alive: true; inspectedSessions: boolean }
  | {
      alive: false;
      reason: TemplateThreadDeadReason;
      previousRunId: string;
      previousErrorCode: string | null;
      inspectedSessions: boolean;
    };

/** Dispatch failures that a new thread cannot fix; they don't make the thread suspect. */
const CONFIGURATION_DISPATCH_ERROR_CODES = new Set([
  "permission_required",
  "terminal_dispatch_required",
  "standalone",
]);

/** RTX may take a moment to list a session it just accepted a turn on. */
export const DISPATCHED_SESSION_LISTING_GRACE_MS = 2 * 60 * 1000;

function readResultErrorCode(run: Pick<WorkflowRun, "result">): string | null {
  const result = parseWorkflowRunConfig(run.result);
  return typeof result.errorCode === "string" && result.errorCode.trim()
    ? result.errorCode.trim()
    : null;
}

/** Whether a session has a turn, at work or still to be delivered, or work in the background. */
export function hasTerminalSessionWork(session: TerminalRuntimeSessionSnapshot): boolean {
  return isTerminalRuntimeSessionBusy(session) || Boolean(session.chatLinkedQueuedTurns?.length);
}

export function readRunSessionAliases(run: Pick<WorkflowRun, "config">): string[] {
  const lifecycle = readWorkflowTerminalLifecycle(run.config);
  const config = parseWorkflowRunConfig(run.config);
  const legacy =
    typeof config.rtxRuntimeSessionId === "string" ? config.rtxRuntimeSessionId.trim() : "";
  return [
    ...(lifecycle?.dispatch.session?.aliases ?? []),
    lifecycle?.dispatch.session?.id ?? "",
    legacy,
  ].flatMap((alias) => (alias.trim() ? [alias.trim()] : []));
}

/**
 * Whether an unconfirmed handoff is still in play or has been answered (#581).
 *
 * - `pending`/`running`: the run is still live under the dispatch-liveness watchdog, which fails
 *   it as `dispatch_lost` (and so marks the thread lost) if nothing is heard in its window.
 *   Replacing the thread meanwhile would strand an agent that may be working on it.
 * - `completed`: only the agent's `complete_workflow_run` completes a run, so the handoff did
 *   arrive and the thread is fine. This holds for a run failed at dispatch whose agent reported
 *   later, too (it keeps `errorCode: "launch_failed"` in its result).
 *
 * A `failed` or `cancelled` run proves no delivery: whether it was failed at dispatch (what every
 * uncertain handoff got before #581) or later, the thread stays suspect.
 */
function uncertainDispatchLiveOrReported(run: Pick<WorkflowRun, "status">): boolean {
  return run.status === "pending" || run.status === "running" || run.status === "completed";
}

function reachedDispatch(run: Pick<WorkflowRun, "config">): boolean {
  const lifecycle = readWorkflowTerminalLifecycle(run.config);
  return (lifecycle !== null && !lifecycle.dispatch.isHeldBack) || readRunSessionAliases(run).length > 0;
}

/** RealTimeX took the run and named a session for it. */
function isAccepted(run: Pick<WorkflowRun, "config">): boolean {
  const lifecycle = readWorkflowTerminalLifecycle(run.config);
  return (!lifecycle || lifecycle.dispatch.state === "accepted") && readRunSessionAliases(run).length > 0;
}

/** Why the hand-off of this run says that its thread may be dead; null when it doesn't. */
function readHandOffFailure(
  run: Pick<WorkflowRun, "status" | "config" | "result">,
): Exclude<TemplateThreadDeadReason, "dispatched_session_missing"> | null {
  const errorCode = readResultErrorCode(run);
  if (errorCode === "dispatch_lost" || parseWorkflowRunConfig(run.result).timedOut === true) {
    return "previous_dispatch_lost";
  }
  const state = readWorkflowTerminalLifecycle(run.config)?.dispatch.state;
  if (state === "uncertain" && !uncertainDispatchLiveOrReported(run)) {
    return "previous_dispatch_unconfirmed";
  }
  if (state === "dispatching" && run.status !== "pending" && run.status !== "running") {
    return "previous_dispatch_unconfirmed";
  }
  return state === "failed" && !CONFIGURATION_DISPATCH_ERROR_CODES.has(errorCode ?? "")
    ? "previous_dispatch_failed"
    : null;
}

/** An agent got this run, and nothing says that it was lost there. */
export function reachedItsAgent(run: Pick<WorkflowRun, "status" | "config" | "result">): boolean {
  return isAccepted(run) && readHandOffFailure(run) === null;
}

/**
 * Judge whether a template's dedicated thread is fit to receive a dispatch, before anything is sent.
 *
 * Signals' own run records decide first; that costs one local query. RTX is asked only when a run
 * in the thread is still `running` on an accepted session, also before a failed hand-off of another
 * run gives the thread up, and then only with the read-only
 * `GET /cli/list-terminal-sessions` for that one thread. Nothing is ever sent to the terminal. An
 * unreadable session list keeps the thread, the same as a transient thread-lookup failure does.
 */
export async function assessTemplateThreadLiveness(
  input: {
    templateId: string;
    workspaceSlug: string;
    threadSlug: string;
    /** The run about to be dispatched; it is not evidence about the thread. */
    excludeRunId?: string;
    /** Asks RealTimeX for the thread's sessions, so that a caller who needs them too asks once. */
    inspect?: (threadSlug: string) => Promise<TerminalRuntimeSessionInspection>;
  },
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch,
  nowMs = Date.now(),
): Promise<TemplateThreadLiveness> {
  // Newest handoff first, and only runs that were handed to the thread.
  const runs = listRecentDispatchedTemplateRunsOnThread(input.templateId, input.threadSlug).filter(
    (run) => run.id !== input.excludeRunId,
  );

  const inspect = () =>
    input.inspect
      ? input.inspect(input.threadSlug)
      : inspectTerminalRuntimeSessions(
          { workspaceSlug: input.workspaceSlug, threadSlug: input.threadSlug, includeClosed: false },
          env,
          fetchImpl,
        );

  const lastDispatched = runs.find(reachedDispatch);
  const lastFailure = lastDispatched ? readHandOffFailure(lastDispatched) : null;
  if (lastDispatched && lastFailure) {
    // The thread still belongs to an agent that works for another run there, and a new thread would put
    // a second agent beside it (#556). No answer counts as work.
    const isShared = runs.some(
      (run) => run.id !== lastDispatched.id && run.status === "running" && isAccepted(run),
    );
    const inspection = isShared ? await inspect() : null;
    if (inspection && (!inspection.available || inspection.sessions.some(hasTerminalSessionWork))) {
      return { alive: true, inspectedSessions: true };
    }
    return {
      alive: false,
      reason: lastFailure,
      previousRunId: lastDispatched.id,
      previousErrorCode: readResultErrorCode(lastDispatched),
      inspectedSessions: inspection !== null,
    };
  }

  const runningOnSession = runs.filter((run) => {
    if (run.status !== "running") return false;
    if (!isAccepted(run)) return false;
    const lifecycle = readWorkflowTerminalLifecycle(run.config);
    const acceptedAtMs =
      lifecycle?.dispatch.settledAt ?? lifecycle?.dispatch.startedAt ?? (run.startedAt ?? 0) * 1000;
    return nowMs - acceptedAtMs >= DISPATCHED_SESSION_LISTING_GRACE_MS;
  });
  if (runningOnSession.length === 0) return { alive: true, inspectedSessions: false };

  const inspection = await inspect();
  if (!inspection.available) return { alive: true, inspectedSessions: true };

  const listed = new Set(
    inspection.sessions.flatMap((session) => [session.id, ...(session.aliases ?? [])]),
  );
  const orphan = runningOnSession.find(
    (run) => !readRunSessionAliases(run).some((alias) => listed.has(alias)),
  );
  if (orphan && !inspection.sessions.some(hasTerminalSessionWork)) {
    return {
      alive: false,
      reason: "dispatched_session_missing",
      previousRunId: orphan.id,
      previousErrorCode: readResultErrorCode(orphan),
      inspectedSessions: true,
    };
  }
  return { alive: true, inspectedSessions: true };
}
