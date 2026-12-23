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

export type BrowserSessionThread = { workspaceSlug: string; threadSlug: string };

/** Statuses that say no browser process of this session is left to stop. */
const NOT_RUNNING_STATUSES = new Set(["stopped", "stale", "not-running", "port-conflict"]);

/**
 * True unless RealTimeX says the session is not running. A session it cannot place (`unknown`, or
 * a status this version does not know) counts: stopping one that is already gone changes nothing.
 */
function mayBeRunning(entry: RtxBrowserSessionEntry): boolean {
  if (entry.running === true) return true;
  const status = (entry.status ?? entry.runtime?.status)?.trim().toLowerCase();
  if (status) return !NOT_RUNNING_STATUSES.has(status);
  return entry.running !== false;
}

function isPersonInControl(entry: RtxBrowserSessionEntry): boolean {
  return entry.control?.mode === "person" || Boolean(entry.control?.person?.since);
}

function isAgentInThread(
  actor: { kind?: string; workspaceSlug?: string | null; threadSlug?: string | null },
  thread: BrowserSessionThread,
): boolean {
  return (
    actor.kind === "agent" &&
    actor.workspaceSlug?.trim() === thread.workspaceSlug &&
    actor.threadSlug?.trim() === thread.threadSlug
  );
}

/**
 * True when RealTimeX recorded that a terminal agent in exactly this workspace and thread created
 * the session, and nobody else has started it since. A missing, `app` or `unknown` owner is never
 * a match: when ownership is not known, the session is kept (#645).
 */
function isOwnedByThread(entry: RtxBrowserSessionEntry, thread: BrowserSessionThread): boolean {
  if (!entry.owner || !isAgentInThread(entry.owner, thread)) return false;
  const startedBy = entry.control?.startedBy;
  return !startedBy || isAgentInThread(startedBy, thread);
}

/**
 * The sessions of `thread` that may be stopped: running or unknown, created there by an agent,
 * not controlled by the person, not `signals-publish` and not in `keepSessionNames` (#388, #645).
 */
export function selectThreadOwnedBrowserSessions(
  sessions: RtxBrowserSessionEntry[],
  thread: BrowserSessionThread,
  keepSessionNames: string[] = [],
): RtxBrowserSessionEntry[] {
  return selectStoppableBrowserSessions(sessions, keepSessionNames, (entry) =>
    isOwnedByThread(entry, thread),
  );
}

function selectStoppableBrowserSessions(
  sessions: RtxBrowserSessionEntry[],
  keepSessionNames: string[],
  matches: (entry: RtxBrowserSessionEntry, normalizedName: string) => boolean,
): RtxBrowserSessionEntry[] {
  const kept = new Set([RTX_PUBLISH_SESSION_NAME, ...keepSessionNames].map(normalizeSessionName));
  const selected = new Map<string, RtxBrowserSessionEntry>();
  for (const entry of sessions) {
    const name = normalizeSessionName(entry.sessionName);
    if (!name || kept.has(name) || selected.has(name)) continue;
    if (!mayBeRunning(entry) || isPersonInControl(entry) || !matches(entry, name)) continue;
    selected.set(name, entry);
  }
  return [...selected.values()];
}

function normalizeSessionName(name: string | null | undefined): string {
  return name?.trim().toLowerCase() ?? "";
}

/** Stop the given sessions one by one. `mayStop` is asked again right before each stop. */
export async function stopBrowserSessions(
  entries: RtxBrowserSessionEntry[],
  mayStop: (entry: RtxBrowserSessionEntry) => boolean = () => true,
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<BrowserSessionTeardownResult> {
  const result: BrowserSessionTeardownResult = { stopped: [], failed: [] };
  for (const entry of entries) {
    if (!mayStop(entry)) continue;
    const sessionName = entry.sessionName.trim();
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

export async function stopRunningRtxBrowserSessions(
  input: {
    sessionNames?: string[];
    /** Keep shared borrowed sessions, even when another selector matches them. */
    keepSessionNames?: string[];
    /** Stop the sessions a terminal agent created from this workspace and thread (#645). */
    ownedByThread?: BrowserSessionThread;
    /** Asked again right before each stop: listing takes seconds, and a run can start meanwhile. */
    mayStop?: () => boolean;
  },
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<BrowserSessionTeardownResult> {
  const ownedByThread = input.ownedByThread
    ? {
        workspaceSlug: input.ownedByThread.workspaceSlug.trim(),
        threadSlug: input.ownedByThread.threadSlug.trim(),
      }
    : null;
  const hasOwnerScope = Boolean(ownedByThread?.workspaceSlug && ownedByThread.threadSlug);
  if (!hasOwnerScope && (!input.sessionNames || input.sessionNames.length === 0)) {
    return { stopped: [], failed: [] };
  }

  let sessions: RtxBrowserSessionEntry[];
  try {
    sessions = await listRtxBrowserSessions(env, fetchImpl);
  } catch (error) {
    return {
      stopped: [],
      failed: [{
        sessionName: "*",
        error: error instanceof Error ? error.message : "Failed to list browser sessions",
      }],
    };
  }

  const requestedNames = new Set((input.sessionNames ?? []).map(normalizeSessionName));
  const targets = selectStoppableBrowserSessions(
    sessions,
    input.keepSessionNames ?? [],
    (entry, name) =>
      Boolean(hasOwnerScope && ownedByThread && isOwnedByThread(entry, ownedByThread)) ||
      requestedNames.has(name),
  );
  return stopBrowserSessions(targets, input.mayStop, env, fetchImpl);
}

export async function releaseAgentLaneResources(
  input: {
    terminalSessionId?: string | null;
    browserSessionNames?: string[];
  },
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<AgentLaneResourceTeardownResult> {
  const [terminal, browser] = await Promise.all([
    terminateTerminalRuntimeSession(input.terminalSessionId, env, fetchImpl),
    stopRunningRtxBrowserSessions({ sessionNames: input.browserSessionNames }, env, fetchImpl),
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

/**
 * Schedule the v3 workflow-style terminal release after a publish or persona job. Such a job ends
 * without stopping a browser session: its lease and tabs are its own, the sessions are not (#388).
 */
export async function finalizeChatLinkedTerminalSession(
  input: {
    terminalSessionId: string | null | undefined;
  },
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<{
  browserSessionTeardown: BrowserSessionTeardownResult;
  terminalSessionTeardown: ScheduledTerminalSessionRelease;
}> {
  const terminalSessionTeardown = scheduleWorkflowTerminalSessionRelease(
    input.terminalSessionId,
    env,
    fetchImpl
  );
  return { browserSessionTeardown: { stopped: [], failed: [] }, terminalSessionTeardown };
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
