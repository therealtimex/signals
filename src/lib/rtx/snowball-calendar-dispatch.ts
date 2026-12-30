import { createWorkflowRun, getWorkflowRun } from "@/lib/db/queries/workflows";
import { getSystemTemplateByName } from "@/lib/db/queries/workflow-templates";
import type { WorkflowRun } from "@/lib/db/types";
import { runTemplateViaRtx } from "@/lib/agents/run-template-via-rtx";
import { type EnvLike } from "@/lib/rtx/env";
import { withoutContinuationRecords } from "@/lib/rtx/waiting-run-record";
import { parseWorkflowRunConfig, readWorkflowTerminalLifecycle } from "@/lib/rtx/workflow-terminal-lifecycle";
import {
  NETWORK_SNOWBALL_TEMPLATE_NAME,
  sanitizeNetworkSnowballConfigRecord,
} from "@/lib/workflows/network-snowball";

export const SNOWBALL_CALENDAR_DISPATCH_CONFIG_KEY = "_snowballCalendarDispatch";

export type SnowballCalendarDispatchContext = {
  calendarEventUuid: string;
  taskUuid: string;
  dispatchKind: "workflow.run";
  workflowTemplate: typeof NETWORK_SNOWBALL_TEMPLATE_NAME;
  workflowRunConfig: Record<string, unknown>;
  queueMeta?: { seedValue?: string };
};

/**
 * What the dispatcher should do with its Calendar task now (#679):
 * - `complete`: the run finished, or it is confirmed and outlasted the wait.
 * - `fail`: the run failed, was cancelled or never started, or its start stayed
 *   unconfirmed for the whole wait. `calendarTaskError` says why.
 * - `wait`: the run has not finished. Ask again later with the same request.
 */
export type SnowballCalendarTaskAction = "complete" | "fail" | "wait";

/**
 * How long a run may take before the dispatcher stops waiting for its result.
 *
 * The dispatcher waits inside its turn, and RealTimeX holds the next Calendar
 * task back for at most 20 minutes while the thread is busy. Stay well below.
 */
export const SNOWBALL_CALENDAR_RESULT_WAIT_MS = 12 * 60 * 1000;

/** The reporter refuses a message of more than 500 characters. */
const CALENDAR_TASK_ERROR_MAX_CHARS = 300;

export type SnowballCalendarDispatchResult = {
  success: boolean;
  workflowRunId: string | null;
  workflowStatus: string | null;
  duplicate: boolean;
  dispatchState: "accepted" | "uncertain" | "failed";
  /**
   * @deprecated Always `false`. Signals no longer reports the Calendar task;
   * the dispatching terminal reports it through its realtimex-task reporter.
   * Kept only so the response shape does not change (#648).
   */
  calendarTaskAcknowledged: false;
  calendarTaskAction: SnowballCalendarTaskAction;
  /** Present only with `calendarTaskAction: "fail"`: the message for the fail command. */
  calendarTaskError?: string;
  /**
   * @deprecated Always `null`. Signals no longer looks up or releases the
   * dispatcher's terminal session. Kept only for the response shape (#648).
   */
  dispatcherTerminalSessionId: null;
  /**
   * @deprecated Always `false`. The Snowball Scheduler thread keeps its one
   * dispatcher session until RealTimeX ends it. Kept only for the response
   * shape (#648).
   */
  dispatcherReleaseScheduled: false;
  error?: string;
};

export function snowballCalendarWorkflowRunId(taskUuid: string): string {
  return `calendar-${taskUuid}`;
}

function reserveCalendarWorkflowRun(
  context: SnowballCalendarDispatchContext,
  templateId: string,
) {
  const id = snowballCalendarWorkflowRunId(context.taskUuid);
  const existing = getWorkflowRun(id);
  if (existing) return { run: existing, duplicate: true };

  const config = {
    ...withoutContinuationRecords(sanitizeNetworkSnowballConfigRecord(context.workflowRunConfig)),
    [SNOWBALL_CALENDAR_DISPATCH_CONFIG_KEY]: {
      version: 1,
      taskUuid: context.taskUuid,
      calendarEventUuid: context.calendarEventUuid,
    },
  };

  try {
    const run = createWorkflowRun({
      id,
      templateId,
      workflowType: "search",
      status: "pending",
      trigger: "template",
      config: JSON.stringify(config),
    });
    return { run, duplicate: false };
  } catch (error) {
    // A second delivery can race the first before either has acknowledged the
    // Calendar task. The deterministic primary key is the idempotency boundary.
    const raced = getWorkflowRun(id);
    if (raced) return { run: raced, duplicate: true };
    throw error;
  }
}

/**
 * Launches this process is still working on; a repeated request must not start another.
 *
 * Memory is enough: one server process at a time serves a data directory (`server-lock.ts`), and
 * its launches end with it. The run record decides after a restart. `pending` means that nothing
 * was handed over yet, so the next request launches; from `running` on, no request does.
 */
const launchesInProgress = new Set<string>();

function nonEmptyStrings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
    : [];
}

/**
 * Why the run failed. `errors` also keeps earlier warnings: the launcher stores a missing signed-in
 * browser there and goes on, and an agent can report warnings with a run that the identity audit
 * then fails. Those are not the reason.
 */
function runFailureReason(run: WorkflowRun): string | null {
  const result = parseWorkflowRunConfig(run.result);
  const audit = parseWorkflowRunConfig(result.identityEvidenceAudit);
  const browserWarning = parseWorkflowRunConfig(result.browserFallback).message;
  let errors: string[] = [];
  try {
    errors = nonEmptyStrings(JSON.parse(run.errors ?? "[]"));
  } catch {
    // An unreadable list is no reason.
  }
  const summary = typeof result.summary === "string" ? result.summary.trim().split("\n")[0] : "";
  return nonEmptyStrings(audit.violations)[0]
    ?? errors.find((entry) => entry !== browserWarning)
    ?? (summary || null);
}

/**
 * The agent puts this text between quotes in a shell command, and it can hold words from a web
 * page. Keep letters, digits and plain punctuation only.
 */
function calendarTaskErrorText(text: string): string {
  const plain = text
    .replace(/[^\p{L}\p{M}\p{N} .,:;()/_@+=-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = [...plain];
  return chars.length <= CALENDAR_TASK_ERROR_MAX_CHARS
    ? plain
    : `${chars.slice(0, CALENDAR_TASK_ERROR_MAX_CHARS - 3).join("").trimEnd()}...`;
}

function resolveCalendarTaskReport(input: {
  run: WorkflowRun | undefined;
  launchConfirmed: boolean;
  dispatchState: SnowballCalendarDispatchResult["dispatchState"];
  launchError: string | undefined;
}): Pick<SnowballCalendarDispatchResult, "calendarTaskAction" | "calendarTaskError"> {
  const { run, launchConfirmed, dispatchState, launchError } = input;
  if (run?.status === "completed") return { calendarTaskAction: "complete" };

  const fail = (reason: string) => ({
    calendarTaskAction: "fail" as const,
    calendarTaskError: calendarTaskErrorText(reason),
  });
  if (run?.status === "cancelled") return fail("The Network Snowball run was cancelled.");
  if (!run || run.status === "failed" || dispatchState === "failed") {
    const reason = (run && runFailureReason(run)) || launchError || "no reason was recorded";
    return fail(`The Network Snowball run failed: ${reason}`);
  }

  const startedAtMs = (run.startedAt ?? run.createdAt) * 1000;
  if (Date.now() - startedAtMs < SNOWBALL_CALENDAR_RESULT_WAIT_MS) {
    return { calendarTaskAction: "wait" };
  }
  return launchConfirmed
    ? { calendarTaskAction: "complete" }
    // Not a failed run: nobody knows whether it started, and the reason has to say so.
    : fail(`The start of the Network Snowball run was not confirmed within ${SNOWBALL_CALENDAR_RESULT_WAIT_MS / 60_000} minutes. The run may still have started. Check it in Signals.`);
}

export async function dispatchSnowballCalendarTask(
  context: SnowballCalendarDispatchContext,
  signalsBaseUrl: string,
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<SnowballCalendarDispatchResult> {
  context = { ...context, workflowRunConfig: { ...context.workflowRunConfig,
    ...(context.queueMeta?.seedValue ? { seedValue: context.queueMeta.seedValue } : {}) } };
  let launchConfirmed = false;
  let dispatchState: SnowballCalendarDispatchResult["dispatchState"] = "failed";
  let workflowRunId: string | null = null;
  let workflowStatus: string | null = null;
  let duplicate = false;
  let launchError: string | undefined;
  let alreadyEnded = false;

  const template = getSystemTemplateByName(context.workflowTemplate);
  if (!template) {
    launchError = `Workflow template '${context.workflowTemplate}' not found`;
  } else {
    const reservation = reserveCalendarWorkflowRun(context, template.id);
    workflowRunId = reservation.run.id;
    workflowStatus = reservation.run.status;
    duplicate = reservation.duplicate;

    if (launchesInProgress.has(reservation.run.id)) {
      dispatchState = "uncertain";
    } else if (reservation.run.status === "pending") {
      launchesInProgress.add(reservation.run.id);
      const launch = await runTemplateViaRtx({
        templateId: template.id,
        config: {
          ...sanitizeNetworkSnowballConfigRecord(context.workflowRunConfig),
          [SNOWBALL_CALENDAR_DISPATCH_CONFIG_KEY]: {
            version: 1,
            taskUuid: context.taskUuid,
            calendarEventUuid: context.calendarEventUuid,
          },
        },
        signalsBaseUrl,
        existingRunId: reservation.run.id,
        // The calendar task needs the answer now, so this run joins an agent that works (#556).
        cannotWait: true,
      }, env as NodeJS.ProcessEnv, fetchImpl).finally(() => {
        launchesInProgress.delete(reservation.run.id);
      });
      dispatchState = launch.success
        ? (launch.dispatchState === "uncertain" ? "uncertain" : "accepted")
        : (launch.details?.dispatchState === "uncertain" ? "uncertain" : "failed");
      launchConfirmed = dispatchState === "accepted";
      if (!launch.success) {
        launchError = launch.error;
      }
      const launchedRun = getWorkflowRun(reservation.run.id);
      workflowStatus = launchedRun?.status ?? (launch.success ? "running" : "failed");
    } else {
      const persistedState = readWorkflowTerminalLifecycle(reservation.run.config)?.dispatch.state;
      if (reservation.run.status === "completed") {
        // Only the agent's own report completes a run, so the launch did arrive,
        // whatever RealTimeX could confirm at the time (#679).
        launchConfirmed = true;
        dispatchState = "accepted";
      } else if (persistedState === "uncertain" || persistedState === "dispatching") {
        dispatchState = "uncertain";
      } else if (reservation.run.status === "running") {
        // A run is set running before the terminal receives it. Only durable
        // acceptance evidence permits a duplicate callback to report success.
        launchConfirmed = persistedState === "accepted";
        dispatchState = launchConfirmed ? "accepted" : "uncertain";
      } else if (
        reservation.run.status === "failed" ||
        reservation.run.status === "cancelled"
      ) {
        alreadyEnded = true;
        launchError = `Workflow run ${reservation.run.id} is already ${reservation.run.status}`;
      }
    }
  }

  // Reporting belongs to the assigned terminal's authenticated realtimex-task
  // capability; Signals only says what to report. Never acknowledge with a label
  // or tear down a successor session: every dispatch is a turn in the one Snowball
  // Scheduler thread, and the next dispatch can reuse the same session. The three
  // deprecated fields below keep the response shape only (#648).
  return {
    success: launchConfirmed && !launchError,
    workflowRunId, workflowStatus, duplicate, dispatchState,
    ...resolveCalendarTaskReport({
      run: workflowRunId ? getWorkflowRun(workflowRunId) : undefined,
      launchConfirmed, dispatchState,
      // "already failed" is not a reason.
      launchError: alreadyEnded ? undefined : launchError,
    }),
    calendarTaskAcknowledged: false,
    dispatcherTerminalSessionId: null,
    dispatcherReleaseScheduled: false,
    ...(!launchConfirmed ? { error: launchError || "Workflow launch is unresolved; reconcile this task before reporting success." } : {}),
  };
}
