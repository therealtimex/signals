import {
  getRtxRuntimeSessionIdFromRunConfig,
} from "@/lib/agents/run-template-via-rtx";
import { settleFailedGoalTacticDispatch } from "@/lib/workflows/goal-tactic-dispatch-outcome";
import {
  createWorkflowStep,
  failActiveWorkflowRunIfUnchanged,
  getLatestWorkflowStepCreatedAt,
  getWorkflowRun,
  listActiveContactWebResearchRuns,
  listActiveUncertainScopeHoldRuns,
  listRunningTerminalAgentWorkflowRuns,
  nextStepIndex,
} from "@/lib/db/queries/workflows";
import type { WorkflowRun } from "@/lib/db/types";
import { getOrgValuesSavedAt } from "@/lib/db/queries/orgs";
import type { EnvLike } from "@/lib/rtx/env";
import {
  formatDeferredTerminalTeardownNote,
  type BrowserSessionTeardownResult,
} from "@/lib/rtx/resource-teardown";
import { stopRunOwnedBrowserSessions } from "@/lib/rtx/run-browser-teardown";
import { isKnownIdle } from "@/lib/rtx/run-thread";
import {
  hasTerminalSessionEnded,
  inspectTerminalRuntimeSessions,
  isTerminalRuntimeSessionBusy,
  type TerminalRuntimeSessionInspection,
  type TerminalRuntimeSessionSnapshot,
} from "@/lib/rtx/runtime-sessions";
import { requestWorkflowTerminalCleanup } from "@/lib/rtx/workflow-terminal-reconciler";
import {
  parseWorkflowRunConfig,
  readWorkflowTerminalLifecycle,
} from "@/lib/rtx/workflow-terminal-lifecycle";
import {
  DEFAULT_WORKFLOW_DISPATCH_LIVENESS_TIMEOUT_MS,
  WORKFLOW_DISPATCH_LIVENESS_TIMEOUT_ENV,
  getWorkflowRunHeartbeatAtMs,
  resolveWorkflowDispatchLivenessTimeoutMs,
} from "@/lib/rtx/workflow-run-heartbeat";
import { postWorkflowCompletionThreadMessage } from "@/lib/rtx/workflow-completion-thread";
import { giveBackResearchTab } from "@/lib/workflows/contact-web-research-tab";
import { releaseContactWebResearchTargetFromRunConfig } from "@/lib/workflows/contact-web-research-target";
import { isContactNurtureTemplateConfig } from "@/lib/workflows/contact-relationship-nurture";
import { releaseNetworkSnowballTargetForRun } from "@/lib/workflows/network-snowball-target";
import { SNOWBALL_IDENTITY_SCOPE_TOKEN_CONFIG_KEY } from "@/lib/workflows/snowball-identity-evidence";
import { WRITING_SCOPE_TOKEN_CONFIG_KEY } from "@/lib/writing/writing-scope-token";
import {
  COMPANY_ENRICHMENT_SILENCE_MS,
  COMPANY_ENRICHMENT_SILENT_SUMMARY,
  DEFAULT_WORKFLOW_TERMINAL_RUN_TIMEOUT_MS,
  DISPATCH_LOST_ERROR_CODE,
  DISPATCH_LOST_SCOPED_SUMMARY,
  DISPATCH_LOST_SUMMARY,
  TERMINAL_RUN_TIMEOUT_SUMMARY,
  UNCERTAIN_DISPATCH_SCOPE_HOLD_CONFIG_KEY,
  WORKFLOW_TERMINAL_RUN_TIMEOUT_ENV,
  resolveWorkflowTerminalRunTimeoutMs,
} from "@/lib/rtx/workflow-run-watchdog-markers";

export {
  DEFAULT_WORKFLOW_TERMINAL_RUN_TIMEOUT_MS,
  WORKFLOW_TERMINAL_RUN_TIMEOUT_ENV,
  resolveWorkflowTerminalRunTimeoutMs,
};

export {
  DEFAULT_WORKFLOW_DISPATCH_LIVENESS_TIMEOUT_MS,
  DISPATCH_LOST_ERROR_CODE,
  WORKFLOW_DISPATCH_LIVENESS_TIMEOUT_ENV,
  getWorkflowRunHeartbeatAtMs,
  resolveWorkflowDispatchLivenessTimeoutMs,
};

/**
 * Deadline for each RTX call the dispatch-liveness watchdog awaits: the session listing it makes
 * per thread, and the completion message it posts when it releases a run. A listing that hangs
 * counts as unavailable and a post that hangs as not posted, so neither the maintenance pass nor the
 * web-research route can wait on RTX indefinitely; the pass still reaches terminal cleanup and the
 * next interval retries.
 */
export const DEFAULT_WORKFLOW_DISPATCH_INSPECTION_TIMEOUT_MS = 15_000;
export const WORKFLOW_DISPATCH_INSPECTION_TIMEOUT_ENV = "WORKFLOW_DISPATCH_INSPECTION_TIMEOUT_MS";

const TIMEOUT_SUMMARY = TERMINAL_RUN_TIMEOUT_SUMMARY;

/**
 * The run config with its scopes revoked, for a watchdog that is failing the run (#581), or
 * `undefined` when there is nothing to revoke.
 *
 * Only a run kept live after an uncertain handoff while holding a scope is revoked here, and only
 * while its dispatch is still recorded as uncertain: a dispatch later recorded as accepted ends as
 * an accepted run does today. Revoking means deleting the stored hashes, so the plaintext tokens in
 * the run's brief verify against nothing.
 */
export function revokeUncertainDispatchScopes(runConfig: string | null): string | undefined {
  if (!isUncertainDispatchScopeHold(runConfig)) return undefined;
  const revoked = { ...parseWorkflowRunConfig(runConfig) };
  delete revoked[WRITING_SCOPE_TOKEN_CONFIG_KEY];
  delete revoked[SNOWBALL_IDENTITY_SCOPE_TOKEN_CONFIG_KEY];
  delete revoked[UNCERTAIN_DISPATCH_SCOPE_HOLD_CONFIG_KEY];
  return JSON.stringify(revoked);
}

/** A scoped run kept live after an uncertain handoff whose dispatch is still recorded as uncertain. */
function isUncertainDispatchScopeHold(runConfig: string | null): boolean {
  return (
    parseWorkflowRunConfig(runConfig)[UNCERTAIN_DISPATCH_SCOPE_HOLD_CONFIG_KEY] === true &&
    readWorkflowTerminalLifecycle(runConfig)?.dispatch.state === "uncertain"
  );
}

export function isWorkflowRunTerminalTimeout(
  run: Pick<WorkflowRun, "status" | "startedAt" | "updatedAt">,
  nowMs = Date.now(),
  timeoutMs = DEFAULT_WORKFLOW_TERMINAL_RUN_TIMEOUT_MS,
): boolean {
  if (run.status !== "running") return false;
  const anchorSec = run.startedAt ?? run.updatedAt;
  if (!anchorSec || anchorSec <= 0) return false;
  return nowMs - anchorSec * 1000 >= timeoutMs;
}

export async function releaseTimedOutWorkflowTerminalRun(
  runId: string,
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<{
  released: boolean;
  runId: string;
  reason?: string;
  message?: string;
}> {
  const run = getWorkflowRun(runId);
  if (!run || run.status !== "running") {
    return { released: false, runId, reason: "not_running" };
  }

  const runtimeSessionId = getRtxRuntimeSessionIdFromRunConfig(run.config)?.trim() || null;
  const terminalLifecycle = readWorkflowTerminalLifecycle(run.config);
  if (!runtimeSessionId && !terminalLifecycle) {
    return { released: false, runId, reason: "no_terminal_session" };
  }

  const timeoutMs = resolveWorkflowTerminalRunTimeoutMs(env);
  if (!isWorkflowRunTerminalTimeout(run, Date.now(), timeoutMs)) {
    return { released: false, runId, reason: "not_timed_out" };
  }
  return endTerminalRun(run, { summary: TIMEOUT_SUMMARY }, env, fetchImpl);
}

/** Fail a run that nobody ended, and release its terminal and its agent's own browsers. */
async function endTerminalRun(
  run: WorkflowRun,
  result: { summary: string; message?: string },
  env: EnvLike,
  fetchImpl: typeof fetch,
): Promise<{ released: boolean; runId: string; reason?: string; message?: string }> {
  const runId = run.id;
  const { summary } = result;
  const completedAt = Math.floor(Date.now() / 1000);
  // Only if the run is still as read: another release (another process, or the dispatch-liveness
  // sweep in the same pass) may have failed it, or the run may have finished, since.
  // The scopes go in the same write that fails the run (#581).
  const revokedConfig = revokeUncertainDispatchScopes(run.config);
  const updated = failActiveWorkflowRunIfUnchanged(run.id, run.updatedAt, {
    completedAt,
    errors: JSON.stringify([summary]),
    result: JSON.stringify({ ...result, timedOut: true }),
    ...(revokedConfig !== undefined ? { config: revokedConfig } : {}),
  });
  if (!updated) {
    return { released: false, runId, reason: "changed_concurrently" };
  }
  // A failed goal-tactic dispatch run leaves no in-progress goal or open task behind (#623).
  settleFailedGoalTacticDispatch(updated);

  // Bounded like the dispatch-liveness release: this runs inside the always-on maintenance pass,
  // and a hung RTX must not keep that pass from reaching cleanup replay. The run is already failed.
  // Each call has its own deadline, so one that hangs never reports the other as failed.
  const [browserSessionTeardown, completionThreadMessage] = await Promise.all([
    withRtxDeadline(
      (boundedFetch) => stopRunOwnedBrowserSessions(run, env, boundedFetch),
      (deadlineMs): BrowserSessionTeardownResult => ({
        stopped: [],
        failed: [{ sessionName: "*", error: `RTX did not answer within ${deadlineMs} ms` }],
      }),
      env,
      fetchImpl,
    ),
    withRtxDeadline(
      (boundedFetch) =>
        postWorkflowCompletionThreadMessage(updated, env, boundedFetch),
      () => ({ posted: false }),
      env,
      fetchImpl,
    ),
    giveBackResearchTab(run.id, env, fetchImpl),
  ]);
  releaseContactWebResearchTargetFromRunConfig(run.config);
  releaseNetworkSnowballTargetForRun(run.id);
  // After the release: the clean-up sends the next waiting run, which needs the browser.
  const terminalSessionTeardown = requestWorkflowTerminalCleanup(
    updated.id,
    "workflow_timed_out_resumable",
    env,
    fetchImpl,
  );

  const teardownNote = formatDeferredTerminalTeardownNote({
    terminal: terminalSessionTeardown,
    browser: browserSessionTeardown,
  });

  return {
    released: true,
    runId,
    message: [
      summary,
      teardownNote.trim(),
      completionThreadMessage.posted ? "Report posted to the run's thread." : "",
    ]
      .filter(Boolean)
      .join(" "),
  };
}

// ── Dispatch liveness (#572) ──────────────────────────────────────────────

export function resolveWorkflowDispatchInspectionTimeoutMs(env: EnvLike = process.env): number {
  const parsed = Number.parseInt(env[WORKFLOW_DISPATCH_INSPECTION_TIMEOUT_ENV] ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_WORKFLOW_DISPATCH_INSPECTION_TIMEOUT_MS;
}

export function isWorkflowRunDispatchLivenessExpired(
  run: Pick<WorkflowRun, "status" | "config" | "createdAt" | "startedAt" | "updatedAt">,
  latestStepCreatedAtSec: number | null,
  nowMs = Date.now(),
  timeoutMs = DEFAULT_WORKFLOW_DISPATCH_LIVENESS_TIMEOUT_MS,
): boolean {
  if (run.status !== "pending" && run.status !== "running") return false;
  const heartbeatMs = getWorkflowRunHeartbeatAtMs(run, latestStepCreatedAtSec);
  if (heartbeatMs <= 0) return false;
  return nowMs - heartbeatMs >= timeoutMs;
}

function hasConfigBlock(run: WorkflowRun, key: "companyEnrichment" | "contactWebResearch"): boolean {
  const block = parseWorkflowRunConfig(run.config)[key];
  return typeof block === "object" && block !== null;
}

type RunTerminalRef = {
  workspaceSlug: string;
  threadSlug: string;
  aliases: string[];
};

function readRunTerminalRef(run: Pick<WorkflowRun, "config">): RunTerminalRef | null {
  const lifecycle = readWorkflowTerminalLifecycle(run.config);
  const config = parseWorkflowRunConfig(run.config);
  const legacySessionId =
    typeof config.rtxRuntimeSessionId === "string" ? config.rtxRuntimeSessionId.trim() : "";
  const aliases = [
    ...(lifecycle?.dispatch.session?.aliases ?? []),
    lifecycle?.dispatch.session?.id ?? "",
    legacySessionId,
  ].flatMap((alias) => (alias.trim() ? [alias.trim()] : []));
  const workspaceSlug =
    lifecycle?.dispatch.routing.workspaceSlug ||
    (typeof config.rtxWorkspaceSlug === "string" ? config.rtxWorkspaceSlug : "");
  const threadSlug =
    lifecycle?.dispatch.routing.threadSlug ||
    (typeof config.rtxThreadSlug === "string" ? config.rtxThreadSlug : "");
  // An uncertain dispatch never learned its session (RTX returned no descriptor), but it knows its
  // thread, so the watchdog can still ask RTX about that thread (#581).
  const uncertain = lifecycle?.dispatch.state === "uncertain";
  if ((aliases.length === 0 && !uncertain) || !workspaceSlug.trim() || !threadSlug.trim()) {
    return null;
  }
  return {
    workspaceSlug: workspaceSlug.trim(),
    threadSlug: threadSlug.trim(),
    aliases: [...new Set(aliases)],
  };
}

type ThreadInspectionCache = Map<string, Promise<TerminalRuntimeSessionInspection>>;

/**
 * Run one RTX call with the watchdog deadline: the request is aborted and `onTimeout()` answered
 * once the deadline passes, even if the call ignores the abort signal.
 */
async function withRtxDeadline<T>(
  call: (boundedFetch: typeof fetch) => Promise<T>,
  onTimeout: (timeoutMs: number) => T,
  env: EnvLike,
  fetchImpl: typeof fetch,
): Promise<T> {
  const timeoutMs = resolveWorkflowDispatchInspectionTimeoutMs(env);
  const controller = new AbortController();
  const boundedFetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    fetchImpl(input, { ...init, signal: controller.signal })) as typeof fetch;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(onTimeout(timeoutMs));
    }, timeoutMs);
  });
  try {
    return await Promise.race([call(boundedFetch), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** List one thread's sessions, giving up (as unavailable) once the deadline passes. */
function inspectThreadSessionsWithDeadline(
  ref: RunTerminalRef,
  env: EnvLike,
  fetchImpl: typeof fetch,
  includeClosed = false,
): Promise<TerminalRuntimeSessionInspection> {
  return withRtxDeadline(
    (boundedFetch) =>
      inspectTerminalRuntimeSessions(
        { workspaceSlug: ref.workspaceSlug, threadSlug: ref.threadSlug, includeClosed },
        env,
        boundedFetch,
      ),
    (timeoutMs) => ({
      available: false,
      sessions: [],
      guardedTerminationVersion: null,
      unavailableReason: "request_failed",
      error: `Listing terminal sessions timed out after ${timeoutMs} ms`,
    }),
    env,
    fetchImpl,
  );
}

function inspectThreadOnce(
  ref: RunTerminalRef,
  cache: ThreadInspectionCache,
  env: EnvLike,
  fetchImpl: typeof fetch,
): Promise<TerminalRuntimeSessionInspection> {
  const key = `${ref.workspaceSlug}\u0000${ref.threadSlug}`;
  let inspection = cache.get(key);
  if (!inspection) {
    inspection = inspectThreadSessionsWithDeadline(ref, env, fetchImpl);
    cache.set(key, inspection);
  }
  return inspection;
}

/**
 * Whether RealTimeX says for certain that nobody works for this run (#388): every open terminal of its
 * thread is idle, and its own terminal is one of them or is listed as ended. The list of open terminals
 * leaves a closed one out just like one it doesn't know, so only the list with the closed ones tells
 * them apart. No answer, an unknown state and a terminal that isn't listed at all are a no, and so is a
 * turn that ended less than `quietMs` ago in one of the open terminals: its agent worked until then.
 */
async function isRunTerminalAtRest(
  run: WorkflowRun,
  cache: ThreadInspectionCache,
  env: EnvLike,
  fetchImpl: typeof fetch,
  quietMs = 0,
): Promise<boolean> {
  const ref = readRunTerminalRef(run);
  if (!ref || ref.aliases.length === 0) return false;
  const ownAliases = new Set(ref.aliases);
  const isOwn = (session: TerminalRuntimeSessionSnapshot) =>
    [session.id, ...(session.aliases ?? [])].some((alias) => ownAliases.has(alias));

  const open = await inspectThreadOnce(ref, cache, env, fetchImpl);
  if (!open.available || !open.sessions.every(isKnownIdle)) return false;
  const quietSince = Date.now() - quietMs;
  if (open.sessions.some((session) => (session.lastTurnCompleteAtMs ?? 0) > quietSince)) return false;
  if (open.sessions.some(isOwn)) return true;

  const all = await inspectThreadSessionsWithDeadline(ref, env, fetchImpl, true);
  const own = all.sessions.filter(isOwn);
  return own.length > 0 && own.every((session) => hasTerminalSessionEnded(session) || isKnownIdle(session));
}

/**
 * What the run's own terminal session is doing — the one RTX-side heartbeat.
 *
 * One read-only `GET /cli/list-terminal-sessions` per thread; nothing is sent to the terminal. A
 * busy session counts for every run in it. RealTimeX hands a new run to an agent that works already
 * and then names only the newest turn, so its answer is the same whether the older run is over or
 * the agent has both in hand (#556). An older run that is really over ends once the session is idle,
 * or at the terminal-run timeout.
 *
 * `unknown` when RTX was asked and did not answer (an error, a relay failure, the deadline): a
 * transient outage is not evidence that the terminal is idle. `idle` when Signals has no RTX API
 * at all, since nothing there can be holding the turn.
 *
 * An uncertain dispatch recorded no session (#581), so its run is placed by its thread: `busy`
 * when any session in that thread is busy.
 */
async function inspectRunTerminalActivity(
  run: WorkflowRun,
  cache: ThreadInspectionCache,
  env: EnvLike,
  fetchImpl: typeof fetch,
): Promise<"busy" | "idle" | "unknown"> {
  const ref = readRunTerminalRef(run);
  if (!ref) return "idle";

  const ownAliases = new Set(ref.aliases);
  // A run with no known session (an uncertain dispatch) can only be placed by its thread.
  const threadOnly = ownAliases.size === 0;

  const { available, sessions, unavailableReason } = await inspectThreadOnce(ref, cache, env, fetchImpl);
  if (!available) return unavailableReason === "not_configured" ? "idle" : "unknown";
  if (threadOnly) {
    return sessions.some((candidate) => isTerminalRuntimeSessionBusy(candidate)) ? "busy" : "idle";
  }
  const session = sessions.find((candidate) =>
    [candidate.id, ...(candidate.aliases ?? [])].some((alias) => ownAliases.has(alias)),
  );
  return isTerminalRuntimeSessionBusy(session) ? "busy" : "idle";
}

export type LostWorkflowDispatchOutcome = {
  released: boolean;
  runId: string;
  reason?:
    | "not_found"
    | "not_active"
    | "not_contact_research"
    | "heartbeat_recent"
    | "terminal_busy"
    | "terminal_inspection_unavailable"
    | "changed_concurrently";
  message?: string;
};

/**
 * #645: stop the browser sessions an agent created from a lost nurture run's thread, once, bounded
 * like the other RealTimeX calls in this pass. Nurture runs share their template's thread, so this
 * can include a session an earlier nurture run's agent made there, but stops nothing while another
 * run still uses the thread. The same for web research, if its terminal is certainly idle or closed
 * (#388); otherwise the late check stops them once they are quiet. Resolves to null for any other run.
 * Never rejects: the run is already failed.
 */
function ownedBrowserTeardownForLostRun(
  run: WorkflowRun,
  isResearchAtRest: boolean,
  env: EnvLike,
  fetchImpl: typeof fetch,
): Promise<BrowserSessionTeardownResult | null> {
  const config = parseWorkflowRunConfig(run.config);
  if (!isResearchAtRest && !isContactNurtureTemplateConfig(config)) return Promise.resolve(null);
  return withRtxDeadline(
    (boundedFetch) =>
      stopRunOwnedBrowserSessions(run, env, boundedFetch),
    (deadlineMs): BrowserSessionTeardownResult => ({
      stopped: [],
      failed: [{ sessionName: "*", error: `RTX did not answer within ${deadlineMs} ms` }],
    }),
    env,
    fetchImpl,
  ).catch(() => null);
}

async function releaseLostWorkflowDispatchFromSnapshot(
  run: WorkflowRun,
  cache: ThreadInspectionCache,
  timeoutMs: number,
  env: EnvLike,
  fetchImpl: typeof fetch,
): Promise<LostWorkflowDispatchOutcome> {
  let latestStepAt = getLatestWorkflowStepCreatedAt(run.id);
  if (!isWorkflowRunDispatchLivenessExpired(run, latestStepAt, Date.now(), timeoutMs)) {
    return { released: false, runId: run.id, reason: "heartbeat_recent" };
  }
  const activity = await inspectRunTerminalActivity(run, cache, env, fetchImpl);
  if (activity === "busy") {
    return { released: false, runId: run.id, reason: "terminal_busy" };
  }
  // RTX could not say whether the terminal is still on this run. Hold it rather than fail a healthy
  // run during an outage; a re-dispatch could not reach RTX either. The overall terminal-run
  // timeout still bounds the hold, so an RTX that never answers again cannot pin the contact.
  if (
    activity === "unknown" &&
    !isWorkflowRunDispatchLivenessExpired(
      run,
      latestStepAt,
      Date.now(),
      Math.max(timeoutMs, resolveWorkflowTerminalRunTimeoutMs(env)),
    )
  ) {
    return { released: false, runId: run.id, reason: "terminal_inspection_unavailable" };
  }

  // Asked before the run ends, because its terminal is released then.
  const isResearchAtRest =
    hasConfigBlock(run, "contactWebResearch") &&
    (await isRunTerminalAtRest(run, cache, env, fetchImpl));
  // A step that came in while RealTimeX was asked wins. A change of the run itself is noticed by the write below.
  latestStepAt = getLatestWorkflowStepCreatedAt(run.id);
  if (!isWorkflowRunDispatchLivenessExpired(run, latestStepAt, Date.now(), timeoutMs)) {
    return { released: false, runId: run.id, reason: "heartbeat_recent" };
  }

  const lastHeartbeatAt = Math.floor(getWorkflowRunHeartbeatAtMs(run, latestStepAt) / 1000);
  const completedAt = Math.floor(Date.now() / 1000);
  const previousResult = parseWorkflowRunConfig(run.result);
  // A scoped run kept live after an uncertain handoff (#581): its scopes are revoked in the same
  // write that fails it, and it gets a summary that does not talk about research.
  const scopeHold = isUncertainDispatchScopeHold(run.config);
  const revokedConfig = revokeUncertainDispatchScopes(run.config);
  const summary = scopeHold ? DISPATCH_LOST_SCOPED_SUMMARY : DISPATCH_LOST_SUMMARY;
  const updated = failActiveWorkflowRunIfUnchanged(run.id, run.updatedAt, {
    completedAt,
    errors: JSON.stringify([summary]),
    errorItems: 1,
    ...(revokedConfig !== undefined ? { config: revokedConfig } : {}),
    result: JSON.stringify({
      ...previousResult,
      summary,
      message: summary,
      errorCode: DISPATCH_LOST_ERROR_CODE,
      dispatchLost: true,
      timedOut: true,
      lastHeartbeatAt,
      livenessTimeoutMs: timeoutMs,
    }),
  });
  if (!updated) {
    return { released: false, runId: run.id, reason: "changed_concurrently" };
  }
  // A failed goal-tactic dispatch run leaves no in-progress goal or open task behind (#623).
  settleFailedGoalTacticDispatch(updated);

  createWorkflowStep({
    workflowRunId: run.id,
    stepIndex: nextStepIndex(run.id),
    stepType: "error",
    status: "failed",
    tool: "workflow_dispatch_watchdog",
    error: summary,
    output: JSON.stringify({
      code: DISPATCH_LOST_ERROR_CODE,
      previousStatus: run.status,
      lastHeartbeatAt,
      livenessTimeoutMs: timeoutMs,
    }),
    durationMs: 0,
  });

  // Shared browser sessions are deliberately left alone: the research target is the shared,
  // signed-in `signals-publish` session, and a lost dispatch never owned it beyond the lease
  // released here. The agent may still have created a session of its own (#645, #388): stop
  // only the running sessions RealTimeX records as created by an agent from this run's workspace
  // and thread (nurture runs share one thread, so possibly by an earlier run's agent), never `signals-publish`, and keep any session whose owner is not known.
  const pendingBrowserTeardown = ownedBrowserTeardownForLostRun(run, isResearchAtRest, env, fetchImpl);
  await giveBackResearchTab(run.id, env, fetchImpl);
  releaseContactWebResearchTargetFromRunConfig(run.config);
  // A kept-live Network Snowball run held its target's lease; the browser session is shared and
  // stays running, as for research.
  if (scopeHold) releaseNetworkSnowballTargetForRun(run.id);
  // After the release: the clean-up sends the next waiting run, which needs the browser.
  const terminalSessionTeardown = requestWorkflowTerminalCleanup(
    updated.id,
    "workflow_dispatch_lost_resumable",
    env,
    fetchImpl,
  );
  // Bounded like the listing: a hung RTX must not keep the pass from reaching cleanup, nor the
  // web-research route from answering. The run is already failed and the contact free by now.
  const completionThreadMessage = await withRtxDeadline(
    (boundedFetch) =>
      postWorkflowCompletionThreadMessage(updated, env, boundedFetch),
    () => ({ posted: false }),
    env,
    fetchImpl,
  ).catch(() => ({ posted: false }));
  const ownedBrowserTeardown = await pendingBrowserTeardown;

  return {
    released: true,
    runId: run.id,
    message: [
      summary,
      terminalSessionTeardown.scheduled ? "Terminal session release scheduled." : "",
      ownedBrowserTeardown && ownedBrowserTeardown.stopped.length > 0
        ? `Stopped browser session(s) created from the run's thread: ${ownedBrowserTeardown.stopped.join(", ")}.`
        : "",
      completionThreadMessage.posted ? "Report posted to the run's thread." : "",
    ]
      .filter(Boolean)
      .join(" "),
  };
}

/**
 * Fail one Contact Web Research run as `dispatch_lost` if its dispatch-liveness window expired.
 * Called by the web-research route before it refuses a re-run with `ENRICHMENT_IN_PROGRESS`, so a
 * lost run never blocks its contact even when the scheduler sweep is off.
 */
export async function releaseLostWorkflowDispatch(
  runId: string,
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<LostWorkflowDispatchOutcome> {
  const run = getWorkflowRun(runId);
  if (!run) return { released: false, runId, reason: "not_found" };
  if (run.status !== "pending" && run.status !== "running") {
    return { released: false, runId, reason: "not_active" };
  }
  if (!listActiveContactWebResearchRuns().some((candidate) => candidate.id === runId)) {
    return { released: false, runId, reason: "not_contact_research" };
  }
  return releaseLostWorkflowDispatchFromSnapshot(
    run,
    new Map(),
    resolveWorkflowDispatchLivenessTimeoutMs(env),
    env,
    fetchImpl,
  );
}

/**
 * Sweep every unfinished Contact Web Research run, and every scoped run kept live after an
 * uncertain handoff (#581), for lost dispatches.
 *
 * Driven by the always-on terminal cleanup runner, not the optional scheduler: installed Local
 * Apps run with `SIGNALS_SCHEDULER_ENABLED=0`, where a scheduler-only sweep never runs.
 */
export async function releaseLostWorkflowDispatches(
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<{ scanned: number; released: string[]; skipped: Array<{ runId: string; reason: string }> }> {
  const timeoutMs = resolveWorkflowDispatchLivenessTimeoutMs(env);
  const researchRuns = listActiveContactWebResearchRuns();
  const researchIds = new Set(researchRuns.map((run) => run.id));
  const activeRuns = [
    ...researchRuns,
    ...listActiveUncertainScopeHoldRuns().filter((run) => !researchIds.has(run.id)),
  ];
  const cache: ThreadInspectionCache = new Map();
  const released: string[] = [];
  const skipped: Array<{ runId: string; reason: string }> = [];
  for (const run of activeRuns) {
    // react-doctor-disable-next-line react-doctor/async-await-in-loop -- one run at a time: ending one stops its browser sessions and writes several rows
    const outcome = await releaseLostWorkflowDispatchFromSnapshot(
      run,
      cache,
      timeoutMs,
      env,
      fetchImpl,
    );
    if (outcome.released) released.push(run.id);
    else skipped.push({ runId: run.id, reason: outcome.reason ?? "skipped" });
  }
  return { scanned: activeRuns.length, released, skipped };
}

/** Signals has heard nothing of this company enrichment for 45 minutes, not even a value it saved. */
function isSilentCompanyEnrichment(run: WorkflowRun): boolean {
  if (run.status !== "running" || !hasConfigBlock(run, "companyEnrichment")) return false;
  const { orgId } = parseWorkflowRunConfig(run.config);
  const savedAt = typeof orgId === "string" ? getOrgValuesSavedAt(orgId, run.id) : 0;
  const lastSignMs = Math.max(
    getWorkflowRunHeartbeatAtMs(run, getLatestWorkflowStepCreatedAt(run.id)),
    savedAt * 1000,
  );
  return Date.now() - lastSignMs >= COMPANY_ENRICHMENT_SILENCE_MS;
}

/**
 * End the company enrichments that their agent has left (#388), so that its browser is given back within
 * the hour and the company can be enriched again. A run ends only when nothing was heard of it for 45
 * minutes, and RealTimeX says for certain that its terminal is idle or closed and names no turn that ended
 * in that time; otherwise the general time limit ends it. A limit that somebody has set for all runs
 * decides alone.
 */
export async function releaseSilentCompanyEnrichmentRuns(
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
  if (Number.parseInt(env[WORKFLOW_TERMINAL_RUN_TIMEOUT_ENV] ?? "", 10) > 0) return [];
  const cache: ThreadInspectionCache = new Map();
  const released: string[] = [];
  for (const { id } of listRunningTerminalAgentWorkflowRuns().filter(isSilentCompanyEnrichment)) {
    // react-doctor-disable-next-line react-doctor/async-await-in-loop -- one run at a time: ending one stops its browser sessions and writes several rows
    if (await releaseIfLeft(id, cache, env, fetchImpl)) released.push(id);
  }
  return released;
}

async function releaseIfLeft(
  runId: string,
  cache: ThreadInspectionCache,
  env: EnvLike,
  fetchImpl: typeof fetch,
): Promise<boolean> {
  const readSilentRun = () => {
    const run = getWorkflowRun(runId);
    return run && isSilentCompanyEnrichment(run) ? run : null;
  };
  // The second look asks RealTimeX anew, and the run is read again after it: a turn or a report that
  // came in the meantime wins.
  for (const look of [cache, new Map()]) {
    const run = readSilentRun();
    // react-doctor-disable-next-line react-doctor/async-await-in-loop -- the second look has to come after the first
    const isLeft = run && await isRunTerminalAtRest(run, look, env, fetchImpl, COMPANY_ENRICHMENT_SILENCE_MS);
    if (!isLeft) return false;
  }
  const run = readSilentRun();
  if (!run) return false;
  // The page of the company shows this message.
  const summary = COMPANY_ENRICHMENT_SILENT_SUMMARY;
  return (await endTerminalRun(run, { summary, message: summary }, env, fetchImpl)).released;
}

export async function releaseStaleWorkflowTerminalRuns(
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<{
  scanned: number;
  released: string[];
  skipped: Array<{ runId: string; reason: string }>;
}> {
  const timeoutMs = resolveWorkflowTerminalRunTimeoutMs(env);
  const nowMs = Date.now();
  const candidates = listRunningTerminalAgentWorkflowRuns();
  const outcomes = await Promise.all(
    candidates.map(async (run) => {
      if (!isWorkflowRunTerminalTimeout(run, nowMs, timeoutMs)) {
        return { released: false as const, runId: run.id, reason: "not_timed_out" };
      }
      const result = await releaseTimedOutWorkflowTerminalRun(run.id, env, fetchImpl);
      return {
        released: result.released,
        runId: run.id,
        reason: result.reason ?? "skipped",
      };
    }),
  );

  const released: string[] = [];
  const skipped: Array<{ runId: string; reason: string }> = [];
  for (const outcome of outcomes) {
    if (outcome.released) {
      released.push(outcome.runId);
    } else {
      skipped.push({ runId: outcome.runId, reason: outcome.reason });
    }
  }

  return { scanned: candidates.length, released, skipped };
}
