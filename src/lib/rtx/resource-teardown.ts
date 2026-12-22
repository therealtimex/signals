import {
  listRtxBrowserSessions,
  stopRtxBrowserSession,
  type RtxBrowserSessionEntry,
} from "@/lib/rtx/browser-sessions";
import { RTX_PUBLISH_SESSION_NAME } from "@/lib/publish/constants";
import type { EnvLike } from "@/lib/rtx/env";
import {
  DEFAULT_TERMINAL_SESSION_IDLE_WAIT_DELAYS_MS,
  terminateTerminalRuntimeSession,
  waitForTerminalSessionIdle,
  type TerminateTerminalSessionResult,
} from "@/lib/rtx/runtime-sessions";
import {
  DEFAULT_TERMINAL_RELEASE_REASON,
  RESUMABLE_TERMINAL_RELEASE_REASON,
  WORKFLOW_COMPLETED_TERMINAL_RELEASE_REASON,
  WORKFLOW_TERMINAL_RELEASE_EXTRA_IDLE_WAIT_MS,
  type TerminalSessionReleaseOptions,
} from "@/lib/rtx/terminal-teardown";

export {
  DEFAULT_TERMINAL_RELEASE_REASON,
  RESUMABLE_TERMINAL_RELEASE_REASON,
  WORKFLOW_COMPLETED_TERMINAL_RELEASE_REASON,
  WORKFLOW_TERMINAL_RELEASE_EXTRA_IDLE_WAIT_MS,
  type TerminalSessionReleaseOptions,
} from "@/lib/rtx/terminal-teardown";

export type BrowserSessionTeardownResult = {
  stopped: string[];
  failed: Array<{ sessionName: string; error: string }>;
};

export type AgentLaneResourceTeardownResult = {
  terminal: TerminateTerminalSessionResult;
  browser: BrowserSessionTeardownResult;
};

function isBrowserSessionRunning(entry: RtxBrowserSessionEntry): boolean {
  if (entry.running === true) return true;
  const status = entry.runtime?.status?.trim().toLowerCase();
  return status === "running" || status === "active";
}

/**
 * True when RealTimeX recorded that a terminal agent in exactly this workspace and thread created
 * the session. A missing, `app` or `unknown` owner is never a match: when ownership is not known,
 * the session is kept (#645).
 */
function isOwnedByThread(
  entry: RtxBrowserSessionEntry,
  thread: { workspaceSlug: string; threadSlug: string },
): boolean {
  const owner = entry.owner;
  if (!owner || owner.kind !== "agent") return false;
  return (
    owner.workspaceSlug?.trim() === thread.workspaceSlug &&
    owner.threadSlug?.trim() === thread.threadSlug
  );
}

export async function stopRunningRtxBrowserSessions(
  input: {
    sessionNames?: string[];
    /** Keep shared borrowed sessions, even when another selector matches them. */
    keepSessionNames?: string[];
    stopAllRunning?: boolean;
    /** Stop the running sessions a terminal agent created from this workspace and thread (#645). */
    ownedByThread?: { workspaceSlug: string; threadSlug: string };
  },
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<BrowserSessionTeardownResult> {
  const result: BrowserSessionTeardownResult = { stopped: [], failed: [] };

  const ownedByThread = input.ownedByThread
    ? {
        workspaceSlug: input.ownedByThread.workspaceSlug.trim(),
        threadSlug: input.ownedByThread.threadSlug.trim(),
      }
    : null;
  const hasOwnerScope = Boolean(ownedByThread?.workspaceSlug && ownedByThread.threadSlug);
  if (
    !input.stopAllRunning &&
    !hasOwnerScope &&
    (!input.sessionNames || input.sessionNames.length === 0)
  ) {
    return result;
  }

  let sessions: RtxBrowserSessionEntry[];
  try {
    sessions = await listRtxBrowserSessions(env, fetchImpl);
  } catch (error) {
    result.failed.push({
      sessionName: "*",
      error: error instanceof Error ? error.message : "Failed to list browser sessions",
    });
    return result;
  }

  const requestedNames = new Set<string>();
  for (const name of input.sessionNames ?? []) {
    const trimmed = name.trim().toLowerCase();
    if (trimmed) requestedNames.add(trimmed);
  }

  const keptNames = new Set((input.keepSessionNames ?? []).map((name) => name.trim().toLowerCase()));

  const targets = sessions.filter((entry) => {
    if (!entry.sessionName?.trim() || !isBrowserSessionRunning(entry)) return false;
    if (entry.sessionName.trim().toLowerCase() === RTX_PUBLISH_SESSION_NAME) return false;
    if (keptNames.has(entry.sessionName.trim().toLowerCase())) return false;
    if (input.stopAllRunning) return true;
    if (hasOwnerScope && ownedByThread && isOwnedByThread(entry, ownedByThread)) return true;
    return requestedNames.has(entry.sessionName.trim().toLowerCase());
  });

  const seen = new Set<string>();
  for (const entry of targets) {
    const sessionName = entry.sessionName.trim();
    const key = sessionName.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      await stopRtxBrowserSession(sessionName, env, fetchImpl);
      result.stopped.push(sessionName);
    } catch (error) {
      result.failed.push({
        sessionName,
        error: error instanceof Error ? error.message : "Failed to stop browser session",
      });
    }
  }

  return result;
}

export async function releaseAgentLaneResources(
  input: {
    terminalSessionId?: string | null;
    browserSessionNames?: string[];
    stopAllRunningBrowserSessions?: boolean;
  },
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<AgentLaneResourceTeardownResult> {
  const [terminal, browser] = await Promise.all([
    terminateTerminalRuntimeSession(input.terminalSessionId, env, fetchImpl),
    stopRunningRtxBrowserSessions(
      {
        sessionNames: input.browserSessionNames,
        stopAllRunning: input.stopAllRunningBrowserSessions,
      },
      env,
      fetchImpl
    ),
  ]);

  return { terminal, browser };
}

export type ScheduledTerminalSessionRelease = {
  scheduled: boolean;
  sessionId: string | null;
};

export function scheduleTerminalSessionRelease(
  terminalSessionId: string | null | undefined,
  options: TerminalSessionReleaseOptions = {},
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch
): ScheduledTerminalSessionRelease {
  const sessionId = terminalSessionId?.trim() || null;
  if (!sessionId) {
    return { scheduled: true, sessionId: null };
  }

  const {
    reason = RESUMABLE_TERMINAL_RELEASE_REASON,
    skipTerminateIfBusy = true,
    extraIdleWaitDelaysMs = [],
  } = options;

  setImmediate(() => {
    void (async () => {
      const idle = await waitForTerminalSessionIdle(sessionId, {
        env,
        fetchImpl,
        retryDelaysMs: [
          ...DEFAULT_TERMINAL_SESSION_IDLE_WAIT_DELAYS_MS,
          ...extraIdleWaitDelaysMs,
        ],
      });
      if (!idle.idle) {
        if (skipTerminateIfBusy) {
          console.warn(
            `[scheduleTerminalSessionRelease] ${sessionId}: ${idle.reason} Skipping terminal terminate to avoid mid-turn kill.`
          );
          return;
        }

        console.warn(
          `[scheduleTerminalSessionRelease] ${sessionId}: ${idle.reason} Terminating anyway.`
        );
      }

      const result = await terminateTerminalRuntimeSession(sessionId, env, fetchImpl, {
        reason,
      });
      if (!result.success) {
        console.warn(
          `[scheduleTerminalSessionRelease] Failed for ${sessionId}: ${result.error}`
        );
      }
    })();
  });

  return { scheduled: true, sessionId };
}

/**
 * Workflow completion follows the RealtimeX Loops close contract: stop browsers
 * immediately, wait for a non-busy chat-linked turn (bounded retries), then
 * terminate with `workflow_completed_resumable`.
 */
export function scheduleWorkflowTerminalSessionRelease(
  terminalSessionId: string | null | undefined,
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch
): ScheduledTerminalSessionRelease {
  return scheduleTerminalSessionRelease(
    terminalSessionId,
    {
      reason: WORKFLOW_COMPLETED_TERMINAL_RELEASE_REASON,
      skipTerminateIfBusy: true,
      extraIdleWaitDelaysMs: [...WORKFLOW_TERMINAL_RELEASE_EXTRA_IDLE_WAIT_MS],
    },
    env,
    fetchImpl
  );
}

/** Stop browsers (optional) and schedule v3 workflow-style terminal release. */
export async function finalizeChatLinkedTerminalSession(
  input: {
    terminalSessionId: string | null | undefined;
    browserSessionNames?: string[];
    stopAllRunningBrowsers?: boolean;
  },
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<{
  browserSessionTeardown: BrowserSessionTeardownResult;
  terminalSessionTeardown: ScheduledTerminalSessionRelease;
}> {
  const browserSessionTeardown = await stopRunningRtxBrowserSessions(
    {
      sessionNames: input.browserSessionNames,
      stopAllRunning: input.stopAllRunningBrowsers,
    },
    env,
    fetchImpl
  );
  const terminalSessionTeardown = scheduleWorkflowTerminalSessionRelease(
    input.terminalSessionId,
    env,
    fetchImpl
  );
  return { browserSessionTeardown, terminalSessionTeardown };
}

export function formatDeferredTerminalTeardownNote(input: {
  terminal: ScheduledTerminalSessionRelease;
  browser: BrowserSessionTeardownResult;
}): string {
  const parts: string[] = [];

  if (input.terminal.scheduled && input.terminal.sessionId) {
    parts.push(
      "Terminal session release scheduled after the chat-linked turn finishes."
    );
  }

  if (input.browser.stopped.length > 0) {
    parts.push(`Browser sessions stopped: ${input.browser.stopped.join(", ")}.`);
  }

  if (input.browser.failed.length > 0) {
    const summary = input.browser.failed
      .map((failure) => `${failure.sessionName} (${failure.error})`)
      .join("; ");
    parts.push(`Browser session teardown issues: ${summary}.`);
  }

  return parts.length > 0 ? ` ${parts.join(" ")}` : "";
}

export function formatAgentLaneTeardownNote(result: AgentLaneResourceTeardownResult): string {
  const parts: string[] = [];

  if (result.terminal.success) {
    if (result.terminal.terminated) {
      parts.push("Terminal session released.");
    }
  } else {
    parts.push(`Terminal session teardown failed: ${result.terminal.error}.`);
  }

  if (result.browser.stopped.length > 0) {
    parts.push(`Browser sessions stopped: ${result.browser.stopped.join(", ")}.`);
  }

  if (result.browser.failed.length > 0) {
    const summary = result.browser.failed
      .map((failure) => `${failure.sessionName} (${failure.error})`)
      .join("; ");
    parts.push(`Browser session teardown issues: ${summary}.`);
  }

  return parts.length > 0 ? ` ${parts.join(" ")}` : "";
}
