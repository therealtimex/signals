/**
 * Settles, once after each start of Signals, what an earlier start of it left behind (#850): runs that it
 * was preparing for an agent, and reports that it owed. Only runs with `_startedIn` are looked at: they
 * store their hand-over before the message goes out, and a record of each report.
 */
import { db } from "@/lib/db/client";
import {
  listEndedRunsOfEarlierStarts,
  listInterruptedStarts,
  settleInterruptedStart,
} from "@/lib/db/queries/waiting-runs";
import { getWorkflowRun } from "@/lib/db/queries/workflows";
import type { WorkflowRun } from "@/lib/db/types";
import { isRtxEmbedded, type EnvLike } from "@/lib/rtx/env";
import { RUN_THREAD_CONFIG_KEY } from "@/lib/rtx/run-thread-record";
import { STARTED_IN_CONFIG_KEY, readWaitingRunRecord } from "@/lib/rtx/waiting-run-record";
import { settleGoalOfRun } from "@/lib/rtx/waiting-runs";
import { lacksReport, postWorkflowCompletionThreadMessage } from "@/lib/rtx/workflow-completion-thread";
import { isWatchdogReleased } from "@/lib/rtx/workflow-run-watchdog-markers";
import { parseWorkflowRunConfig, readWorkflowTerminalLifecycle } from "@/lib/rtx/workflow-terminal-lifecycle";
import { isRecentRunEndFollowOn, withFailedStart } from "@/lib/workflows/chaining";
import { releaseContactWebResearchTargetFromRunConfig } from "@/lib/workflows/contact-web-research-target";
import { releaseNetworkSnowballTargetForRun } from "@/lib/workflows/network-snowball-target";
import { SNOWBALL_IDENTITY_SCOPE_TOKEN_CONFIG_KEY } from "@/lib/workflows/snowball-identity-evidence";
import { WRITING_SCOPE_TOKEN_CONFIG_KEY } from "@/lib/writing/writing-scope-token";

export const STOPPED_BEFORE_HAND_OVER =
  "Signals was closed before this run was handed to an agent. No agent got it. You can start it again.";

/** An older report would come as a surprise. */
const REPORT_LIMIT_S = 24 * 60 * 60;
const REPORTS_PER_START = 20;
const REPORTS_PER_PASS = 5;

const SCOPE_KEYS = new Set([WRITING_SCOPE_TOKEN_CONFIG_KEY, SNOWBALL_IDENTITY_SCOPE_TOKEN_CONFIG_KEY]);
const PREPARED_KEYS = new Set([
  ...SCOPE_KEYS, STARTED_IN_CONFIG_KEY, RUN_THREAD_CONFIG_KEY,
  "rtxWorkspaceSlug", "rtxThreadSlug", "rtxRuntimeSessionId",
]);

function configWithout(run: WorkflowRun, keys: Set<string>): string {
  return JSON.stringify(
    Object.fromEntries(Object.entries(parseWorkflowRunConfig(run.config)).filter(([key]) => !keys.has(key))),
  );
}

/**
 * No agent got this run. It ends, because its caller had no answer and may have started it again. A run
 * that follows on the end of another one is stored again as not started: nobody else starts that one.
 */
function settleStart(run: WorkflowRun): void {
  const nowS = Math.floor(Date.now() / 1000);
  db.transaction(() => {
    const isStartedAgain = isRecentRunEndFollowOn(run);
    const settled = settleInterruptedStart(run.id, isStartedAgain
      ? { status: "pending", startedAt: null, config: configWithout(run, PREPARED_KEYS) }
      : {
          status: "failed",
          completedAt: nowS,
          errors: JSON.stringify([STOPPED_BEFORE_HAND_OVER]),
          errorItems: 1,
          config: withFailedStart(configWithout(run, SCOPE_KEYS)),
        });
    if (!settled) return;
    releaseContactWebResearchTargetFromRunConfig(run.config);
    releaseNetworkSnowballTargetForRun(run.id);
    if (!isStartedAgain) settleGoalOfRun(run, STOPPED_BEFORE_HAND_OVER, "failed");
  }, { behavior: "immediate" });
}

/** A start that failed at once told its caller, so it has no report. */
function hasReport(run: WorkflowRun): boolean {
  return run.status !== "failed"
    || readWorkflowTerminalLifecycle(run.config)?.dispatch.state === "accepted"
    || isWatchdogReleased(parseWorkflowRunConfig(run.result))
    || readWaitingRunRecord(run.config) !== null
    || run.errors === JSON.stringify([STOPPED_BEFORE_HAND_OVER]);
}

/** The runs whose reports this start still sends. */
let owed: string[] = [];

export function settleAfterStop(): void {
  try {
    for (const run of listInterruptedStarts()) {
      try {
        settleStart(run);
      } catch (error) {
        console.warn(`[interrupted-runs] could not settle run ${run.id}:`, error);
      }
    }
    owed = listEndedRunsOfEarlierStarts(Math.floor(Date.now() / 1000) - REPORT_LIMIT_S)
      .filter((run) => hasReport(run) && lacksReport(run))
      .slice(0, REPORTS_PER_START)
      .map(({ id }) => id);
  } catch (error) {
    console.warn("[interrupted-runs] could not look for interrupted runs:", error);
  }
}

/** One after the other. After a refusal the rest waits for the next pass, a minute later. */
export async function sendMissedReports(env: EnvLike = process.env, fetchImpl: typeof fetch = fetch): Promise<void> {
  if (!isRtxEmbedded(env)) return;
  for (let sent = 0; sent < REPORTS_PER_PASS && owed.length > 0; sent++) {
    const id = owed[0]!;
    const run = getWorkflowRun(id);
    const handOver = readWorkflowTerminalLifecycle(run?.config)?.dispatch.state;
    const report = await postWorkflowCompletionThreadMessage({
      id,
      agentMayHaveIt: run?.status === "failed" && (handOver === "dispatching" || handOver === "uncertain"),
      isAfterStop: true,
    }, env, fetchImpl);
    // Without an error nothing was sent: the tries are used up, or another report was first.
    if ([report, report.replyThread].some((one) => one?.state === "refused" && one.error !== undefined)) return;
    owed.shift();
  }
}
