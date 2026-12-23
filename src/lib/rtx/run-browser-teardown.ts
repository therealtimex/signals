import { listBrowserConnections } from "@/lib/db/queries/platform-targets";
import {
  getWorkflowRun,
  hasOpenOrchestratorHandOffOnThread,
  hasOtherNonTerminalWorkflowRunOnThread,
  listWorkflowRunsSettledSince,
  updateWorkflowRun,
  type SettledWorkflowRun,
} from "@/lib/db/queries/workflows";
import type { WorkflowRun } from "@/lib/db/types";
import {
  listRtxBrowserSessions,
  type RtxBrowserSessionEntry,
} from "@/lib/rtx/browser-sessions";
import { isLoopbackRtxApiBase, type EnvLike } from "@/lib/rtx/env";
import {
  browserSessionStops,
  selectThreadOwnedBrowserSessions,
  stopBrowserSessions,
  stopRunningRtxBrowserSessions,
  type BrowserSessionTeardownResult,
  type BrowserSessionThread,
} from "@/lib/rtx/resource-teardown";
import {
  parseWorkflowRunConfig,
  readWorkflowRunThread,
  readWorkflowTerminalLifecycle,
} from "@/lib/rtx/workflow-terminal-lifecycle";

/**
 * Which browser sessions the end of a run may stop (#388, #645).
 *
 * RealTimeX records the workspace and thread of the agent that created a session, not the run. So a
 * run owns the sessions of its thread, and only while no other unfinished run uses that thread. A
 * wrong stop loses someone's work and a session left open costs memory, so every doubt keeps it.
 */

const MINUTE_MS = 60 * 1000;
/** The late check lists sessions at most this often while a run was settled recently, */
const LATE_CHECK_INTERVAL_MS = 10 * MINUTE_MS;
const LATE_CHECK_FREQUENT_MS = 120 * MINUTE_MS;
/** and at most this often after that. */
const LATE_CHECK_SLOW_INTERVAL_MS = 60 * MINUTE_MS;
/** Runs settled longer ago than this are no longer checked. */
const LATE_CHECK_WINDOW_MS = 24 * 60 * MINUTE_MS;
/** Quiet time before a session is stopped once the terminal that created it has ended. */
const ENDED_TERMINAL_QUIET_MS = 10 * MINUTE_MS;
/** Quiet time otherwise. With checks every 10 minutes, a session is stopped within an hour. */
const LIVE_TERMINAL_QUIET_MS = 50 * MINUTE_MS;
/** For each request of the late check, so a slow list leaves the stops after it their full time. */
const LATE_CHECK_REQUEST_DEADLINE_MS = MINUTE_MS;

const NOTHING_STOPPED = (): BrowserSessionTeardownResult => ({ stopped: [], failed: [] });

/** Every session name in a run's config: the event session it borrowed and its prepared target. */
function sessionNamesInConfig(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(sessionNamesInConfig);
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) =>
    (key === "browserSessionName" || key === "sessionName") && typeof child === "string"
      ? [child]
      : sessionNamesInConfig(child),
  );
}

/**
 * Sessions the user set up: every stored browser connection, and those the runs were given. An
 * archived connection counts too: its browser may still hold the user's sign-in.
 */
function userSessionNames(runs: Array<Pick<WorkflowRun, "config">>): string[] {
  return [
    ...listBrowserConnections(true).map((connection) => connection.sessionName),
    ...runs.flatMap((run) => sessionNamesInConfig(parseWorkflowRunConfig(run.config))),
  ];
}

/** Stop the sessions this ended run owns. Lists nothing when it owns none by its thread. */
export async function stopRunOwnedBrowserSessions(
  run: Pick<WorkflowRun, "id" | "config">,
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<BrowserSessionTeardownResult> {
  const thread = isLoopbackRtxApiBase(env) ? readWorkflowRunThread(run.config) : null;
  if (!thread) return NOTHING_STOPPED();
  const ownsThread = () => !hasOtherNonTerminalWorkflowRunOnThread(run.id, thread);
  if (!ownsThread()) return NOTHING_STOPPED();
  return stopRunningRtxBrowserSessions(
    { ownedByThread: thread, keepSessionNames: userSessionNames([run]), mayStop: ownsThread },
    env,
    fetchImpl,
  );
}

/**
 * Stop the sessions created from the orchestrator's thread once it has dispatched a follow-on. All
 * hand-offs share that thread, so nothing is stopped while another one there is still open.
 */
export async function stopOrchestratorOwnedBrowserSessions(
  parentRunId: string,
  orchestratorThread: BrowserSessionThread,
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<BrowserSessionTeardownResult> {
  if (!isLoopbackRtxApiBase(env)) return NOTHING_STOPPED();
  const thread = {
    workspaceSlug: orchestratorThread.workspaceSlug,
    threadSlug: orchestratorThread.threadSlug,
  };
  const ownsThread = () =>
    !hasOpenOrchestratorHandOffOnThread(parentRunId, thread) &&
    !hasOtherNonTerminalWorkflowRunOnThread(parentRunId, thread);
  if (!ownsThread()) return NOTHING_STOPPED();
  return stopRunningRtxBrowserSessions(
    { ownedByThread: thread, keepSessionNames: userSessionNames([]), mayStop: ownsThread },
    env,
    fetchImpl,
  );
}

/** Internal run-config record of how the stop at a reported run's end went. */
const BROWSER_STOP_CONFIG_KEY = "_browserSessionStop";

type BrowserStopState = "done" | "due";

function readBrowserStopState(runId: string, config: Record<string, unknown>): BrowserStopState | null {
  const record = config[BROWSER_STOP_CONFIG_KEY] as { runId?: unknown; state?: unknown } | undefined;
  // A config copied into another run brings the record along; it says nothing about that run.
  if (!record || record.runId !== runId) return null;
  return record.state === "done" || record.state === "due" ? record.state : null;
}

function recordBrowserStopState(runId: string, state: BrowserStopState): void {
  const run = getWorkflowRun(runId);
  if (!run) return;
  const config = parseWorkflowRunConfig(run.config);
  if (readBrowserStopState(runId, config) === state) return;
  updateWorkflowRun(runId, {
    config: JSON.stringify({ ...config, [BROWSER_STOP_CONFIG_KEY]: { runId, state } }),
  });
}

/**
 * Stop a run's sessions when its agent reports the end, and record whether that is settled. If the
 * thread was shared or a call failed, the late check does it later.
 */
export async function stopReportedRunBrowserSessions(
  run: Pick<WorkflowRun, "id" | "config">,
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<BrowserSessionTeardownResult> {
  const thread = isLoopbackRtxApiBase(env) ? readWorkflowRunThread(run.config) : null;
  if (!thread) return NOTHING_STOPPED();
  let state: BrowserStopState = "due";
  try {
    const result = await stopRunOwnedBrowserSessions(run, env, fetchImpl);
    if (result.failed.length === 0 && !hasOtherNonTerminalWorkflowRunOnThread(run.id, thread)) {
      state = "done";
    }
    return result;
  } finally {
    recordBrowserStopState(run.id, state);
  }
}

/**
 * Whether a settled run may have left a session open: its stop is still due, or it was settled
 * without its agent's own report (timeout, lost, failed or uncertain dispatch, cancelled).
 */
function mayHaveLeftSessions(run: SettledWorkflowRun, config: Record<string, unknown>): boolean {
  const state = readBrowserStopState(run.id, config);
  if (state) return state === "due";
  if (run.status === "cancelled") return true;
  if (run.status !== "failed") return false;
  const result = parseWorkflowRunConfig(run.result);
  if (result.timedOut === true || result.dispatchLost === true) return true;
  const dispatch = readWorkflowTerminalLifecycle(config)?.dispatch.state;
  return dispatch !== undefined && dispatch !== "accepted";
}

type SettledThread = {
  thread: BrowserSessionThread;
  runs: SettledWorkflowRun[];
  settledAtMs: number;
};

/** The threads the late check has a reason to look at: no unfinished run uses them. */
function listThreadsToCheck(nowMs: number): SettledThread[] {
  const threads = new Map<string, SettledThread>();
  const since = Math.ceil((nowMs - LATE_CHECK_WINDOW_MS) / 1000);
  for (const run of listWorkflowRunsSettledSince(since)) {
    const config = parseWorkflowRunConfig(run.config);
    const thread = readWorkflowRunThread(config);
    if (!thread || !mayHaveLeftSessions(run, config)) continue;
    const key = JSON.stringify([thread.workspaceSlug, thread.threadSlug]);
    const settled = threads.get(key) ?? { thread, runs: [], settledAtMs: 0 };
    settled.runs.push(run);
    settled.settledAtMs = Math.max(settled.settledAtMs, run.settledAt * 1000);
    threads.set(key, settled);
  }
  return [...threads.values()].filter(isThreadSettled);
}

function isThreadSettled(settled: SettledThread): boolean {
  return !hasOtherNonTerminalWorkflowRunOnThread(settled.runs[0].id, settled.thread);
}

/** The last sign of use RealTimeX gives for a session, or null when it gives no readable time. */
function lastUsedAtMs(entry: RtxBrowserSessionEntry): number | null {
  const times = [
    entry.control?.agent?.lastCommandAt,
    entry.control?.startedBy?.at,
    entry.lastUsedAt,
    entry.startedAt,
    entry.createdAt,
    entry.owner?.at,
  ].flatMap((value) => {
    const time = value ? Date.parse(value) : Number.NaN;
    return Number.isFinite(time) ? [time] : [];
  });
  return times.length > 0 ? Math.max(...times) : null;
}

/**
 * `owner.live` alone decides nothing: RealTimeX reports `ended` for a session another terminal of
 * the same thread is still using. An ended terminal only shortens the quiet time.
 */
function isLeftBehind(entry: RtxBrowserSessionEntry, settledAtMs: number, nowMs: number): boolean {
  if (entry.control?.agent?.active === true) return false;
  const usedAtMs = lastUsedAtMs(entry);
  if (usedAtMs === null) return false;
  const quietMs = nowMs - Math.max(usedAtMs, settledAtMs);
  return quietMs >= (entry.owner?.live === "ended" ? ENDED_TERMINAL_QUIET_MS : LIVE_TERMINAL_QUIET_MS);
}

let lastLateCheckAtMs: number | null = null;

/** Forget when sessions were last listed, so the next check may list at once. */
export function resetLateAgentBrowserCheck(): void {
  lastLateCheckAtMs = null;
}

/**
 * Stop what a late agent left open (#645): it started after its run was settled or never reported,
 * so no run's end stops its session. Part of the always-on maintenance pass.
 *
 * Listing sessions can take RealTimeX many seconds, so it happens only while a run settled in the
 * last 24 hours gives a reason (`mayHaveLeftSessions`): at most every 10 minutes while such a run
 * was settled less than 2 hours ago, then at most every hour. All runs share the one call; only a
 * check that stops several sessions lists again before each further stop. A failed call waits for
 * the next turn.
 */
export async function stopLateAgentBrowserSessions(
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<BrowserSessionTeardownResult> {
  if (!isLoopbackRtxApiBase(env)) return NOTHING_STOPPED();
  const nowMs = Date.now();
  const sinceLastMs = lastLateCheckAtMs === null ? Infinity : nowMs - lastLateCheckAtMs;
  if (sinceLastMs < LATE_CHECK_INTERVAL_MS) return NOTHING_STOPPED();
  const threads = listThreadsToCheck(nowMs);
  if (threads.length === 0) return NOTHING_STOPPED();
  const recent = threads.some(({ settledAtMs }) => nowMs - settledAtMs <= LATE_CHECK_FREQUENT_MS);
  if (!recent && sinceLastMs < LATE_CHECK_SLOW_INTERVAL_MS) return NOTHING_STOPPED();
  lastLateCheckAtMs = nowMs;

  const boundedFetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    fetchImpl(input, {
      ...init,
      signal: AbortSignal.timeout(LATE_CHECK_REQUEST_DEADLINE_MS),
    })) as typeof fetch;
  const sessions = await listRtxBrowserSessions(env, boundedFetch);
  const checks = threads.map((settled) => {
    const selectOwned = (current: RtxBrowserSessionEntry[]) =>
      selectThreadOwnedBrowserSessions(current, settled.thread, userSessionNames(settled.runs));
    const stops = browserSessionStops(sessions, (current) =>
      isThreadSettled(settled)
        ? selectOwned(current).filter((entry) => isLeftBehind(entry, settled.settledAtMs, nowMs))
        : [],
    );
    return { settled, stops, owned: selectOwned(sessions) };
  });
  const result = await stopBrowserSessions(
    sessions,
    checks.flatMap(({ stops }) => stops),
    env,
    boundedFetch,
  );
  for (const { settled, owned } of checks) {
    if (!owned.every((entry) => result.stopped.includes(entry.sessionName.trim()))) continue;
    // Nothing is left, so a run whose agent did report needs no further check. The others stay
    // until their 24 hours are over: their agent can still arrive.
    for (const run of settled.runs) {
      if (readBrowserStopState(run.id, parseWorkflowRunConfig(run.config)) === "due") {
        recordBrowserStopState(run.id, "done");
      }
    }
  }
  return result;
}
