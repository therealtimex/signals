/**
 * Starts the research behind a contact runbook (#733): a terminal agent reads public pages and hands
 * the result to `complete_runbook_job`. The caller gets the job at once and polls it. The sweep in
 * `research-release.ts` ends a job nobody finishes and closes its session.
 */
import { AgentToolError } from "@/lib/agent-tools/types";
import { getContactRunbookState, type ContactRunbookView } from "@/lib/db/queries/contact-runbooks";
import {
  failRunbookJob,
  getLatestRunbookJob,
  getRunbookJobById,
  recordRunbookJobLaunch,
  startRunbookJob,
  timeOutRunbookJob,
  type RunbookJobView,
} from "@/lib/db/queries/runbook-jobs";
import { publicName } from "@/lib/privacy/public-research";
import type { RelationshipGoal } from "@/lib/relationship-goals";
import { createRtxPublishThread, ensureRtxWorkspace, getSignalsRtxWorkspaceSlug } from "@/lib/rtx/cli-provisioning";
import { isRtxEmbedded, type EnvLike } from "@/lib/rtx/env";
import { resolveSignalsBaseUrlFromEnv } from "@/lib/rtx/resolve-signals-base-url";
import { dispatchTerminalAgentViaSendMessage, type RuntimeSessionDescriptor } from "@/lib/rtx/runtime-sessions";
import {
  buildRunbookJobBriefRoutingMessage,
  runbookJobBriefRelativePath,
  writeRtxWorkspaceBriefFile,
} from "@/lib/rtx/workspace-brief-files";
import { buildRunbookResearchBrief, RUNBOOK_RESEARCH_PROMPT_VERSION } from "@/lib/runbook/research-brief";
import { closeDeletedRunbookTerminal } from "@/lib/runbook/research-release";

/** How long a start waits to learn whether RealTimeX took the hand-off. It goes on without the caller. */
const HAND_OFF_WAIT_MS = 15_000;

export type RunbookResearchInput = {
  contactId: string;
  goal: RelationshipGoal;
  signalsBaseUrl?: string;
  env?: EnvLike;
  fetchImpl?: typeof fetch;
  waitMs?: number;
};

export type RunbookResearchStart = { outcome: "started" | "existing"; job: RunbookJobView };

function launchFailureMessage(errorCode: string, detail: string): string {
  switch (errorCode) {
    case "standalone":
      return "Runbook research needs Signals running as a RealTimeX Local App.";
    case "permission_required":
      return "Grant 'Desktop Runtime Sessions' to Signals in RealTimeX → Settings → Local Apps.";
    case "terminal_dispatch_required":
      return "No default terminal agent for the Signals workspace. Set one in RealTimeX → workspace settings.";
    default:
      return `RealTimeX could not start the research agent: ${detail}`;
  }
}

/**
 * Starts a job, or returns the open one for this contact and goal. Throws `AgentToolError`, which the
 * route and the tool both map: `NOT_FOUND`, `CONFLICT` (merged or archived contact, or other research
 * is running) or `WORKSPACE_UNAVAILABLE` (no agent could be started).
 */
export async function requestRunbookResearch(input: RunbookResearchInput): Promise<RunbookResearchStart> {
  const env = input.env ?? process.env;
  if (!isRtxEmbedded(env)) {
    throw new AgentToolError("WORKSPACE_UNAVAILABLE", launchFailureMessage("standalone", ""), { reason: "standalone" });
  }

  const started = startRunbookJob({
    contactId: input.contactId,
    goal: input.goal,
    trigger: "user",
    promptVersion: RUNBOOK_RESEARCH_PROMPT_VERSION,
  });
  if (started.outcome === "refused") {
    throw new AgentToolError(started.reason === "contact_not_found" ? "NOT_FOUND" : "CONFLICT", started.message, {
      reason: started.reason,
    });
  }
  if (started.outcome === "busy") {
    throw new AgentToolError("CONFLICT", "Signals researches one contact at a time. Try again when this one ends.", {
      reason: "runbook_research_busy",
      jobId: started.job.id,
      contactId: started.job.contactId,
      goal: started.job.goal,
      deadlineAt: started.job.deadlineAt,
    });
  }
  if (started.outcome === "existing") return { outcome: "existing", job: started.job };

  const handOff = handOffRunbookJob(started.job, input, env).catch((error: unknown) => {
    // Past the send the agent may have the job, so it stays open: it completes, or it times out.
    console.warn(`[runbook] Could not record the hand-off of ${started.job.id}:`, error);
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    handOff,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, input.waitMs ?? HAND_OFF_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);

  const job = getRunbookJobById(started.job.id);
  if (!job) throw new AgentToolError("NOT_FOUND", `Contact not found: ${input.contactId}`, { reason: "contact_not_found" });
  if (job.dispatchState === "failed") {
    throw new AgentToolError("WORKSPACE_UNAVAILABLE", job.error ?? launchFailureMessage("launch_failed", "unknown"), {
      reason: job.errorCode ?? "launch_failed",
      jobId: job.id,
    });
  }
  return { outcome: "started", job };
}

function agentModelOf(descriptor: RuntimeSessionDescriptor): string | null {
  const agent = descriptor.metadata?.canonicalAgent?.trim();
  const model = (descriptor.resumeContract ?? descriptor.metadata?.resumeContract)?.modelSelection?.modelId?.trim();
  return agent && model ? `${agent}:${model}` : model || agent || null;
}

async function handOffRunbookJob(job: RunbookJobView, input: RunbookResearchInput, env: EnvLike): Promise<void> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const fail = (errorCode: string, detail: string) => {
    recordRunbookJobLaunch(job.id, { dispatchState: "failed" });
    failRunbookJob(job.id, { error: launchFailureMessage(errorCode, detail), errorCode });
  };

  let workspaceSlug: string;
  let threadSlug: string;
  let message: string;
  try {
    workspaceSlug = await ensureRtxWorkspace(getSignalsRtxWorkspaceSlug(env), "Signals", env, fetchImpl);
    const name = (publicName(String(job.evidence.name ?? "")) ?? "contact").replace(/\s+/g, " ").slice(0, 60);
    threadSlug = await createRtxPublishThread(workspaceSlug, `Runbook research: ${name}`, env, fetchImpl);
    const brief = await writeRtxWorkspaceBriefFile(
      workspaceSlug,
      runbookJobBriefRelativePath(job.id),
      buildRunbookResearchBrief(job, input.signalsBaseUrl ?? resolveSignalsBaseUrlFromEnv(env)),
      env,
    );
    if (!brief.success) throw new Error(brief.error);
    message = buildRunbookJobBriefRoutingMessage({ jobId: job.id, absolutePath: brief.absolutePath });
  } catch (error) {
    fail("launch_failed", error instanceof Error ? error.message : "unknown error");
    return;
  }

  const thread = { rtxWorkspaceSlug: workspaceSlug, rtxThreadSlug: threadSlug };
  // The thread is stored before the send, so the sweep can find the session even if Signals stops here.
  const ready = recordRunbookJobLaunch(job.id, { dispatchState: "dispatching", ...thread });
  if (ready?.status !== "queued") return;

  // RealTimeX keeps `channelTurnId` as the turn's id, so the sweep can tell the job's own turn.
  const launch = await dispatchTerminalAgentViaSendMessage(
    { workspaceSlug, threadSlug, message, channelTurnId: job.id },
    env,
    fetchImpl,
  );
  if (!launch.success && launch.dispatchState !== "uncertain") {
    fail(launch.errorCode, launch.error);
    return;
  }
  const sessionId = launch.success ? launch.descriptor.id : undefined;
  const recorded = recordRunbookJobLaunch(job.id, {
    dispatchState: launch.success ? "accepted" : "uncertain",
    ...thread,
    rtxRuntimeSessionId: sessionId,
    agentModel: launch.success ? agentModelOf(launch.descriptor) : null,
  });
  if (!recorded) {
    // The contact was deleted meanwhile, and the job with it.
    await closeDeletedRunbookTerminal(
      { workspaceSlug, threadSlug, sessionId: sessionId ?? null, turnId: job.id },
      { env, fetchImpl },
    );
  }
}

const AGENT_FAILED = "The agent could not finish the research. What it wrote is shown only in Signals.";

/** A job as callers and agents see it, without its run id or session id. */
export function describeRunbookJob(job: RunbookJobView, options: { includeLocalOnly?: boolean } = {}) {
  // The agent's own words can come from a private post. Whether they do can't be told, least of all
  // after a merge, which moves the posts to another contact and leaves the job.
  const withheld = job.errorCode === "agent_failed" && !options.includeLocalOnly;
  return {
    jobId: job.id,
    contactId: job.contactId,
    goal: job.goal,
    status: job.status,
    // Not recorded until the job has a thread.
    dispatchState: job.dispatchState ?? "dispatching",
    error: withheld ? AGENT_FAILED : (job.error?.slice(0, 1_000) ?? null),
    errorCode: job.errorCode,
    createdAt: job.createdAt,
    deadlineAt: job.deadlineAt,
    completedAt: job.completedAt,
    runbookId: job.resultRunbookId,
    threadPath: job.threadPath,
  };
}

/** A runbook's content, without its run id and bookkeeping. */
export function describeRunbook(runbook: ContactRunbookView) {
  const { workflowRunId: _run, sourceWindow: _window, evidenceHash: _hash, ...content } = runbook;
  return content;
}

export function describeRunbookResearchStart({ outcome, job: started }: RunbookResearchStart) {
  const job = describeRunbookJob(started);
  return {
    outcome,
    dispatchState: job.dispatchState,
    job,
    pollPath: `/api/contacts/${job.contactId}/runbook?goal=${job.goal}`,
  };
}

/** The runbook, its freshness and the latest job for a contact and goal. Ends an overdue job first. */
export function readContactRunbook(contactId: string, goal: RelationshipGoal, options: { includeLocalOnly?: boolean } = {}) {
  let job = getLatestRunbookJob(contactId, goal);
  if (job?.overdue && timeOutRunbookJob(job.id)) job = getRunbookJobById(job.id);
  const state = getContactRunbookState(contactId, goal, options);
  return {
    contactId,
    goal,
    ...state,
    private: state.scope === "local_only",
    runbook: state.runbook && describeRunbook(state.runbook),
    job: job && describeRunbookJob(job, options),
  };
}
