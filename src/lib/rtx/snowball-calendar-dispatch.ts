import { createWorkflowRun, getWorkflowRun } from "@/lib/db/queries/workflows";
import { getSystemTemplateByName } from "@/lib/db/queries/workflow-templates";
import { runTemplateViaRtx } from "@/lib/agents/run-template-via-rtx";
import { type EnvLike } from "@/lib/rtx/env";
import { readWorkflowTerminalLifecycle } from "@/lib/rtx/workflow-terminal-lifecycle";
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
  calendarTaskAcknowledged: boolean;
  calendarTaskError?: string;
  /**
   * @deprecated Always `null`. Signals no longer looks up or releases the
   * dispatcher's terminal session. Kept only for the response shape (#648).
   */
  dispatcherTerminalSessionId: string | null;
  /**
   * @deprecated Always `false`. The Snowball Scheduler thread keeps its one
   * dispatcher session until RealTimeX ends it. Kept only for the response
   * shape (#648).
   */
  dispatcherReleaseScheduled: boolean;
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
    ...sanitizeNetworkSnowballConfigRecord(context.workflowRunConfig),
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

  const template = getSystemTemplateByName(context.workflowTemplate);
  if (!template) {
    launchError = `Workflow template '${context.workflowTemplate}' not found`;
  } else {
    const reservation = reserveCalendarWorkflowRun(context, template.id);
    workflowRunId = reservation.run.id;
    workflowStatus = reservation.run.status;
    duplicate = reservation.duplicate;

    if (reservation.run.status === "pending") {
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
      }, env as NodeJS.ProcessEnv, fetchImpl);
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
      if (persistedState === "uncertain" || persistedState === "dispatching") {
        dispatchState = "uncertain";
      } else if (["running", "completed"].includes(reservation.run.status)) {
        // A run is set running before the terminal receives it. Only durable
        // acceptance evidence permits a duplicate callback to report success.
        launchConfirmed = persistedState === "accepted";
        dispatchState = launchConfirmed ? "accepted" : "uncertain";
      } else if (
        reservation.run.status === "failed" ||
        reservation.run.status === "cancelled"
      ) {
        launchError = `Workflow run ${reservation.run.id} is already ${reservation.run.status}`;
      }
    }
  }

  // Reporting belongs to the assigned terminal's authenticated realtimex-task
  // capability. Never acknowledge with a label or tear down a successor session:
  // every dispatch is a turn in the one Snowball Scheduler thread, and the next
  // dispatch can reuse the same session. The three deprecated fields below keep
  // the response shape only (#648).
  return {
    success: launchConfirmed && !launchError,
    workflowRunId, workflowStatus, duplicate, dispatchState,
    calendarTaskAcknowledged: false,
    dispatcherTerminalSessionId: null,
    dispatcherReleaseScheduled: false,
    ...(!launchConfirmed ? { error: launchError || "Workflow launch is unresolved; reconcile this task before reporting success." } : {}),
  };
}
