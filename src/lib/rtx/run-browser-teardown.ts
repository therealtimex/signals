import { listBrowserConnections } from "@/lib/db/queries/platform-targets";
import {
  hasOpenOrchestratorHandOffOnThread,
  hasOtherNonTerminalWorkflowRunOnThread,
} from "@/lib/db/queries/workflows";
import type { WorkflowRun } from "@/lib/db/types";
import { isLoopbackRtxApiBase, type EnvLike } from "@/lib/rtx/env";
import {
  stopRunningRtxBrowserSessions,
  type BrowserSessionTeardownResult,
  type BrowserSessionThread,
} from "@/lib/rtx/resource-teardown";
import { parseWorkflowRunConfig, readWorkflowRunThread } from "@/lib/rtx/workflow-terminal-lifecycle";

/**
 * Which browser sessions the end of a run may stop (#388, #645).
 *
 * RealTimeX records the workspace and thread of the agent that created a session, not the run. So a
 * run owns the sessions of its thread, and only while no other unfinished run uses that thread. A
 * wrong stop loses someone's work and a session left open costs memory, so every doubt keeps it.
 */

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

/** Sessions the user set up: every stored browser connection, and those the runs were given. */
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
