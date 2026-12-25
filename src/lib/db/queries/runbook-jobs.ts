/**
 * The research jobs behind contact runbooks (#733 Phase 2). A job is open (`queued`, `running`)
 * until it completes, fails, passes its deadline or its contact is merged away, and it never
 * reopens. Every change is one IMMEDIATE transaction guarded on the job still being open, and it
 * ends the job's workflow run with the job.
 */
import { and, asc, desc, eq, inArray, isNotNull, isNull, lte, notInArray, or, sql, type SQL } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db, type DbRunner } from "@/lib/db/client";
import { isContactArchived } from "@/lib/db/contact-archive";
import { replaceActiveRunbook, type ContactRunbookView } from "@/lib/db/queries/contact-runbooks";
import { assembleRunbookEvidence } from "@/lib/db/queries/runbook-evidence";
import { SEEN_POST_INTERACTION_TYPE, toSeenPost } from "@/lib/db/queries/seen-posts";
import { createWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import { contactRunbooks, contacts, interactions, runbookJobs, workflowRuns } from "@/lib/db/schema";
import type { RunbookJob } from "@/lib/db/types";
import type { RelationshipGoal } from "@/lib/relationship-goals";
import {
  validateRunbookSynthesis,
  withStoredCrmValues,
  type RunbookScope,
  type RunbookSeenPost,
} from "@/lib/runbook/contract";

export type RunbookJobStatus = RunbookJob["status"];
export type RunbookJobTrigger = RunbookJob["trigger"];

export const RUNBOOK_JOB_OPEN_STATUSES = ["queued", "running"] as const;
/** From dispatch, and before that from the start: well above the ~180 s the agent aims for. */
export const RUNBOOK_JOB_DEADLINE_SEC = 10 * 60;
/** Open jobs at one time, over all contacts. */
export const RUNBOOK_MAX_OPEN_JOBS = 1;
/** Results that fail validation before the job itself fails. */
export const RUNBOOK_JOB_MAX_ATTEMPTS = 3;
const ISSUES_MAX = 10;
const ISSUE_MAX_CHARS = 300;

/** What the run says in place of an error that comes from the agent: a run doesn't know what is private. */
const RUN_ERRORS: Record<string, string> = {
  agent_failed: "The agent could not finish the research.",
  synthesis_invalid: "The agent's result did not pass the checks.",
};

/** Source ids and scope of what the agent was given. `local_only` makes the runbook private. */
export type RunbookJobProvenance = { scope: RunbookScope } & Record<string, unknown>;

export type RunbookJobView = Omit<RunbookJob, "evidence" | "provenance"> & {
  evidence: Record<string, unknown>;
  provenance: RunbookJobProvenance;
  /** Open, but past its deadline: nothing it returns is accepted any more. */
  overdue: boolean;
  threadPath: string | null;
};

const isOpen = inArray(runbookJobs.status, [...RUNBOOK_JOB_OPEN_STATUSES]);

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

export function isRunbookJobOpen(status: RunbookJobStatus): boolean {
  return (RUNBOOK_JOB_OPEN_STATUSES as readonly RunbookJobStatus[]).includes(status);
}

function serializeRunbookJob(row: RunbookJob, now = nowSec()): RunbookJobView {
  return {
    ...row,
    evidence: JSON.parse(row.evidence) as Record<string, unknown>,
    provenance: JSON.parse(row.provenance) as RunbookJobProvenance,
    overdue: isRunbookJobOpen(row.status) && now >= row.deadlineAt,
    threadPath:
      row.rtxWorkspaceSlug && row.rtxThreadSlug ? `/workspace/${row.rtxWorkspaceSlug}/t/${row.rtxThreadSlug}` : null,
  };
}

function readJob(jobId: string, runner: DbRunner = db): RunbookJob | undefined {
  return runner.select().from(runbookJobs).where(eq(runbookJobs.id, jobId)).get();
}

export function getRunbookJobById(jobId: string, now?: number): RunbookJobView | null {
  const row = readJob(jobId);
  return row ? serializeRunbookJob(row, now) : null;
}

/** The open job for a contact and goal. Check `overdue`: a dead one stays open until something ends it. */
export function getOpenRunbookJob(contactId: string, goal: RelationshipGoal, now?: number): RunbookJobView | null {
  const row = db
    .select()
    .from(runbookJobs)
    .where(and(eq(runbookJobs.contactId, contactId), eq(runbookJobs.goal, goal), isOpen))
    .get();
  return row ? serializeRunbookJob(row, now) : null;
}

/** The newest job for a contact and goal, open or ended. */
export function getLatestRunbookJob(contactId: string, goal: RelationshipGoal, now?: number): RunbookJobView | null {
  const row = db
    .select()
    .from(runbookJobs)
    .where(and(eq(runbookJobs.contactId, contactId), eq(runbookJobs.goal, goal)))
    .orderBy(desc(runbookJobs.createdAt), sql`rowid DESC`)
    .limit(1)
    .get();
  return row ? serializeRunbookJob(row, now) : null;
}

/** Ends the open jobs that match, and their workflow runs. Returns the ids it ended. */
function endOpenJobs(
  where: SQL | undefined,
  end: { status: "failed" | "timeout" | "superseded"; error: string; errorCode: string; now: number },
  runner: DbRunner,
): string[] {
  const ended = runner
    .update(runbookJobs)
    .set({
      status: end.status,
      error: end.error,
      errorCode: end.errorCode,
      completedAt: end.now,
      updatedAt: end.now,
    })
    .where(and(where, isOpen))
    .returning({ id: runbookJobs.id, workflowRunId: runbookJobs.workflowRunId })
    .all();
  if (ended.length === 0) return [];
  runner
    .update(workflowRuns)
    .set({ status: "failed", errors: JSON.stringify([RUN_ERRORS[end.errorCode] ?? end.error]), completedAt: end.now, updatedAt: end.now })
    .where(
      and(
        inArray(workflowRuns.id, ended.map((job) => job.workflowRunId)),
        inArray(workflowRuns.status, ["pending", "running", "paused"]),
      ),
    )
    .run();
  return ended.map((job) => job.id);
}

function timeOutJobs(where: SQL | undefined, now: number, runner: DbRunner): string[] {
  return endOpenJobs(
    and(where, lte(runbookJobs.deadlineAt, now)),
    {
      status: "timeout",
      error: `The research did not finish within ${RUNBOOK_JOB_DEADLINE_SEC / 60} minutes. Start it again.`,
      errorCode: "agent_timeout",
      now,
    },
    runner,
  );
}

type ContactBlock = { reason: "contact_not_found" | "contact_merged" | "contact_archived"; message: string };

/**
 * Why no research may start for this contact and no suggestion may be applied to it, or null. A job
 * that was open when its contact was archived still stores its result, so that it is there if the
 * contact comes back. Only a merge ends the job.
 */
export function contactBlock(contactId: string, runner: DbRunner): ContactBlock | null {
  const contact = runner.select({ metadata: contacts.metadata }).from(contacts).where(eq(contacts.id, contactId)).get();
  if (!contact) return { reason: "contact_not_found", message: `Contact not found: ${contactId}` };
  let mergedInto: unknown;
  try {
    mergedInto = (JSON.parse(contact.metadata ?? "{}") as { mergedIntoContactId?: unknown } | null)?.mergedIntoContactId;
  } catch {
    mergedInto = undefined;
  }
  if (typeof mergedInto === "string" && mergedInto) {
    return { reason: "contact_merged", message: `Contact ${contactId} was merged into ${mergedInto}.` };
  }
  if (isContactArchived(contact.metadata)) {
    return { reason: "contact_archived", message: `Contact ${contactId} is archived.` };
  }
  return null;
}

export type StartRunbookJobInput = {
  contactId: string;
  goal: RelationshipGoal;
  trigger: RunbookJobTrigger;
  promptVersion: number;
  /** What the agent will be given, with its scope. Defaults to the shared CRM facts the hash covers. */
  evidence?: Record<string, unknown>;
  provenance?: RunbookJobProvenance;
  maxOpenJobs?: number;
  now?: number;
};

export type StartRunbookJobResult =
  | { outcome: "started"; job: RunbookJobView }
  /** This contact and goal already has an open job; nothing was created. */
  | { outcome: "existing"; job: RunbookJobView }
  /** Other research fills the open-job limit; `job` is the oldest of it. */
  | { outcome: "busy"; job: RunbookJobView }
  | ({ outcome: "refused" } & ContactBlock);

/**
 * Starts the job and its workflow run, or returns the open one. Jobs past their deadline are timed
 * out first, so a dead one never blocks a start. The transaction takes the write lock before it
 * reads, so a second caller, in this process or another, waits and then finds the first one's job.
 */
export function startRunbookJob(input: StartRunbookJobInput): StartRunbookJobResult {
  if ((input.evidence === undefined) !== (input.provenance === undefined)) {
    // Evidence without its scope could publish private text.
    throw new Error("startRunbookJob: pass evidence and provenance together");
  }
  return db.transaction(
    (tx): StartRunbookJobResult => {
      const now = input.now ?? nowSec();
      const blocked = contactBlock(input.contactId, tx);
      if (blocked) return { outcome: "refused", ...blocked };

      timeOutJobs(undefined, now, tx);

      const open = tx.select().from(runbookJobs).where(isOpen).orderBy(asc(runbookJobs.createdAt), sql`rowid`).all();
      const existing = open.find((job) => job.contactId === input.contactId && job.goal === input.goal);
      if (existing) return { outcome: "existing", job: serializeRunbookJob(existing, now) };
      if (open.length > 0 && open.length >= (input.maxOpenJobs ?? RUNBOOK_MAX_OPEN_JOBS)) {
        return { outcome: "busy", job: serializeRunbookJob(open[0], now) };
      }

      const bundle = assembleRunbookEvidence(input.contactId, input.goal)!;
      const id = `rj_${nanoid()}`;
      // The terminal session is kept on the job, not here: the workflow watchdog stops the browser
      // sessions of a run whose config names one.
      const run = createWorkflowRun({
        workflowType: "runbook",
        status: "running",
        trigger: input.trigger === "scheduled" ? "scheduled" : "user",
        config: JSON.stringify({
          contactId: input.contactId,
          goal: input.goal,
          promptVersion: input.promptVersion,
          runbookJobId: id,
        }),
        startedAt: now,
      });
      const active = tx
        .select({ id: contactRunbooks.id })
        .from(contactRunbooks)
        .where(
          and(
            eq(contactRunbooks.contactId, input.contactId),
            eq(contactRunbooks.goal, input.goal),
            eq(contactRunbooks.status, "active"),
          ),
        )
        .get();
      const job = tx
        .insert(runbookJobs)
        .values({
          id,
          contactId: input.contactId,
          goal: input.goal,
          status: "queued",
          mode: "live_recon",
          trigger: input.trigger,
          promptVersion: input.promptVersion,
          evidenceHash: bundle.evidenceHash,
          evidence: JSON.stringify(input.evidence ?? bundle.evidence),
          provenance: JSON.stringify(
            input.provenance ?? { scope: "shared", identityIds: bundle.identityIds, orgIds: bundle.orgIds },
          ),
          supersededRunbookId: active?.id ?? null,
          workflowRunId: run.id,
          deadlineAt: now + RUNBOOK_JOB_DEADLINE_SEC,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get();
      return { outcome: "started", job: serializeRunbookJob(job, now) };
    },
    { behavior: "immediate" },
  );
}

export type RunbookJobLaunch = {
  /** `dispatching` before the hand-off; `accepted` or `uncertain` after it, which starts the clock. */
  dispatchState: NonNullable<RunbookJob["dispatchState"]>;
  rtxWorkspaceSlug?: string;
  rtxThreadSlug?: string;
  rtxRuntimeSessionId?: string;
  agentModel?: string | null;
  now?: number;
};

/**
 * Records how far the hand-off to the agent got. The thread and session are stored whatever the
 * job's status, because a fast agent, a merge or the deadline can end the job before the launch call
 * returns, and the session still has to be released. Only an open job starts running, and never one
 * already past its deadline. Null for an unknown job; otherwise check the returned status.
 */
export function recordRunbookJobLaunch(jobId: string, launch: RunbookJobLaunch): RunbookJobView | null {
  return db.transaction(
    (tx) => {
      const now = launch.now ?? nowSec();
      timeOutJobs(eq(runbookJobs.id, jobId), now, tx);
      const job = readJob(jobId, tx);
      if (!job) return null;

      const handedOver = launch.dispatchState === "accepted" || launch.dispatchState === "uncertain";
      const newSession =
        launch.rtxRuntimeSessionId !== undefined && launch.rtxRuntimeSessionId !== job.rtxRuntimeSessionId;
      const updated = tx
        .update(runbookJobs)
        .set({
          dispatchState: launch.dispatchState,
          rtxWorkspaceSlug: launch.rtxWorkspaceSlug ?? job.rtxWorkspaceSlug,
          rtxThreadSlug: launch.rtxThreadSlug ?? job.rtxThreadSlug,
          rtxRuntimeSessionId: launch.rtxRuntimeSessionId ?? job.rtxRuntimeSessionId,
          agentModel: launch.agentModel ?? job.agentModel,
          ...(handedOver ? { dispatchedAt: now } : {}),
          ...(handedOver && job.status === "queued"
            ? { status: "running" as const, deadlineAt: now + RUNBOOK_JOB_DEADLINE_SEC }
            : {}),
          // A release that ran before this session was known didn't release it.
          ...(newSession ? { releasedAt: null } : {}),
          updatedAt: now,
        })
        .where(eq(runbookJobs.id, jobId))
        .returning()
        .get();
      return serializeRunbookJob(updated, now);
    },
    { behavior: "immediate" },
  );
}

export type CompleteRunbookJobResult =
  | { outcome: "completed"; job: RunbookJobView; runbook: ContactRunbookView }
  /** A repeat: the first result stands and nothing changed. */
  | { outcome: "already_completed"; job: RunbookJobView; runbookId: string | null }
  /** Nothing was saved, and no later result will be. The agent should stop. */
  | {
      outcome: "refused";
      reason: "not_found" | "failed" | "timeout" | "superseded" | "contact_merged";
      message: string;
      job: RunbookJobView | null;
    }
  /** Nothing was saved. The agent may correct the result while attempts remain. */
  | { outcome: "invalid"; issues: string[]; attemptsRemaining: number; job: RunbookJobView };

/**
 * Validates the agent's result and saves it: the old runbook is superseded, the new one inserted,
 * and the job and its run completed, all in one transaction, so a failure anywhere leaves the old
 * runbook active and the job open. A job still `queued` may complete, since an agent can answer
 * before its launch is recorded.
 */
export function completeRunbookJob(input: {
  jobId: string;
  synthesis: unknown;
  model?: string | null;
  now?: number;
}): CompleteRunbookJobResult {
  return db.transaction(
    (tx): CompleteRunbookJobResult => {
      const now = input.now ?? nowSec();
      const refuse = (
        reason: Extract<CompleteRunbookJobResult, { outcome: "refused" }>["reason"],
        why: string,
      ): CompleteRunbookJobResult => {
        const current = readJob(input.jobId, tx);
        return {
          outcome: "refused",
          reason,
          message: `Runbook job ${input.jobId} ${why} The result was not saved; stop working on this job.`,
          job: current ? serializeRunbookJob(current, now) : null,
        };
      };

      timeOutJobs(eq(runbookJobs.id, input.jobId), now, tx);
      const job = readJob(input.jobId, tx);
      if (!job) return refuse("not_found", "does not exist; its contact may have been deleted.");
      if (job.status === "completed") {
        return { outcome: "already_completed", job: serializeRunbookJob(job, now), runbookId: job.resultRunbookId };
      }
      if (job.status === "timeout") return refuse("timeout", "passed its deadline.");
      if (job.status === "failed") return refuse("failed", "already failed.");
      if (job.status === "superseded") {
        return job.errorCode === "contact_merged"
          ? refuse("contact_merged", "ended because its contact was merged into another contact.")
          : refuse("superseded", "was superseded.");
      }
      // A merge ends the job itself, but one made by a version without this table leaves it open.
      if (contactBlock(job.contactId, tx)?.reason === "contact_merged") {
        supersedeRunbookJobsForMergedContact(job.contactId, tx, now);
        return refuse("contact_merged", "ended because its contact was merged into another contact.");
      }

      const contactSeenPosts = seenPostsOf(job.contactId, tx);
      const validation = validateRunbookSynthesis(input.synthesis, { contactSeenPosts });
      if (!validation.ok) return recordInvalidResult(job, validation.issues, now, tx);

      const provenance = JSON.parse(job.provenance) as RunbookJobProvenance;
      const { synthesis } = validation;
      const scope = scopeOf(provenance, contactSeenPosts);
      const model = input.model?.trim() || job.agentModel;
      const runbook = replaceActiveRunbook(
        {
          contactId: job.contactId,
          goal: job.goal,
          synthesis: {
            ...synthesis,
            profileDeltas: withStoredCrmValues(
              synthesis.profileDeltas,
              JSON.parse(job.evidence) as Record<string, unknown>,
            ),
          },
          scope,
          evidenceHash: job.evidenceHash,
          sourceWindow: { ...provenance, scope, jobId: job.id, promptVersion: job.promptVersion },
          model,
          workflowRunId: job.workflowRunId,
          now,
        },
        tx,
      );
      const completed = tx
        .update(runbookJobs)
        .set({
          status: "completed",
          resultRunbookId: runbook.id,
          agentModel: model,
          error: null,
          errorCode: null,
          completedAt: now,
          updatedAt: now,
        })
        .where(and(eq(runbookJobs.id, job.id), isOpen))
        .returning()
        .get();
      if (!completed) throw new Error(`Runbook job ${job.id} closed while its result was being saved`);
      updateWorkflowRun(
        job.workflowRunId,
        {
          status: "completed",
          model,
          processedItems: 1,
          successItems: 1,
          result: JSON.stringify({ runbookId: runbook.id, runbookJobId: job.id }),
          completedAt: now,
        },
        tx,
      );
      return { outcome: "completed", job: serializeRunbookJob(completed, now), runbook };
    },
    { behavior: "immediate" },
  );
}

/**
 * Private when what the agent was given was, or when the contact has any private seen post. Which
 * posts the agent read can't be told from its result: it can retell one without citing it, and saving
 * one again keeps its old time. Anything but an explicit "shared" is treated as private.
 */
function scopeOf(provenance: RunbookJobProvenance, contactSeenPosts: readonly RunbookSeenPost[]): RunbookScope {
  return provenance.scope === "shared" && contactSeenPosts.every((post) => post.scope === "shared")
    ? "shared"
    : "local_only";
}

/** Whether what the agent wrote about this job may hold private text: by the job itself, or by its contact's runbook. */
export function isRunbookJobPrivate(job: Pick<RunbookJobView, "contactId" | "goal" | "provenance">): boolean {
  if (scopeOf(job.provenance, seenPostsOf(job.contactId, db)) !== "shared") return true;
  const active = db
    .select({ scope: contactRunbooks.scope })
    .from(contactRunbooks)
    .where(
      and(
        eq(contactRunbooks.contactId, job.contactId),
        eq(contactRunbooks.goal, job.goal),
        eq(contactRunbooks.status, "active"),
      ),
    )
    .get();
  return active !== undefined && active.scope !== "shared";
}

function seenPostsOf(contactId: string, runner: DbRunner): RunbookSeenPost[] {
  return runner
    .select()
    .from(interactions)
    .where(and(eq(interactions.contactId, contactId), eq(interactions.interactionType, SEEN_POST_INTERACTION_TYPE)))
    .all()
    .map((row) => {
      const { id, url, scope } = toSeenPost(row);
      return { id, url, scope };
    });
}

function recordInvalidResult(
  job: RunbookJob,
  allIssues: string[],
  now: number,
  runner: DbRunner,
): CompleteRunbookJobResult {
  const issues = allIssues.slice(0, ISSUES_MAX).map((issue) => issue.slice(0, ISSUE_MAX_CHARS));
  const attempts = job.attempts + 1;
  const error = `The runbook failed validation: ${issues.join("; ")}`;
  runner
    .update(runbookJobs)
    .set({ attempts, error, errorCode: "synthesis_invalid", updatedAt: now })
    .where(eq(runbookJobs.id, job.id))
    .run();
  if (attempts >= RUNBOOK_JOB_MAX_ATTEMPTS) {
    endOpenJobs(eq(runbookJobs.id, job.id), { status: "failed", error, errorCode: "synthesis_invalid", now }, runner);
  }
  return {
    outcome: "invalid",
    issues,
    attemptsRemaining: Math.max(0, RUNBOOK_JOB_MAX_ATTEMPTS - attempts),
    job: serializeRunbookJob(readJob(job.id, runner)!, now),
  };
}

/** Fails an open job and its run. False when the job is unknown or already ended; nothing changes then. */
export function failRunbookJob(
  jobId: string,
  input: { error: string; errorCode: string; now?: number },
): boolean {
  return db.transaction(
    (tx) =>
      endOpenJobs(
        eq(runbookJobs.id, jobId),
        { status: "failed", error: input.error, errorCode: input.errorCode, now: input.now ?? nowSec() },
        tx,
      ).length === 1,
    { behavior: "immediate" },
  );
}

/** Times a job out if it is open and past its deadline. False otherwise. `timeout` is final. */
export function timeOutRunbookJob(jobId: string, now = nowSec()): boolean {
  return db.transaction((tx) => timeOutJobs(eq(runbookJobs.id, jobId), now, tx).length === 1, {
    behavior: "immediate",
  });
}

/** Open jobs past their deadline, oldest deadline first. */
export function listOverdueRunbookJobs(now = nowSec()): RunbookJobView[] {
  return db
    .select()
    .from(runbookJobs)
    .where(and(isOpen, lte(runbookJobs.deadlineAt, now)))
    .orderBy(asc(runbookJobs.deadlineAt))
    .all()
    .map((row) => serializeRunbookJob(row, now));
}

/**
 * Ended jobs, however they ended, that may still hold a terminal session, a thread's browser or a
 * browser lease. Release what each one holds, then call `markRunbookJobReleased`.
 */
export function listUnreleasedRunbookJobs(): RunbookJobView[] {
  return db
    .select()
    .from(runbookJobs)
    .where(
      and(
        notInArray(runbookJobs.status, [...RUNBOOK_JOB_OPEN_STATUSES]),
        isNull(runbookJobs.releasedAt),
        or(
          isNotNull(runbookJobs.rtxRuntimeSessionId),
          isNotNull(runbookJobs.rtxThreadSlug),
          isNotNull(runbookJobs.browserLeaseId),
        ),
      ),
    )
    .orderBy(asc(runbookJobs.completedAt))
    .all()
    .map((row) => serializeRunbookJob(row));
}

/**
 * Pass the job as it was when its resources were released. False, and still listed, when the job is
 * open or a launch has recorded another session since.
 */
export function markRunbookJobReleased(
  job: Pick<RunbookJobView, "id" | "rtxRuntimeSessionId">,
  now = nowSec(),
): boolean {
  const result = db
    .update(runbookJobs)
    .set({ releasedAt: now, updatedAt: now })
    .where(
      and(
        eq(runbookJobs.id, job.id),
        notInArray(runbookJobs.status, [...RUNBOOK_JOB_OPEN_STATUSES]),
        isNull(runbookJobs.releasedAt),
        sql`${runbookJobs.rtxRuntimeSessionId} IS ${job.rtxRuntimeSessionId}`,
      ),
    )
    .run();
  return result.changes === 1;
}

/**
 * Ends a contact's open jobs when a merge archives it. They stay on that contact as history: moved,
 * one could collide with the survivor's own open job. Its session is released by the sweep over
 * `listUnreleasedRunbookJobs`, since the merge itself is synchronous. Returns how many it ended.
 */
export function supersedeRunbookJobsForMergedContact(contactId: string, runner: DbRunner = db, now = nowSec()): number {
  return endOpenJobs(
    eq(runbookJobs.contactId, contactId),
    {
      status: "superseded",
      error: "The contact was merged into another contact; this runbook job ended.",
      errorCode: "contact_merged",
      now,
    },
    runner,
  ).length;
}
