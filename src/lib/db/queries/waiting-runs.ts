/**
 * The runs that wait in Signals until the agent of their template is done (#556). Every change here is
 * one conditional update on the row, so of two passes, also in two copies of this module, only one
 * sends a run.
 */
import { and, asc, eq, gte, inArray, sql, type SQL } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import { getWorkflowRun } from "@/lib/db/queries/workflows";
import { workflowRuns } from "@/lib/db/schema";
import type { WorkflowRun } from "@/lib/db/types";
import { RUN_THREAD_CONFIG_KEY } from "@/lib/rtx/run-thread-record";
import {
  STARTED_IN_CONFIG_KEY,
  WAITING_RUN_CONFIG_KEY,
  readWaitingRunRecord,
  type WaitingRunRecord,
} from "@/lib/rtx/waiting-run-record";
import { parseWorkflowRunConfig } from "@/lib/rtx/workflow-terminal-lifecycle";

// On globalThis, because a built server can hold this module more than once, and a development server
// loads it again after a change.
const START_KEY = Symbol.for("signals.rtx.waiting-run-sender");
const store = globalThis as typeof globalThis & { [START_KEY]?: string };
/** This start of Signals. A time wouldn't do: the clock can be set. */
export const THIS_START = (store[START_KEY] ??= nanoid());

const field = (name: string) =>
  sql`json_extract(${workflowRuns.config}, ${`$.${WAITING_RUN_CONFIG_KEY}.${name}`})`;
const hasRecord = and(sql`json_valid(${workflowRuns.config})`, sql`${field("since")} IS NOT NULL`)!;
const isNotHandedOver = sql`json_type(${workflowRuns.config}, '$.rtxTerminalLifecycle') IS NULL`;
const isWaiting = and(eq(workflowRuns.status, "pending"), hasRecord, isNotHandedOver)!;
/** Signals began to send it. It may have been handed over since. */
const isLeaving = and(
  eq(workflowRuns.status, "running"),
  hasRecord,
  sql`${field("claimedAt")} IS NOT NULL`,
)!;

function list(where: SQL): WorkflowRun[] {
  return db.select().from(workflowRuns).where(where)
    .orderBy(asc(field("since")), asc(sql`rowid`)).all();
}

/** The line of a template, oldest first: the runs that wait, and one that is being sent and has no thread yet. */
export function listTemplateLine(templateId: string): WorkflowRun[] {
  return list(and(
    eq(workflowRuns.templateId, templateId),
    sql`(${isWaiting} OR (${isLeaving} AND json_type(${workflowRuns.config}, ${`$.${RUN_THREAD_CONFIG_KEY}`}) IS NULL))`,
  )!);
}

export function listWaitingRuns(): WorkflowRun[] {
  return list(isWaiting);
}

function update(id: string, where: SQL, change: Partial<typeof workflowRuns.$inferInsert>): WorkflowRun | null {
  const { changes } = db.update(workflowRuns)
    .set({ ...change, updatedAt: Math.floor(Date.now() / 1000) })
    .where(and(eq(workflowRuns.id, id), where))
    .run();
  return changes > 0 ? getWorkflowRun(id) ?? null : null;
}

/**
 * Keep a run back that was being started. It holds no thread: an unfinished run with one keeps the old
 * terminal and its browsers open. A run that was handed over stays as it is.
 */
export function holdRun(id: string, record: WaitingRunRecord): WorkflowRun | null {
  return db.transaction(() => {
    const config = { ...parseWorkflowRunConfig(getWorkflowRun(id)?.config) };
    for (const key of ["rtxWorkspaceSlug", "rtxThreadSlug", "rtxRuntimeSessionId", RUN_THREAD_CONFIG_KEY]) {
      delete config[key];
    }
    return update(
      id,
      and(
        sql`${workflowRuns.status} IN ('pending', 'running')`,
        isNotHandedOver,
      )!,
      {
        status: "pending",
        startedAt: null,
        config: JSON.stringify({ ...config, [WAITING_RUN_CONFIG_KEY]: record }),
      },
    );
  }, { behavior: "immediate" });
}

/** The right to send a waiting run: one caller gets it, until the run is put back. */
export function claimWaitingRun(id: string, sender = THIS_START): WorkflowRun | null {
  const nowMs = Date.now();
  return update(id, isWaiting, {
    status: "running",
    startedAt: Math.floor(nowMs / 1000),
    config: sql`json_set(${workflowRuns.config},
      ${`$.${WAITING_RUN_CONFIG_KEY}.claimedAt`}, ${nowMs},
      ${`$.${WAITING_RUN_CONFIG_KEY}.claimedBy`}, ${sender})` as unknown as string,
  });
}

/** The run ahead can change while a run waits. */
export function setRunAhead(id: string, behindRunId: string | null): void {
  update(id, isWaiting, {
    config: sql`json_set(${workflowRuns.config}, ${`$.${WAITING_RUN_CONFIG_KEY}.behindRunId`}, ${behindRunId})` as unknown as string,
  });
}

/** End a run that still waits, as cancelled. Null when it was sent or ended meanwhile. */
export function cancelWaitingRow(id: string, reason: string): WorkflowRun | null {
  return update(id, isWaiting, {
    status: "cancelled",
    completedAt: Math.floor(Date.now() / 1000),
    errors: JSON.stringify([reason]),
  });
}

/** Give up the claim: the run waits again, since the same time. Null once it was handed over. */
export function putWaitingRunBack(id: string): WorkflowRun | null {
  const record = readWaitingRunRecord(getWorkflowRun(id)?.config);
  if (!record) return null;
  const { claimedAt: _at, claimedBy: _by, sentUnsure: _unsure, ...waiting } = record;
  return holdRun(id, waiting);
}

/**
 * After a start of Signals: a run that an earlier start of it was sending waits again. This one may be
 * sending already, because the end of a run does that, too. Only without a hand-off record, which is
 * written before the message goes out. With one the agent may have the run.
 */
export function returnInterruptedSends(): string[] {
  return list(isLeaving).flatMap((run) =>
    readWaitingRunRecord(run.config)?.claimedBy !== THIS_START && putWaitingRunBack(run.id) ? [run.id] : [],
  );
}

const isOfEarlierStart =
  sql`json_valid(${workflowRuns.config}) AND json_extract(${workflowRuns.config}, ${`$.${STARTED_IN_CONFIG_KEY}`}) <> ${THIS_START}`;
/** An earlier start of Signals was preparing the run. It wasn't handed over, and it isn't one that waits. */
const isInterruptedStart = and(
  eq(workflowRuns.status, "running"),
  isOfEarlierStart,
  isNotHandedOver,
  // A run with a thread and no session stores a JSON null here, whose json_type is the text 'null'.
  sql`json_extract(${workflowRuns.config}, '$.rtxRuntimeSessionId') IS NULL`,
  sql`json_type(${workflowRuns.config}, ${`$.${WAITING_RUN_CONFIG_KEY}`}) IS NULL`,
)!;

export function listInterruptedStarts(): WorkflowRun[] {
  return db.select().from(workflowRuns).where(isInterruptedStart).orderBy(asc(sql`rowid`)).all();
}

/** Null when the run isn't an interrupted start any more. */
export function settleInterruptedStart(
  id: string,
  change: Partial<typeof workflowRuns.$inferInsert>,
): WorkflowRun | null {
  return update(id, isInterruptedStart, change);
}

/** The runs of earlier starts of Signals that ended at this time or later, the oldest end first. */
export function listEndedRunsOfEarlierStarts(sinceS: number): WorkflowRun[] {
  return db.select().from(workflowRuns)
    .where(and(
      inArray(workflowRuns.status, ["completed", "failed", "cancelled"]),
      gte(workflowRuns.completedAt, sinceS),
      isOfEarlierStart,
    ))
    .orderBy(asc(workflowRuns.completedAt), asc(sql`rowid`)).all();
}
