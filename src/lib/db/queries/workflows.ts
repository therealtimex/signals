import { eq, and, desc, count, asc, sql, SQL, isNull, inArray } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db, type DbRunner } from "@/lib/db/client";
import { workflowRuns, workflowSteps } from "@/lib/db/schema";
import type {
  WorkflowRun,
  NewWorkflowRun,
  WorkflowStep,
  NewWorkflowStep,
  WorkflowRunWithSteps,
  PaginatedResult,
} from "@/lib/db/types";
import {
  readWorkflowRunThread,
  readWorkflowTerminalLifecycle,
  RTX_ORCHESTRATOR_TERMINAL_LIFECYCLE_CONFIG_KEY,
  UNCERTAIN_DISPATCH_CLEANUP_REASON,
} from "@/lib/rtx/workflow-terminal-lifecycle";
import { RUN_THREAD_CONFIG_KEY } from "@/lib/rtx/run-thread-record";
import { WAITING_RUN_CONFIG_KEY, readContinuedRunId } from "@/lib/rtx/waiting-run-record";
import { resultKeepingNurtureDecisions } from "@/lib/db/queries/nurture-decision-result";
import { CANCEL_RUN_TOOL } from "@/lib/rtx/cancelled-agent";
import { COMPLETION_CARD_TOOL } from "@/lib/workflows/completion-card-step";
import { workflowRunStatusesThatMayBecome } from "@/lib/db/queries/workflow-run-status";
import { pageOffset } from "@/lib/pagination";

// ── Workflow Runs ──────────────────────────────

export function createWorkflowRun(
  data: Omit<NewWorkflowRun, "id"> & { id?: string },
): WorkflowRun {
  const id = data.id ?? nanoid();
  const { id: _ignored, ...rest } = data;
  db.insert(workflowRuns).values({ ...rest, id }).run();
  return db.select().from(workflowRuns).where(eq(workflowRuns.id, id)).get()!;
}

/** The runs that this one continues (#850), the nearest first. */
export function listEarlierRuns(config: string | null | undefined): WorkflowRun[] {
  const earlier = new Map<string, WorkflowRun>();
  let id = readContinuedRunId(config);
  while (id && !earlier.has(id)) {
    const run = db.select().from(workflowRuns).where(eq(workflowRuns.id, id)).get();
    if (!run) break;
    earlier.set(id, run);
    id = readContinuedRunId(run.config);
  }
  return [...earlier.values()];
}

/**
 * Update a run. A write that sets `status` applies only when the run's current status may change to
 * it (`WORKFLOW_RUN_TRANSITIONS`); the check is part of the UPDATE, so a writer acting on a stale
 * read cannot undo a newer outcome. A refused write changes nothing, logs a warning, and returns the
 * run as it is, so the caller can see the status it kept. Writes without `status` always apply.
 * A new `result` keeps the run's recorded next-step decisions (#550).
 */
export function updateWorkflowRun(
  id: string,
  data: Partial<
    Pick<
      WorkflowRun,
      | "status"
      | "totalItems"
      | "processedItems"
      | "successItems"
      | "skippedItems"
      | "errorItems"
      | "result"
      | "errors"
      | "startedAt"
      | "completedAt"
      | "model"
      | "inputTokens"
      | "outputTokens"
      | "costUsd"
      | "sourceTotal"
      | "sourceProcessed"
      | "config"
    >
  >,
  runner: DbRunner = db,
): WorkflowRun | undefined {
  const existing = runner
    .select()
    .from(workflowRuns)
    .where(eq(workflowRuns.id, id))
    .get();
  if (!existing) return undefined;

  const changed = runner
    .update(workflowRuns)
    .set({
      ...data,
      ...(data.result !== undefined ? { result: resultKeepingNurtureDecisions(data.result) } : {}),
      updatedAt: Math.floor(Date.now() / 1000),
    })
    .where(
      data.status === undefined
        ? eq(workflowRuns.id, id)
        : and(
            eq(workflowRuns.id, id),
            inArray(workflowRuns.status, workflowRunStatusesThatMayBecome(data.status)),
          ),
    )
    .run();

  const current = runner.select().from(workflowRuns).where(eq(workflowRuns.id, id)).get();
  if (changed.changes === 0 && current && data.status !== undefined) {
    // The refused write's errors are logged, so a failure reported after the run finished
    // (an execution catch after its final write, say) is not lost with the write.
    console.warn(
      `[workflows] Refused to change workflow run ${id} from ${current.status} to ${data.status}; ` +
        "the run and its other fields are unchanged." +
        (data.errors ? ` Refused errors: ${data.errors}` : ""),
    );
  }
  return current;
}

export function getWorkflowRun(id: string): WorkflowRunWithSteps | undefined {
  const run = db
    .select()
    .from(workflowRuns)
    .where(eq(workflowRuns.id, id))
    .get();
  if (!run) return undefined;

  const steps = db
    .select()
    .from(workflowSteps)
    .where(eq(workflowSteps.workflowRunId, id))
    .orderBy(asc(workflowSteps.stepIndex))
    .all();

  return { ...run, steps };
}

export function listWorkflowRuns(opts?: {
  /** Exact run ID: the run, or nothing. */
  id?: string;
  status?: WorkflowRun["status"];
  workflowType?: WorkflowRun["workflowType"];
  templateId?: string;
  /** When true, omit child runs (e.g. per-contact persona steps spawned by a pipeline). */
  topLevelOnly?: boolean;
  page?: number;
  pageSize?: number;
}): PaginatedResult<WorkflowRun> {
  const conditions: SQL[] = [];

  if (opts?.id) {
    conditions.push(eq(workflowRuns.id, opts.id));
  }
  if (opts?.topLevelOnly) {
    conditions.push(isNull(workflowRuns.parentWorkflowId));
  }

  if (opts?.status) {
    conditions.push(
      eq(
        workflowRuns.status,
        opts.status as "pending" | "running" | "paused" | "completed" | "failed" | "cancelled"
      )
    );
  }
  if (opts?.workflowType) {
    conditions.push(
      eq(
        workflowRuns.workflowType,
        opts.workflowType as
          | "sync"
          | "import"
          | "enrich"
          | "search"
          | "prune"
          | "sequence"
          | "agent"
          | "simulate"
          | "calibrate"
          | "persona"
          | "runbook"
      )
    );
  }
  if (opts?.templateId) {
    conditions.push(eq(workflowRuns.templateId, opts.templateId));
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const total =
    db
      .select({ value: count() })
      .from(workflowRuns)
      .where(whereClause)
      .get()?.value ?? 0;

  const page = opts?.page ?? 1;
  const pageSize = opts?.pageSize ?? 25;

  const data = db
    .select()
    .from(workflowRuns)
    .where(whereClause)
    .orderBy(desc(workflowRuns.createdAt))
    .limit(pageSize)
    .offset(pageOffset(page, pageSize))
    .all();

  return { data, total };
}

/** Running template-agent workflow runs that still hold a linked RTX terminal session. */
export function listRunningTerminalAgentWorkflowRuns(): WorkflowRun[] {
  return db
    .select()
    .from(workflowRuns)
    .where(
      and(
        eq(workflowRuns.status, "running"),
        sql`${workflowRuns.workflowType} != 'persona'`,
        sql`json_valid(${workflowRuns.config})`,
        sql`(
          (json_extract(${workflowRuns.config}, '$.rtxRuntimeSessionId') IS NOT NULL
            AND trim(json_extract(${workflowRuns.config}, '$.rtxRuntimeSessionId')) != '')
          OR
          (json_extract(${workflowRuns.config}, '$.rtxTerminalLifecycle.version') = 1
            AND json_extract(${workflowRuns.config}, '$.rtxTerminalLifecycle.dispatch.state') IN ('dispatching', 'uncertain'))
        )`,
      ),
    )
    .all();
}

/**
 * Contact Web Research runs that have not finished yet (`pending` or `running`), whether or not
 * their dispatch ever reached a terminal. The dispatch-liveness watchdog (#572) decides which of
 * them are lost.
 */
export function listActiveContactWebResearchRuns(): WorkflowRun[] {
  return db
    .select()
    .from(workflowRuns)
    .where(
      and(
        sql`${workflowRuns.status} IN ('pending', 'running')`,
        sql`json_valid(${workflowRuns.config})`,
        sql`json_type(${workflowRuns.config}, '$.contactWebResearch') = 'object'`,
        // A run that waits in Signals has no agent that could be lost (#556).
        sql`NOT (${workflowRuns.status} = 'pending'
          AND json_type(${workflowRuns.config}, ${`$.${WAITING_RUN_CONFIG_KEY}`}) IS NOT NULL)`,
      ),
    )
    .all();
}

/**
 * Unfinished runs kept live with a scope after an uncertain handoff (#581). The dispatch-liveness
 * watchdog covers them as it covers Contact Web Research runs, but only while the dispatch is still
 * recorded as uncertain: a run later recorded as accepted is left to the 4-hour timeout, as any
 * accepted run is.
 */
export function listActiveUncertainScopeHoldRuns(): WorkflowRun[] {
  return db
    .select()
    .from(workflowRuns)
    .where(
      and(
        sql`${workflowRuns.status} IN ('pending', 'running')`,
        sql`json_valid(${workflowRuns.config})`,
        sql`json_extract(${workflowRuns.config}, '$._uncertainDispatchScopeHold') = 1`,
        sql`json_extract(${workflowRuns.config}, '$.rtxTerminalLifecycle.dispatch.state') = 'uncertain'`,
      ),
    )
    .all();
}

/**
 * Unix seconds of the newest step recorded for a run, or null when it has none. The report that Signals
 * sends at the end doesn't count, and neither does a person's cancelling: they are no signs of the agent.
 */
export function getLatestWorkflowStepCreatedAt(workflowRunId: string): number | null {
  const row = db
    .select({ createdAt: sql<number | null>`max(${workflowSteps.createdAt})` })
    .from(workflowSteps)
    .where(and(eq(workflowSteps.workflowRunId, workflowRunId), sql`coalesce(${workflowSteps.tool}, '') NOT IN (${COMPLETION_CARD_TOOL}, ${CANCEL_RUN_TOOL})`))
    .get();
  return typeof row?.createdAt === "number" ? row.createdAt : null;
}

/**
 * The most recent runs of one template that were handed to one RTX thread, newest handoff first.
 * Used to judge whether the template's shared thread is still fit to receive a dispatch (#572).
 *
 * Only runs that reached dispatch (a terminal lifecycle, or a legacy runtime session id) count, so
 * runs that failed before dispatch cannot push an older handoff out of the window. They are ordered
 * by when the handoff began, not when the row was created: dispatch follows an asynchronous
 * preflight, so an earlier-created run can be handed over after a later one.
 */
export function listRecentDispatchedTemplateRunsOnThread(
  templateId: string,
  threadSlug: string,
  limit = 10,
): WorkflowRun[] {
  const dispatchStartedAtMs = sql`coalesce(json_extract(${workflowRuns.config}, '$.rtxTerminalLifecycle.dispatch.startedAt'), ${workflowRuns.startedAt} * 1000, ${workflowRuns.createdAt} * 1000)`;
  return db
    .select()
    .from(workflowRuns)
    .where(
      and(
        eq(workflowRuns.templateId, templateId),
        sql`json_valid(${workflowRuns.config})`,
        sql`json_extract(${workflowRuns.config}, '$.rtxThreadSlug') = ${threadSlug}`,
        sql`(json_type(${workflowRuns.config}, '$.rtxTerminalLifecycle') = 'object' OR trim(coalesce(json_extract(${workflowRuns.config}, '$.rtxRuntimeSessionId'), '')) <> '')`,
      ),
    )
    .orderBy(desc(dispatchStartedAtMs), desc(workflowRuns.createdAt), desc(sql`rowid`))
    .limit(limit)
    .all();
}

/**
 * The unfinished runs of a template that took a thread for an agent, newest first (#556): with the
 * record of the choice, or handed over without one.
 */
export function listUnfinishedTemplateAgentRuns(templateId: string): WorkflowRun[] {
  return db
    .select()
    .from(workflowRuns)
    .where(
      and(
        eq(workflowRuns.templateId, templateId),
        inArray(workflowRuns.status, ["pending", "running", "paused"]),
        sql`json_valid(${workflowRuns.config})`,
        sql`(json_type(${workflowRuns.config}, ${`$.${RUN_THREAD_CONFIG_KEY}`}) = 'object'
          OR json_type(${workflowRuns.config}, '$.rtxTerminalLifecycle') = 'object'
          OR trim(coalesce(json_extract(${workflowRuns.config}, '$.rtxRuntimeSessionId'), '')) <> '')`,
      ),
    )
    .orderBy(desc(workflowRuns.createdAt), desc(sql`rowid`))
    .all();
}

/**
 * The threads a template has besides its own (#556), by number. No table holds them: the run that
 * took a number last says which thread it is.
 */
export function listFurtherTemplateThreads(
  templateId: string,
  workspaceSlug: string,
): Map<number, string> {
  const number = sql<number>`json_extract(${workflowRuns.config}, ${`$.${RUN_THREAD_CONFIG_KEY}.number`})`;
  const claimedAt = sql`json_extract(${workflowRuns.config}, ${`$.${RUN_THREAD_CONFIG_KEY}.claimedAt`})`;
  const rows = db
    .select({
      number,
      threadSlug: sql<string | null>`json_extract(${workflowRuns.config}, '$.rtxThreadSlug')`,
    })
    .from(workflowRuns)
    .where(
      and(
        eq(workflowRuns.templateId, templateId),
        sql`json_valid(${workflowRuns.config})`,
        sql`${number} >= 2`,
        sql`json_extract(${workflowRuns.config}, '$.rtxWorkspaceSlug') = ${workspaceSlug}`,
      ),
    )
    .orderBy(asc(claimedAt), asc(sql`rowid`))
    .all();
  return new Map(rows.flatMap((row) => (row.threadSlug ? [[row.number, row.threadSlug]] : [])));
}

/** Keep thread-owned browsers while any other nonterminal run uses the same routing. */
export function hasOtherNonTerminalWorkflowRunOnThread(
  runId: string,
  thread: { workspaceSlug: string; threadSlug: string },
): boolean {
  // Narrow in SQLite, then use the shared parser so malformed lifecycle records fall back
  // exactly as they do for the completing run and watchdog. The per-field OR also covers a
  // dispatch that recorded only one routing field alongside the legacy config. Substring
  // matching is deliberately broad: SQLite trim does not cover all whitespace JS trim accepts.
  return db.select({ config: workflowRuns.config }).from(workflowRuns).where(and(
    sql`${workflowRuns.id} <> ${runId}`,
    sql`${workflowRuns.status} IN ('pending', 'running', 'paused')`,
    sql`json_valid(${workflowRuns.config})`,
    sql`(instr(json_extract(${workflowRuns.config}, '$.rtxTerminalLifecycle.dispatch.routing.workspaceSlug'), ${thread.workspaceSlug}) > 0
      OR instr(json_extract(${workflowRuns.config}, '$.rtxWorkspaceSlug'), ${thread.workspaceSlug}) > 0)`,
    sql`(instr(json_extract(${workflowRuns.config}, '$.rtxTerminalLifecycle.dispatch.routing.threadSlug'), ${thread.threadSlug}) > 0
      OR instr(json_extract(${workflowRuns.config}, '$.rtxThreadSlug'), ${thread.threadSlug}) > 0)`,
  )).all().some((run) => {
    const routing = readWorkflowRunThread(run.config);
    return routing?.workspaceSlug === thread.workspaceSlug && routing.threadSlug === thread.threadSlug;
  });
}

export type SettledWorkflowRun = Pick<WorkflowRun, "id" | "status" | "config" | "result"> & {
  settledAt: number;
};

/** Finished runs that ended at or after `sinceSec` (unix seconds), with when they ended. */
export function listWorkflowRunsSettledSince(sinceSec: number): SettledWorkflowRun[] {
  const settledAt = sql<number>`coalesce(${workflowRuns.completedAt}, ${workflowRuns.updatedAt})`;
  return db
    .select({
      id: workflowRuns.id,
      status: workflowRuns.status,
      config: workflowRuns.config,
      result: workflowRuns.result,
      settledAt,
    })
    .from(workflowRuns)
    .where(
      and(
        sql`${workflowRuns.status} IN ('completed', 'failed', 'cancelled')`,
        sql`${settledAt} >= ${sinceSec}`,
      ),
    )
    .all();
}

/** An orchestrator that never dispatches a follow-on leaves its hand-off open; stop waiting then. */
const OPEN_ORCHESTRATOR_HAND_OFF_MS = 4 * 60 * 60 * 1000;

/**
 * Whether another run's hand-off to the orchestrator on this thread may still be worked on. One that
 * RealTimeX could not confirm counts too: Signals asks for its cleanup right away, so it stays open
 * until its orchestrator reports or its terminal is released.
 */
export function hasOpenOrchestratorHandOffOnThread(
  runId: string,
  thread: { workspaceSlug: string; threadSlug: string },
  nowMs = Date.now(),
): boolean {
  const path = "$.rtxOrchestratorTerminalLifecycle";
  return db
    .select({ config: workflowRuns.config })
    .from(workflowRuns)
    .where(
      and(
        sql`${workflowRuns.id} <> ${runId}`,
        sql`json_valid(${workflowRuns.config})`,
        sql`json_extract(${workflowRuns.config}, ${`${path}.dispatch.startedAt`}) > ${nowMs - OPEN_ORCHESTRATOR_HAND_OFF_MS}`,
        sql`(json_extract(${workflowRuns.config}, ${`${path}.cleanup.requested`}) = 0
          OR (json_extract(${workflowRuns.config}, ${`${path}.dispatch.state`}) = 'uncertain'
            AND json_extract(${workflowRuns.config}, ${`${path}.cleanup.reason`}) = ${UNCERTAIN_DISPATCH_CLEANUP_REASON}
            AND json_extract(${workflowRuns.config}, ${`${path}.cleanup.state`}) <> 'released'))`,
      ),
    )
    .all()
    .some((run) => {
      const dispatch = readWorkflowTerminalLifecycle(
        run.config,
        RTX_ORCHESTRATOR_TERMINAL_LIFECYCLE_CONFIG_KEY,
      )?.dispatch;
      return (
        dispatch !== undefined &&
        dispatch.state !== "failed" &&
        dispatch.routing.workspaceSlug.trim() === thread.workspaceSlug.trim() &&
        dispatch.routing.threadSlug.trim() === thread.threadSlug.trim()
      );
    });
}

/**
 * Fail a `pending`/`running` run only if nothing touched it since `expectedUpdatedAt`.
 *
 * A watchdog decides from a snapshot; a `complete_workflow_run` or progress write that lands between
 * that read and this write must win, so the update is a compare-and-set on status and `updatedAt`.
 */
export function failActiveWorkflowRunIfUnchanged(
  id: string,
  expectedUpdatedAt: number,
  data: Pick<WorkflowRun, "completedAt" | "errors" | "result"> & {
    errorItems?: number;
    config?: string;
  },
): WorkflowRun | undefined {
  const changed = db
    .update(workflowRuns)
    .set({
      ...data,
      result: resultKeepingNurtureDecisions(data.result),
      status: "failed",
      updatedAt: Math.floor(Date.now() / 1000),
    })
    .where(
      and(
        eq(workflowRuns.id, id),
        sql`${workflowRuns.status} IN ('pending', 'running')`,
        eq(workflowRuns.updatedAt, expectedUpdatedAt),
      ),
    )
    .run();
  if (changed.changes === 0) return undefined;
  return db.select().from(workflowRuns).where(eq(workflowRuns.id, id)).get();
}

/** Terminal workflow runs whose durable RTX cleanup intent is ready to reconcile. */
export function listWorkflowRunsPendingTerminalCleanup(
  nowMs = Date.now(),
  limit = 25,
): WorkflowRun[] {
  return db
    .select()
    .from(workflowRuns)
    .where(
      and(
        sql`${workflowRuns.status} IN ('completed', 'failed', 'cancelled')`,
        sql`json_valid(${workflowRuns.config})`,
        sql`(
          (
            json_extract(${workflowRuns.config}, '$.rtxTerminalLifecycle.version') = 1
            AND json_extract(${workflowRuns.config}, '$.rtxTerminalLifecycle.cleanup.requested') = 1
            AND json_extract(${workflowRuns.config}, '$.rtxTerminalLifecycle.cleanup.state') != 'released'
            AND coalesce(json_extract(${workflowRuns.config}, '$.rtxTerminalLifecycle.cleanup.nextAttemptAt'), 0) <= ${nowMs}
            AND coalesce(json_extract(${workflowRuns.config}, '$.rtxTerminalLifecycle.cleanup.leaseUntil'), 0) <= ${nowMs}
          )
          OR
          (
            json_extract(${workflowRuns.config}, '$.rtxOrchestratorTerminalLifecycle.version') = 1
            AND json_extract(${workflowRuns.config}, '$.rtxOrchestratorTerminalLifecycle.cleanup.requested') = 1
            AND json_extract(${workflowRuns.config}, '$.rtxOrchestratorTerminalLifecycle.cleanup.state') != 'released'
            AND coalesce(json_extract(${workflowRuns.config}, '$.rtxOrchestratorTerminalLifecycle.cleanup.nextAttemptAt'), 0) <= ${nowMs}
            AND coalesce(json_extract(${workflowRuns.config}, '$.rtxOrchestratorTerminalLifecycle.cleanup.leaseUntil'), 0) <= ${nowMs}
          )
        )`,
      ),
    )
    .orderBy(asc(workflowRuns.updatedAt))
    .limit(Math.max(1, Math.min(limit, 25)))
    .all();
}

/** Nonterminal runs that may still own a terminal runtime in a shared thread. */
export function listNonTerminalWorkflowRunsWithTerminalLifecycle(): WorkflowRun[] {
  return db
    .select()
    .from(workflowRuns)
    .where(
      and(
        sql`${workflowRuns.status} IN ('pending', 'running', 'paused')`,
        sql`json_valid(${workflowRuns.config})`,
        sql`(
          json_extract(${workflowRuns.config}, '$.rtxTerminalLifecycle.version') = 1
          OR json_extract(${workflowRuns.config}, '$.rtxOrchestratorTerminalLifecycle.version') = 1
          OR (
            trim(coalesce(json_extract(${workflowRuns.config}, '$.rtxWorkspaceSlug'), '')) != ''
            AND trim(coalesce(json_extract(${workflowRuns.config}, '$.rtxThreadSlug'), '')) != ''
          )
        )`,
      ),
    )
    .all();
}

/**
 * Latest file-import run for a platform (config.platform), regardless of
 * status. Drives last-run stats on the Workflows import card.
 */
export function getLatestImportRun(platform: string): WorkflowRun | undefined {
  return db
    .select()
    .from(workflowRuns)
    .where(
      and(
        eq(workflowRuns.workflowType, "import"),
        sql`json_valid(${workflowRuns.config})`,
        sql`json_extract(${workflowRuns.config}, '$.platform') = ${platform}`,
      ),
    )
    // rowid tiebreak: a combined upload (e.g. X archive contacts + posts)
    // records runs within the same epoch second — latest inserted wins.
    .orderBy(desc(workflowRuns.createdAt), desc(workflowRuns.startedAt), desc(sql`rowid`))
    .limit(1)
    .get();
}

// ── Workflow Steps ─────────────────────────────

export function createWorkflowStep(
  data: Omit<NewWorkflowStep, "id">
): WorkflowStep {
  const id = nanoid();
  db.insert(workflowSteps).values({ ...data, id }).run();
  return db
    .select()
    .from(workflowSteps)
    .where(eq(workflowSteps.id, id))
    .get()!;
}

export function listWorkflowSteps(workflowRunId: string): WorkflowStep[] {
  return db
    .select()
    .from(workflowSteps)
    .where(eq(workflowSteps.workflowRunId, workflowRunId))
    .orderBy(asc(workflowSteps.stepIndex))
    .all();
}

/** Get the next step index for a workflow run. */
export function nextStepIndex(workflowRunId: string): number {
  const last = db
    .select({ stepIndex: workflowSteps.stepIndex })
    .from(workflowSteps)
    .where(eq(workflowSteps.workflowRunId, workflowRunId))
    .orderBy(desc(workflowSteps.stepIndex))
    .limit(1)
    .get();
  return (last?.stepIndex ?? -1) + 1;
}
