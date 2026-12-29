/**
 * What the workflow watchdogs write onto a run they fail, and how a late completion takes it back.
 *
 * Kept free of DB and RTX imports so the `complete_workflow_run` handler can use it without pulling
 * in the dispatch path.
 */

/** How long a run may take after its start before the watchdog ends it. */
export const DEFAULT_WORKFLOW_TERMINAL_RUN_TIMEOUT_MS = 4 * 60 * 60 * 1000;
export const WORKFLOW_TERMINAL_RUN_TIMEOUT_ENV = "WORKFLOW_TERMINAL_RUN_TIMEOUT_MS";

/** How long nothing may be heard of a company enrichment whose terminal is idle or closed (#388). */
export const COMPANY_ENRICHMENT_SILENCE_MS = 45 * 60 * 1000;

export function resolveWorkflowTerminalRunTimeoutMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const parsed = Number.parseInt(env[WORKFLOW_TERMINAL_RUN_TIMEOUT_ENV] ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_WORKFLOW_TERMINAL_RUN_TIMEOUT_MS;
}

export const DISPATCH_LOST_ERROR_CODE = "dispatch_lost";

export const DISPATCH_LOST_SUMMARY =
  "dispatch_lost: the research agent never reported back and its terminal is not working on this run. Signals failed the run so the contact can be researched again.";

/** The `dispatch_lost` summary for a scoped run kept live after an uncertain handoff (#581). */
export const DISPATCH_LOST_SCOPED_SUMMARY =
  "dispatch_lost: the agent never reported back and its terminal is not working on this run. Signals failed the run and revoked its scope.";

export const TERMINAL_RUN_TIMEOUT_SUMMARY =
  "Workflow timed out waiting for complete_workflow_run. Signals released the linked terminal session.";

/**
 * Stored with the run and compared by the company's page and by a late report: keep the old sentence
 * recognised when you change it. For a late report that holds for all in `WATCHDOG_SUMMARIES`.
 */
export const COMPANY_ENRICHMENT_SILENT_SUMMARY =
  "Signals ended this enrichment: there was no sign from its agent for 45 minutes, and its terminal was idle or closed. If the agent still reports, its report counts. You can start the enrichment again.";

/**
 * Run-config marker (#581): the run holds a writing or Snowball identity scope and was kept live
 * after an uncertain handoff. The watchdog that fails such a run revokes both scopes, but only while
 * the dispatch is still recorded as uncertain: a dispatch later recorded as accepted ends as an
 * accepted run does. Internal (`_`), so it never reaches the brief.
 */
export const UNCERTAIN_DISPATCH_SCOPE_HOLD_CONFIG_KEY = "_uncertainDispatchScopeHold";

/**
 * Audit record of a watchdog release that a later `complete_workflow_run` overruled. Nothing reads
 * this key as a failure: not the research state, not the shared-thread liveness check.
 */
export const WATCHDOG_RELEASE_OVERRULED_RESULT_KEY = "watchdogReleaseOverruled";

const WATCHDOG_SUMMARIES = new Set([
  DISPATCH_LOST_SUMMARY,
  DISPATCH_LOST_SCOPED_SUMMARY,
  TERMINAL_RUN_TIMEOUT_SUMMARY,
  COMPANY_ENRICHMENT_SILENT_SUMMARY,
]);

/** Is this summary the sentence of a watchdog, and not what an agent reported? */
export function isWatchdogSummary(summary: string): boolean {
  return WATCHDOG_SUMMARIES.has(summary);
}

export function isWatchdogReleased(result: Record<string, unknown>): boolean {
  return (
    result.errorCode === DISPATCH_LOST_ERROR_CODE ||
    result.dispatchLost === true ||
    result.timedOut === true
  );
}

/**
 * Drop the failure markers a watchdog wrote, when the run's agent reports back after all (#572).
 *
 * The agent's completion proves the dispatch was not lost, so `errorCode: "dispatch_lost"`,
 * `dispatchLost`, `timedOut`, the heartbeat fields and the watchdog's own summary/message must not
 * survive it: the shared-thread liveness check would replace a healthy thread, and the research
 * state would show the lost-dispatch text on a completed run. What happened is kept for audit
 * under {@link WATCHDOG_RELEASE_OVERRULED_RESULT_KEY}.
 */
export function clearWatchdogFailureMarkers(
  result: Record<string, unknown>,
  overruledAt: number,
): Record<string, unknown> {
  if (!isWatchdogReleased(result)) return result;
  const {
    errorCode,
    dispatchLost: _dispatchLost,
    timedOut: _timedOut,
    lastHeartbeatAt,
    livenessTimeoutMs,
    summary,
    message,
    ...rest
  } = result;
  return {
    ...rest,
    ...(typeof summary === "string" && !WATCHDOG_SUMMARIES.has(summary) ? { summary } : {}),
    ...(typeof message === "string" && !WATCHDOG_SUMMARIES.has(message) ? { message } : {}),
    ...(errorCode !== undefined && errorCode !== DISPATCH_LOST_ERROR_CODE ? { errorCode } : {}),
    [WATCHDOG_RELEASE_OVERRULED_RESULT_KEY]: {
      code:
        errorCode === DISPATCH_LOST_ERROR_CODE || result.dispatchLost === true
          ? DISPATCH_LOST_ERROR_CODE
          : "terminal_run_timeout",
      ...(typeof lastHeartbeatAt === "number" ? { lastHeartbeatAt } : {}),
      ...(typeof livenessTimeoutMs === "number" ? { livenessTimeoutMs } : {}),
      overruledAt,
    },
  };
}

/**
 * Strip the watchdog's own result keys from what an agent sends to `complete_workflow_run`.
 *
 * These keys are server-owned: the shared-thread liveness check reads `errorCode: "dispatch_lost"`
 * and `timedOut` as a lost dispatch, and the research state shows the error code. A completion
 * that carried them, overruling a release or not, would mark a healthy thread lost all over again.
 * Any other `errorCode` is the agent's and is kept.
 */
export function removeWatchdogMarkersFromCallbackResult(result: Record<string, unknown>): void {
  delete result.dispatchLost;
  delete result.timedOut;
  delete result.lastHeartbeatAt;
  delete result.livenessTimeoutMs;
  delete result[WATCHDOG_RELEASE_OVERRULED_RESULT_KEY];
  if (result.errorCode === DISPATCH_LOST_ERROR_CODE) delete result.errorCode;
}

/** Drop the watchdog's own entries from a run's error list once its agent has reported back. */
export function withoutWatchdogErrors(errors: string[]): string[] {
  return errors.filter((error) => !WATCHDOG_SUMMARIES.has(error));
}
