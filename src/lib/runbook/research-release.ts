/**
 * Ends overdue runbook jobs and closes the terminal session each ended job leaves behind (#733).
 *
 * A job has a RealTimeX thread of its own, so every session in that thread is the job's. That is how
 * the session of an unconfirmed hand-off, or of one Signals was restarted during, is still found.
 * Browser sessions are never touched: the research doesn't use one.
 */
import {
  failRunbookJob,
  getOpenRunbookJob,
  listOverdueRunbookJobs,
  listUnreleasedRunbookJobs,
  markRunbookJobReleased,
  timeOutRunbookJob,
  type RunbookJobView,
} from "@/lib/db/queries/runbook-jobs";
import { RELATIONSHIP_GOAL_ENUM } from "@/lib/relationship-goals";
import type { EnvLike } from "@/lib/rtx/env";
import {
  inspectTerminalRuntimeSessions,
  isTerminalRuntimeSessionBusy,
  terminateTerminalRuntimeSession,
  type TerminalRuntimeSessionSnapshot,
} from "@/lib/rtx/runtime-sessions";
import { WORKFLOW_COMPLETED_TERMINAL_RELEASE_REASON } from "@/lib/rtx/terminal-teardown";

/** An ended job's agent gets this long to finish its own turn. Then the session is closed during it. */
export const RUNBOOK_RELEASE_GRACE_SEC = 120;
const HOST_TIMEOUT_MS = 10_000;
const DELETE_HOST_TIMEOUT_MS = 3_000;
const RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 600_000];

export type RunbookHostOptions = {
  env?: EnvLike;
  fetchImpl?: typeof fetch;
  /** Per call to RealTimeX. */
  hostTimeoutMs?: number;
};

export type RunbookTerminal = {
  workspaceSlug: string;
  threadSlug: string;
  /** Null when the hand-off never named a session. */
  sessionId: string | null;
  /** The id of the job's own turn: Signals sends the job's id as `channelTurnId`. */
  turnId: string;
};

/**
 * True when the turn running in a session is proven to be the job's own, by its id. A time is no proof:
 * a person can write in the thread before the job ends. Without a turn, or with an unknown state, busy
 * work could be anyone's.
 */
function isTheJobsOwnTurn(session: TerminalRuntimeSessionSnapshot, turnId: string): boolean {
  return session.chatLinkedTurnStateKnown === true && session.chatLinkedPendingTurn?.id === turnId;
}

/**
 * Closes the sessions in a job's thread, and says whether none is left. With no session known, an
 * empty thread doesn't prove that: an unconfirmed hand-off can still start one, so the caller decides
 * with `emptyIsFinal`.
 */
async function closeRunbookTerminal(
  terminal: RunbookTerminal,
  options: RunbookHostOptions & { closeBusy: boolean; emptyIsFinal: boolean },
): Promise<boolean> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.hostTimeoutMs ?? HOST_TIMEOUT_MS;
  const boundedFetch: typeof fetch = (input, init) =>
    fetchImpl(input, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const { workspaceSlug, threadSlug } = terminal;

  const list = async (): Promise<{ sessions: TerminalRuntimeSessionSnapshot[]; guarded: boolean } | "deleted" | null> => {
    const seen = await inspectTerminalRuntimeSessions({ workspaceSlug, threadSlug, includeClosed: false }, env, boundedFetch);
    // Someone deleted the thread, and nothing can be started in it any more.
    if (seen.errorCode === "THREAD_NOT_FOUND") return "deleted";
    if (!seen.available) return null;
    return {
      // Everything returned gets closed, so don't rely on the host having applied the filter.
      sessions: seen.sessions.filter((s) => s.workspaceSlug === workspaceSlug && s.threadSlug === threadSlug),
      guarded: seen.guardedTerminationVersion === 1,
    };
  };

  const before = await list();
  if (!before) return false;
  if (before === "deleted") return true;
  if (before.sessions.length === 0) return options.emptyIsFinal || terminal.sessionId !== null;

  let closed = 0;
  // One at a time: RealTimeX refuses a second guarded close in a thread while one is running.
  for (const session of before.sessions) {
    // Only the job's own turn may be cut off. Anyone else's ends first, and a later pass closes the
    // session. The host's guard doesn't look at waiting turns or at text typed at the terminal, so they
    // are checked here, for an idle session too.
    if (session.chatLinkedQueuedTurns?.length || session.untrackedInput) continue;
    const idle = session.chatLinkedTurnStateKnown === true && !isTerminalRuntimeSessionBusy(session);
    if (!idle && !(options.closeBusy && isTheJobsOwnTurn(session, terminal.turnId))) continue;
    // react-doctor-disable-next-line react-doctor/async-await-in-loop -- see above: only one at a time
    const result = await terminateTerminalRuntimeSession(session.id, env, boundedFetch, {
      reason: WORKFLOW_COMPLETED_TERMINAL_RELEASE_REASON,
      // RealTimeX refuses a guarded close if a turn started meanwhile, and always for a busy session.
      ...(before.guarded && idle
        ? {
            guard: {
              version: 1 as const,
              workspaceSlug,
              threadSlug,
              expectedAliases: (session.aliases ?? [session.id]).slice(0, 20),
              expectedTurn: {
                known: true as const,
                id: session.chatLinkedPendingTurn?.id?.trim() || null,
                state: session.chatLinkedPendingTurn?.state?.trim().toLowerCase() || null,
              },
            },
          }
        : {}),
    });
    if (result.success) closed += 1;
  }
  if (closed === 0) return false;
  const after = await list();
  return after === "deleted" || after?.sessions.length === 0;
}

/** Closes the sessions of a job that no longer has a row, retrying in the background if it can't yet. */
export async function closeDeletedRunbookTerminal(
  terminal: RunbookTerminal,
  options: RunbookHostOptions & { retryDelaysMs?: readonly number[] } = {},
): Promise<void> {
  const close = () => closeRunbookTerminal(terminal, { ...options, closeBusy: true, emptyIsFinal: false });
  if (await close()) return;
  void (async () => {
    for (const delayMs of options.retryDelaysMs ?? RETRY_DELAYS_MS) {
      await new Promise((resolve) => setTimeout(resolve, delayMs).unref());
      if (await close()) return;
    }
    console.warn(`[runbook] Could not confirm that the session in thread ${terminal.threadSlug} was closed.`);
  })();
}

function terminalOf(job: RunbookJobView): RunbookTerminal | null {
  return job.rtxWorkspaceSlug && job.rtxThreadSlug
    ? {
        workspaceSlug: job.rtxWorkspaceSlug,
        threadSlug: job.rtxThreadSlug,
        sessionId: job.rtxRuntimeSessionId,
        turnId: job.id,
      }
    : null;
}

/** Part of the terminal maintenance pass, so it runs every minute and after a restart. */
export async function sweepRunbookJobs(options: RunbookHostOptions & { now?: number } = {}): Promise<void> {
  const now = options.now ?? Math.floor(Date.now() / 1000);
  for (const job of listOverdueRunbookJobs(now)) timeOutRunbookJob(job.id, now);

  for (const job of listUnreleasedRunbookJobs()) {
    const terminal = terminalOf(job);
    const graceOver = now >= (job.completedAt ?? now) + RUNBOOK_RELEASE_GRACE_SEC;
    const released =
      !terminal || (await closeRunbookTerminal(terminal, { ...options, closeBusy: graceOver, emptyIsFinal: graceOver }));
    if (released) markRunbookJobReleased(job, now);
  }
}

/**
 * Call it before deleting a contact. The delete takes the contact's jobs with it, and then nothing
 * would know which session to close. It never blocks the delete: what it can't close now it retries.
 */
export async function releaseRunbookJobsBeforeDelete(
  contactId: string,
  options: RunbookHostOptions & { retryDelaysMs?: readonly number[] } = {},
): Promise<void> {
  for (const goal of RELATIONSHIP_GOAL_ENUM) {
    const open = getOpenRunbookJob(contactId, goal);
    if (open) failRunbookJob(open.id, { error: "The contact was deleted.", errorCode: "contact_deleted" });
  }
  for (const job of listUnreleasedRunbookJobs()) {
    const terminal = job.contactId === contactId ? terminalOf(job) : null;
    if (terminal) await closeDeletedRunbookTerminal(terminal, { hostTimeoutMs: DELETE_HOST_TIMEOUT_MS, ...options });
  }
}
