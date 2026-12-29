import {
  resetLateAgentBrowserCheck,
  stopLateAgentBrowserSessions,
} from "@/lib/rtx/run-browser-teardown";
import type { BrowserSessionTeardownResult } from "@/lib/rtx/resource-teardown";
import { returnInterruptedSends } from "@/lib/db/queries/waiting-runs";
import { sendMissedReports, settleAfterStop } from "@/lib/rtx/interrupted-runs";
import { sendWaitingRuns } from "@/lib/rtx/waiting-runs";
import { reconcileWorkflowTerminalCleanups } from "@/lib/rtx/workflow-terminal-reconciler";
import {
  releaseLostWorkflowDispatches,
  releaseSilentCompanyEnrichmentRuns,
  releaseStaleWorkflowTerminalRuns,
} from "@/lib/rtx/workflow-run-terminal-watchdog";
import { sweepRunbookJobs } from "@/lib/runbook/research-release";
import { startStoredFollowOns } from "@/lib/webhooks/workflow-events";

export const WORKFLOW_TERMINAL_CLEANUP_INTERVAL_MS = 60_000;

type CleanupReconcilePass = () => Promise<unknown>;

let initialized = false;
let intervalId: ReturnType<typeof setInterval> | null = null;
let activePass: Promise<void> | null = null;
let startupPass: Promise<void> | null = null;

function runCleanupPass(reconcile: CleanupReconcilePass): Promise<void> {
  if (activePass) return activePass;

  const pass = Promise.resolve()
    .then(reconcile)
    .then(() => undefined)
    .finally(() => {
      if (activePass === pass) activePass = null;
    });
  activePass = pass;
  return pass;
}

/**
 * One always-on maintenance pass:
 * 1. fail lost Contact Web Research dispatches (#572);
 * 2. fail terminal-agent runs still `running` past `WORKFLOW_TERMINAL_RUN_TIMEOUT_MS` (default 4 h
 *    from `startedAt`), whatever their terminal reports. This used to run only from the scheduler,
 *    which installed Local Apps disable (`SIGNALS_SCHEDULER_ENABLED=0`), so a run whose terminal
 *    stayed busy had no upper bound there;
 *    Company enrichments that their agent has left end earlier (#388), if RealTimeX says that their
 *    terminal is idle or closed. That is a sweep of its own, because it has to ask;
 * 3. end overdue contact runbook jobs and close the sessions of ended ones (#733);
 * 4. replay durable terminal cleanup, which picks up the cleanup steps 1 and 2 just requested;
 * 5. send the runs that wait until the agent of their template is done (#556), after step 4 has closed
 *    the terminals of ended runs. It runs even if step 4 fails, and its own failure is logged. Before
 *    that, start the follow-on runs that a stop of Signals left behind (#812);
 * 6. send up to five reports that an earlier start of Signals owed (#850), one after the other;
 * 7. stop browser sessions a late agent left open after its run was settled (#645). Last, because
 *    listing sessions can take RealTimeX many seconds. It runs even if step 4 fails; its own failure,
 *    or a session it could not stop, is logged and tried again later.
 *
 * Steps 1 to 3 run side by side: with RealTimeX down, step 1 can spend 15 s on each thread it
 * inspects, and step 2 needs nothing from RealTimeX to fail a run, so it must not wait for that.
 * Both fail a run only if it is still as they read it, so a run both pick is failed once. A failed
 * sweep is logged and never blocks the others or step 4. This pass is the only driver of steps 1 to
 * 3, and `runCleanupPass` never overlaps two passes.
 */
export async function runWorkflowTerminalMaintenancePass(
  deps: {
    releaseLostDispatches?: () => Promise<unknown>;
    releaseStaleRuns?: () => Promise<unknown>;
    releaseSilentEnrichments?: () => Promise<unknown>;
    sweepRunbooks?: () => Promise<unknown>;
    reconcileCleanups?: () => Promise<unknown>;
    startFollowOns?: () => unknown;
    sendWaiting?: () => Promise<unknown>;
    sendReports?: () => Promise<unknown>;
    stopLateBrowsers?: () => Promise<BrowserSessionTeardownResult>;
    reportSweepFailure?: boolean;
  } = {},
): Promise<void> {
  const [lostDispatches, staleRuns, silentEnrichments, runbooks] = await Promise.allSettled([
    Promise.resolve().then(deps.releaseLostDispatches ?? (() => releaseLostWorkflowDispatches())),
    Promise.resolve().then(deps.releaseStaleRuns ?? (() => releaseStaleWorkflowTerminalRuns())),
    Promise.resolve().then(deps.releaseSilentEnrichments ?? (() => releaseSilentCompanyEnrichmentRuns())),
    Promise.resolve().then(deps.sweepRunbooks ?? (() => sweepRunbookJobs())),
  ]);
  if (lostDispatches.status === "rejected") {
    console.warn("[workflow-terminal-cleanup] Dispatch-liveness sweep failed:", lostDispatches.reason);
  }
  if (staleRuns.status === "rejected") {
    console.warn("[workflow-terminal-cleanup] Stale terminal-run sweep failed:", staleRuns.reason);
  }
  if (silentEnrichments.status === "rejected") {
    console.warn("[workflow-terminal-cleanup] Silent enrichment sweep failed:", silentEnrichments.reason);
  }
  if (runbooks.status === "rejected") {
    console.warn("[workflow-terminal-cleanup] Runbook job sweep failed:", runbooks.reason);
  }
  try {
    await (deps.reconcileCleanups ?? (() => reconcileWorkflowTerminalCleanups()))();
  } finally {
    await Promise.resolve()
      .then(deps.startFollowOns ?? (() => startStoredFollowOns()))
      .catch((error) => console.warn("[workflow-terminal-cleanup] Stored follow-on runs were not started:", error));
    await Promise.resolve()
      .then(deps.sendWaiting ?? (() => sendWaitingRuns()))
      .catch((error) => console.warn("[workflow-terminal-cleanup] Waiting runs were not sent:", error));
    await Promise.resolve()
      .then(deps.sendReports ?? (() => sendMissedReports()))
      .catch((error) => console.warn("[workflow-terminal-cleanup] Missed reports were not sent:", error));
    await runLateBrowserCheck(deps.stopLateBrowsers ?? (() => stopLateAgentBrowserSessions()));
  }
  if (deps.reportSweepFailure && [lostDispatches, staleRuns, silentEnrichments, runbooks].some((sweep) => sweep.status === "rejected")) {
    throw new Error("Startup workflow sweep failed");
  }
}

/** Never throws. The log holds names and counts only. */
async function runLateBrowserCheck(
  stopLateBrowsers: () => Promise<BrowserSessionTeardownResult>,
): Promise<void> {
  try {
    const { failed } = await stopLateBrowsers();
    if (failed.length === 0) return;
    console.warn(
      `[workflow-terminal-cleanup] Late browser session check could not stop ${failed.length} session(s):`,
      failed.map(({ sessionName }) => sessionName).join(", "),
    );
  } catch (error) {
    console.warn(
      "[workflow-terminal-cleanup] Late browser session check failed:",
      error instanceof Error ? error.name : "UnknownError",
    );
  }
}

/**
 * Start terminal cleanup recovery independently of optional workflow scheduling.
 *
 * The standalone Local App intentionally disables scheduled workflow execution,
 * but durable terminal cleanup must still replay on boot and after backoff.
 */
export function initWorkflowTerminalCleanupReconciler(
  options: { reconcile?: CleanupReconcilePass } = {},
): Promise<void> {
  if (initialized) return startupPass ?? activePass ?? Promise.resolve();
  initialized = true;

  const reconcile =
    options.reconcile ?? (() => runWorkflowTerminalMaintenancePass());
  intervalId = setInterval(() => {
    void runCleanupPass(reconcile).catch(error => {
      console.warn("[workflow-terminal-cleanup] Reconciliation failed:", error instanceof Error ? error.name : "UnknownError");
    });
  }, WORKFLOW_TERMINAL_CLEANUP_INTERVAL_MS);
  if (intervalId && typeof intervalId === "object" && "unref" in intervalId) {
    intervalId.unref();
  }

  startupPass = runCleanupPass(options.reconcile ?? (() => {
    returnInterruptedSends();
    settleAfterStop();
    return runWorkflowTerminalMaintenancePass({ reportSweepFailure: true });
  }));
  return startupPass;
}

/** Stop the always-on cleanup driver for tests and process cleanup. */
export function stopWorkflowTerminalCleanupReconciler(): void {
  if (intervalId) clearInterval(intervalId);
  intervalId = null;
  initialized = false;
  startupPass = null;
  activePass = null;
  resetLateAgentBrowserCheck();
}
