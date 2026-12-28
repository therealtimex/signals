/** When Signals last heard anything about a run, and how long silence may last. No RealTimeX. */
import type { WorkflowRun } from "@/lib/db/types";
import type { EnvLike } from "@/lib/rtx/env";
import { readWorkflowTerminalLifecycle } from "@/lib/rtx/workflow-terminal-lifecycle";

/**
 * Dispatch-liveness window for Contact Web Research (#572), and for scoped runs kept live after an
 * uncertain handoff (#581). Healthy research runs finish in 3–6 minutes; a run with no heartbeat for
 * this long, and no busy terminal of its own, was lost in dispatch. While RealTimeX cannot say what
 * the terminal is doing, or the terminal stays busy on the run, the hold lasts up to the terminal-run
 * timeout (4 hours by default) instead. An uncertain dispatch knows no session of its own, so for it
 * any busy terminal in the run's thread counts.
 */
export const DEFAULT_WORKFLOW_DISPATCH_LIVENESS_TIMEOUT_MS = 15 * 60 * 1000;
export const WORKFLOW_DISPATCH_LIVENESS_TIMEOUT_ENV = "WORKFLOW_DISPATCH_LIVENESS_TIMEOUT_MS";

export function resolveWorkflowDispatchLivenessTimeoutMs(env: EnvLike = process.env): number {
  const parsed = Number.parseInt(env[WORKFLOW_DISPATCH_LIVENESS_TIMEOUT_ENV] ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_WORKFLOW_DISPATCH_LIVENESS_TIMEOUT_MS;
}

/**
 * The last moment Signals heard anything about a run, in epoch milliseconds.
 *
 * Heartbeats are the signals Signals already receives, all local:
 * - the run row's `updatedAt` (every Signals-side write: dispatch settle, progress, cohort records);
 * - the newest workflow step recorded for the run (tool calls Signals logs against it);
 * - the terminal lifecycle's dispatch `startedAt`/`settledAt` (when Signals handed it to RTX).
 * `startedAt`/`createdAt` anchor runs that never got further than the row (`pending`).
 */
export function getWorkflowRunHeartbeatAtMs(
  run: Pick<WorkflowRun, "config" | "createdAt" | "startedAt" | "updatedAt">,
  latestStepCreatedAtSec: number | null = null,
): number {
  const lifecycle = readWorkflowTerminalLifecycle(run.config);
  const candidates = [
    run.createdAt,
    run.startedAt,
    run.updatedAt,
    latestStepCreatedAtSec,
  ]
    .filter((value): value is number => typeof value === "number" && value > 0)
    .map((sec) => sec * 1000);
  if (lifecycle) {
    candidates.push(lifecycle.dispatch.startedAt);
    if (typeof lifecycle.dispatch.settledAt === "number") {
      candidates.push(lifecycle.dispatch.settledAt);
    }
  }
  return candidates.length > 0 ? Math.max(...candidates) : 0;
}
