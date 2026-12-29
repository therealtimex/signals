import { and, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import {
  keepProfilePipelineBacklog,
  listProfilePipelineBacklog,
  type ProfilePipelineFilters,
  withoutScoreLimit,
} from "@/lib/db/queries/profile-pipeline-backlog";
import { personaJobs, workflowRuns } from "@/lib/db/schema";
import type { EnvLike } from "@/lib/rtx/env";
import { postWorkflowCompletionThreadMessage } from "@/lib/rtx/workflow-completion-thread";
import { runAgainAdvice, withContinuation } from "@/lib/workflows/pipeline/pipeline-chain";

/** A run of a pipeline template, as opposed to a run of an agent. */
export const isPipelineRun = sql<number>`(json_valid(${workflowRuns.config}) AND json_extract(${workflowRuns.config}, '$.pipeline') IS NOT NULL)`;

function storedErrors(raw: string | null): string[] {
  try {
    const parsed = JSON.parse(raw ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

type StoredConfig = { explicit?: boolean; filters?: ProfilePipelineFilters; selectedContactIds?: string[] };

/** The contacts that this run and the batches before it have taken. */
function contactsTakenByPress(run: typeof workflowRuns.$inferSelect): string[] {
  const nextRunId = sql<string | null>`CASE WHEN json_valid(${workflowRuns.result}) THEN json_extract(${workflowRuns.result}, '$.continuation.nextRunId') END`;
  const runs = db.select({ id: workflowRuns.id, config: workflowRuns.config, nextRunId })
    .from(workflowRuns)
    .where(and(eq(workflowRuns.templateId, run.templateId!), isPipelineRun))
    .all();
  const before = new Map(runs.map((other) => [other.nextRunId, other]));
  const taken: string[] = [];
  let batch: Pick<typeof run, "id" | "config"> | undefined = run;
  while (batch) {
    const config = JSON.parse(batch.config!) as StoredConfig;
    taken.push(...(config.selectedContactIds ?? []));
    const id: string = batch.id;
    batch = before.get(id);
    before.delete(id);
  }
  return taken;
}

/** What is due for the filters, and what this press has begun: its own work raises the score. */
function countLeft(run: typeof workflowRuns.$inferSelect, filters: ProfilePipelineFilters | undefined): number {
  return new Set([
    ...listProfilePipelineBacklog(filters),
    ...keepProfilePipelineBacklog(contactsTakenByPress(run), withoutScoreLimit(filters)),
  ]).size;
}

/**
 * End the pipeline runs that a former server process left running (#183). They work inside the
 * server, so nobody goes on with them, and one of them would refuse every later start. Each run that
 * this call ends sends its report (#556); the start of Signals doesn't wait for that.
 */
export function failInterruptedPipelineRuns(
  processStartedAt = Math.floor(Date.now() / 1000 - process.uptime()),
  env: EnvLike = process.env,
  fetchImpl: typeof fetch = fetch,
): number {
  // Whole seconds: a run of the second in which this process started may be its own.
  const interrupted = db.select().from(workflowRuns)
    .where(and(eq(workflowRuns.status, "running"), lt(workflowRuns.startedAt, processStartedAt), isPipelineRun))
    .all();
  if (interrupted.length === 0) return 0;

  const now = Math.floor(Date.now() / 1000);
  // Only while it is still running: a run that ended in the meantime keeps its outcome.
  const end = (id: string, errors: string[], result?: string) => db.update(workflowRuns)
    .set({ status: "failed", completedAt: now, updatedAt: now, errors: JSON.stringify(errors), result })
    .where(and(eq(workflowRuns.id, id), eq(workflowRuns.status, "running")))
    .run().changes > 0;
  const ended: typeof interrupted = [];
  for (const run of interrupted) {
    const config = JSON.parse(run.config!) as StoredConfig;
    const left = config.explicit
      ? keepProfilePipelineBacklog(config.selectedContactIds ?? [], withoutScoreLimit(config.filters)).length
      : countLeft(run, config.filters);
    const advice = left === 0 || config.explicit ? ""
      : ` ${left === 1 ? "1 contact still needs" : `${left} contacts still need`} profile work. ${runAgainAdvice(config.filters)}`;
    const reason = "Signals was closed or restarted during this run.";
    const isEnded = end(run.id, [...storedErrors(run.errors), reason], withContinuation(run.result, {
      outcome: "stopped", remaining: left, message: `${reason}${advice}`,
    }));
    if (isEnded) ended.push(run);
  }

  // The persona that was being written. One with a job belongs to a RealTimeX agent that may still answer.
  const personaRuns = db.select({ id: workflowRuns.id }).from(workflowRuns)
    .leftJoin(personaJobs, eq(personaJobs.workflowRunId, workflowRuns.id))
    .where(and(
      eq(workflowRuns.status, "running"),
      eq(workflowRuns.workflowType, "persona"),
      inArray(workflowRuns.parentWorkflowId, interrupted.map((run) => run.id)),
      isNull(personaJobs.id),
    )).all();
  for (const run of personaRuns) {
    end(run.id, ["Signals was closed or restarted while this persona was written."]);
  }
  for (const run of ended) void postWorkflowCompletionThreadMessage(run, env, fetchImpl);
  return interrupted.length;
}
