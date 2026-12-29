import { and, eq, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import {
  AVATAR_THROTTLE_COOLDOWN_SECONDS,
  countProfilePipelineBacklog,
  countProfilePipelineBacklogAmong,
  listContactsOnlyWaitingForX,
  withoutScoreLimit,
  isProfilePipelineContact,
  PIPELINE_PLANNERS,
  ProfilePipelineValidationError,
  resolveProfilePipelineFilters,
  type ProfilePipelineRunInput,
  type ProfilePipelineRunPlan,
} from "@/lib/db/queries/profile-pipeline-backlog";
import { getTemplate, updateTemplate } from "@/lib/db/queries/workflow-templates";
import {
  createWorkflowRun,
  createWorkflowStep,
  getWorkflowRun,
  nextStepIndex,
  updateWorkflowRun,
} from "@/lib/db/queries/workflows";
import { workflowRuns } from "@/lib/db/schema";
import type { WorkflowRun } from "@/lib/db/types";
import { X_ANON_DEFERRED_REASON } from "@/lib/platforms/x/anon-web-constants";
import {
  ensureRtxWorkspace,
  getSignalsRtxWorkspaceSlug,
} from "@/lib/rtx/cli-provisioning";
import { getOrCreateTemplateThread } from "@/lib/rtx/template-thread";
import { isRtxEmbedded, type EnvLike } from "@/lib/rtx/env";
import {
  REPLY_THREAD_CONFIG_KEY,
  resolveReplyThread,
  type ReplyThreadChoice,
  type ReplyThreadInput,
} from "@/lib/rtx/reply-thread";
import { appendRtxThreadMessage } from "@/lib/rtx/runtime-sessions";
import { postWorkflowCompletionThreadMessage } from "@/lib/rtx/workflow-completion-thread";
import { ensureProfilePipelineDrainJob } from "@/lib/db/profile-pipeline-drain";
import {
  formatRunLabelPrefix,
  resolveTemplateThreadName,
} from "@/lib/workflows/template-brief";
import { PIPELINE_STEP_HANDLERS } from "@/lib/workflows/pipeline/handlers";
import { PICTURE_HOST_LIMITED_REASON } from "@/lib/workflows/pipeline/handlers/enrich-contact-avatars";
import { needsXProfileLookup } from "@/lib/workflows/pipeline/handlers/hydrate-x-profiles";
import {
  concludePipelineRun,
  countContactsOfPress,
  isUnreadBatch,
  isUnwrittenBatch,
  stoppedBecause,
  takePipelineBatch,
  type PipelineChain,
  withContinuation,
} from "@/lib/workflows/pipeline/pipeline-chain";
import {
  recordDistributedPipelineContactSteps,
  recordPipelineContactStep,
} from "@/lib/workflows/pipeline/record-pipeline-contact-steps";
import { isPipelineRunStopRequested } from "@/lib/workflows/pipeline/stop-pipeline-run";
import type {
  PipelineChainPosition,
  PipelineConfig,
  PipelineContactOutcome,
  PipelineContactStepTiming,
  PipelineRunContinuation,
  PipelineRunScope,
  PipelineRunResult,
  PipelineStepReport,
} from "@/lib/workflows/pipeline/types";
import {
  getValidatedPipelineFromTemplate,
  profilePipelineRunInputSchema,
} from "@/lib/workflows/pipeline/validate-pipeline-config";
import { buildSeparateThreadName } from "@/lib/workflows/run-scope";
import type { WorkflowType } from "@/lib/workflows/types";
import { sampleIdList } from "@/lib/id-list-sample";

const TEMPLATE_TO_WORKFLOW_TYPE: Record<string, WorkflowType> = {
  prospecting: "search",
  enrichment: "enrich",
  pruning: "prune",
  outreach: "sequence",
  engagement: "agent",
  content: "agent",
  nurture: "agent",
};

const STEP_TOOL_BY_HANDLER: Record<string, string> = {
  hydrate_x_profiles: "x_profile_hydrate",
  enrich_contact_avatars: "avatar_enrich",
  generate_persona: "generate_persona",
};

const STEP_LABELS: Record<string, string> = {
  hydrate: "X profile hydrate",
  avatar: "Avatar enrich",
  persona: "Persona generate",
};

export type RunPipelineTemplateInput = {
  templateId: string;
  input?: ProfilePipelineRunInput;
  /** Adopt a pending cascade child instead of creating a second workflow run. */
  existingRunId?: string;
  trigger?: "template" | "scheduled";
  fetchImpl?: typeof fetch;
  env?: EnvLike;
  /** When true, await step execution (scheduled drain / CLI). Default: detached promise. */
  waitForCompletion?: boolean;
  /** Run in a throwaway thread instead of the template's dedicated one. */
  freshThread?: boolean;
  /** The caller's thread, which gets the report of the run (#556) as well as the pipeline's own. */
  replyThread?: ReplyThreadInput;
  /** Set by a run that goes on with its next batch (#183). */
  next?: NextPipelineBatch;
};

type NextPipelineBatch = {
  runId: string;
  chain: PipelineChain;
  /** The throwaway thread of the batches before. */
  thread?: { workspaceSlug: string; threadSlug: string };
};

export type RunPipelineTemplateResult =
  | {
      success: true;
      workflowRunId: string;
      plan: ProfilePipelineRunPlan;
      threadPath?: string;
      /** With the `replyThread` input: where the report goes, and why not to that thread. */
      replyThread?: ReplyThreadChoice;
      workflowRun: WorkflowRun;
    }
  | {
      success: false;
      error: string;
      errorCode: string;
      httpStatus: number;
      details?: unknown;
    };

type StoredPipelineRunConfig = {
  templateName: string;
  templateCategory: string;
  pipeline: { planner: string; steps: string[] };
  backlogTotal: number;
  batchSize: number;
  selectedContactIds: string[];
  filters: ReturnType<typeof resolveProfilePipelineFilters>;
  explicit: boolean;
  forcePersona: boolean;
  chain?: PipelineChainPosition;
  rtxWorkspaceSlug?: string;
  rtxThreadSlug?: string;
  rtxRuntimeSessionId?: string | null;
};

function hasActivePipelineRun(templateId: string, opts: { ignoreNamed: boolean }): boolean {
  // A run for named contacts may work next to a chain, also across the end of a batch.
  const isNamed = sql`CASE WHEN json_valid(${workflowRuns.config}) THEN json_extract(${workflowRuns.config}, '$.explicit') END`;
  const active = db
    .select({ id: workflowRuns.id })
    .from(workflowRuns)
    .where(
      and(
        eq(workflowRuns.templateId, templateId),
        eq(workflowRuns.status, "running"),
        opts.ignoreNamed ? sql`${isNamed} IS NOT 1` : undefined,
      ),
    )
    .limit(1)
    .get();
  return active != null;
}

function parseRunErrors(raw: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(raw ?? "[]") as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === "string")
      : [];
  } catch {
    return [];
  }
}

function parseRunConfig(raw: string | null | undefined): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** With the id of the run, which its report at the end names, too. */
function formatKickoffMessage(runId: string, plan: ProfilePipelineRunPlan, chain?: PipelineChain): string {
  const processing = plan.selectedContactIds.length;
  const batch = chain ? `batch **${chain.batch}** of **${chain.batches}**, ` : "";
  return `**Contact profile pipeline** — ${batch}backlog **${plan.backlogTotal}**, processing **${processing}** this run (weakest scores first). Run \`${runId}\`.`;
}

/** What a person can do about contacts this step could not finish, or null when there is nothing. */
function stepAdvice(handler: string, report: PipelineStepReport): string | null {
  const skipped = report.outcomes.flatMap(({ status, reason, detail, alsoSkipped }) => [
    ...(status === "skipped" ? [{ reason, detail }] : []),
    ...(alsoSkipped ? [alsoSkipped] : []),
  ]);
  const withReason = (reason: string) => skipped.find((outcome) => outcome.reason === reason);

  if (handler === "enrich_contact_avatars") {
    const hours = AVATAR_THROTTLE_COOLDOWN_SECONDS / 3600;
    const later = `A run ${hours} hours from now or later can ask again.`;
    const pending = skipped.filter((outcome) => outcome.reason === "x_profile_pending").length;
    const limited = skipped.filter((outcome) => outcome.reason === PICTURE_HOST_LIMITED_REASON);
    const hosts = [...new Set(limited.map((outcome) => outcome.detail?.host))].join(" and ");
    const advice = [
      pending === 0 ? null
        : `X has not said yet who ${pending === 1 ? "1 contact is" : `${pending} contacts are`}. ${later}`,
      limited.length === 0 ? null
        : `The picture service ${hosts} has reached its limit, so it was not asked for ${limited.length === 1 ? "1 contact" : `${limited.length} contacts`}. ${later}`,
    ].filter((text) => text !== null);
    return advice.length > 0 ? advice.join(" ") : null;
  }
  if (handler !== "hydrate_x_profiles") return null;

  if (withReason("x_not_connected")) return "Connect X to enable profile hydration.";
  if (withReason("x_reauth_required")) return "Reconnect X to resume profile hydration.";
  if (withReason("x_access_restricted")) {
    return "X does not allow the connected account to look up profiles. Check the account and its API access at X.";
  }
  if (withReason("x_credits_depleted")) {
    return "The API credits of the connected X account are used up. Add credits at X to look up more profiles.";
  }
  const limited = withReason("x_rate_limited");
  if (limited) {
    const retryAfter = limited.detail?.retryAfter;
    return typeof retryAfter === "number"
      ? `X limits profile lookups. The limit ends in about ${Math.max(1, Math.ceil(retryAfter / 60))}m.`
      : "X limits profile lookups for now.";
  }
  const isUnreadWithoutAccount = skipped.some(({ reason }) =>
    reason?.startsWith("x_web_") || reason === "x_anon_session_contaminated");
  return isUnreadWithoutAccount
    ? "X is not connected, and some profiles could not be read without an account. Connect X to look them up."
    : null;
}

function formatStepSummaryMessage(
  stepId: string,
  handler: string,
  report: PipelineStepReport,
): string {
  const label = STEP_LABELS[stepId] ?? stepId;
  const updated = report.outcomes.filter((o) => o.status === "updated").length;
  const verified = report.outcomes.filter((o) => o.status === "verified").length;
  const generated = report.outcomes.filter((o) => o.status === "generated").length;
  const skipped = report.outcomes.filter((o) => o.status === "skipped").length;
  const failed = report.outcomes.filter((o) => o.status === "failed").length;
  const advice = stepAdvice(handler, report);
  const hint = advice ? ` ${advice}` : "";

  const skipReasons = new Map<string, number>();
  for (const outcome of report.outcomes) {
    if (outcome.status === "skipped" && outcome.reason) {
      skipReasons.set(outcome.reason, (skipReasons.get(outcome.reason) ?? 0) + 1);
    }
  }
  const skipDetail =
    skipReasons.size > 0
      ? ` (${[...skipReasons.entries()].map(([reason, count]) => `${reason} ${count}`).join(", ")})`
      : "";

  if (handler === "hydrate_x_profiles") {
    const notFound = report.outcomes.filter(
      (outcome) => outcome.status === "skipped" && outcome.reason === "not_found",
    ).length;
    const otherSkipped = Math.max(0, skipped - notFound);
    const hydrationSkipReasons = [...skipReasons.entries()].filter(
      ([reason]) => reason !== "not_found",
    );
    const hydrationSkipDetail = hydrationSkipReasons.length > 0
      ? ` (${hydrationSkipReasons.map(([reason, count]) => `${reason} ${count}`).join(", ")})`
      : "";
    return `**${label}** — hydrated **${updated}**, not found **${notFound}**, skipped **${otherSkipped}**${hydrationSkipDetail}, failed **${failed}**.${hint}`;
  }

  if (stepId === "persona" || report.outcomes.some((o) => o.status === "generated")) {
    return `**${label}** — generated **${generated}**, skipped **${skipped}**${skipDetail}, failed **${failed}**.`;
  }

  return `**${label}** — updated **${updated}**, gravatar verified **${verified}**, skipped **${skipped}**${skipDetail}, failed **${failed}**.${hint}`;
}

function aggregateRunResult(input: {
  hydrationDeferred?: number;
  plan: ProfilePipelineRunPlan;
  stepReports: PipelineStepReport[];
  pipeline: PipelineConfig;
  filters: ReturnType<typeof resolveProfilePipelineFilters>;
  isStopRequested: boolean;
}): PipelineRunResult {
  const selected = input.plan.selectedContactIds.length;
  const skipped: Record<string, number> = {};
  const failedContactIds = new Set<string>();
  let avatarsUpdated = 0;
  let profilesHydrated = 0;
  let personasGenerated = 0;
  let avatarUpdated = 0;
  let gravatarVerified = 0;
  let hydrationNotFound = 0;
  let runAborted = input.isStopRequested;
  const touchedContactIds = new Set<string>();
  const handlerByStepId = new Map(
    input.pipeline.steps.map((step) => [step.id, step.handler]),
  );

  for (const report of input.stepReports) {
    const handler = handlerByStepId.get(report.stepId);
    for (const outcome of report.outcomes) {
      touchedContactIds.add(outcome.contactId);
      if (outcome.status === "failed") {
        failedContactIds.add(outcome.contactId);
      }
      if (outcome.status === "skipped" && outcome.reason) {
        skipped[outcome.reason] = (skipped[outcome.reason] ?? 0) + 1;
      }
      if (handler === "hydrate_x_profiles" && outcome.status === "updated") {
        profilesHydrated++;
      }
      if (
        handler === "hydrate_x_profiles" &&
        outcome.status === "skipped" &&
        outcome.reason === "not_found"
      ) {
        hydrationNotFound++;
      }
      if (handler === "enrich_contact_avatars" && outcome.status === "updated") {
        avatarUpdated++;
        avatarsUpdated++;
      }
      if (handler === "enrich_contact_avatars" && outcome.status === "verified") {
        gravatarVerified++;
        avatarsUpdated++;
      }
      if (handler === "generate_persona" && outcome.status === "generated") {
        personasGenerated++;
      }
    }

    if (report.aborted) {
      runAborted = true;
    }
  }

  const aborted = runAborted
    ? input.plan.selectedContactIds.filter((contactId) => !touchedContactIds.has(contactId)).length
    : 0;
  const processed = Math.max(0, selected - aborted);
  const selectionFilters = withoutScoreLimit(input.filters);
  const remainingBacklog = input.plan.explicit
    ? countProfilePipelineBacklogAmong(input.plan.selectedContactIds, selectionFilters)
    : countProfilePipelineBacklog(input.filters);

  const cleared = input.plan.selectedContactIds.filter(
    (contactId) =>
      countProfilePipelineBacklogAmong([contactId], selectionFilters) === 0,
  ).length;

  return {
    backlogTotal: input.plan.backlogTotal,
    batchSize: input.plan.batchSize,
    selected,
    processed,
    profilesHydrated,
    avatarsUpdated,
    personasGenerated,
    skipped,
    failed: failedContactIds.size,
    aborted,
    avatarOutcomes: { updated: avatarUpdated, gravatarVerified },
    hydrationOutcomes: {
      updated: profilesHydrated,
      notFound: hydrationNotFound,
      deferred: input.hydrationDeferred ?? 0,
    },
    cleared,
    remainingBacklog,
    complete: remainingBacklog === 0,
  };
}

function computeRunStatus(
  result: PipelineRunResult,
  runErrors: string[],
): "completed" | "failed" {
  if (runErrors.some((e) => e.includes("Pipeline execution failed"))) {
    return "failed";
  }
  if (result.processed > 0 && result.failed === result.processed && result.aborted === 0) {
    return "failed";
  }
  return "completed";
}

function computeRunItemCounts(
  selectedContactIds: string[],
  stepReports: PipelineStepReport[],
): {
  processedItems: number;
  successItems: number;
  skippedItems: number;
  errorItems: number;
} {
  const successItems = new Set<string>();
  const failedContactIds = new Set<string>();
  for (const report of stepReports) {
    for (const outcome of report.outcomes) {
      if (
        outcome.status === "updated" ||
        outcome.status === "verified" ||
        outcome.status === "generated"
      ) {
        successItems.add(outcome.contactId);
      }
      if (outcome.status === "failed") {
        failedContactIds.add(outcome.contactId);
      }
    }
  }

  const touchedContacts = new Set(
    stepReports.flatMap((report) => report.outcomes.map((outcome) => outcome.contactId)),
  );

  return {
    processedItems: touchedContacts.size,
    successItems: successItems.size,
    skippedItems: countSkippedOnlyContacts(selectedContactIds, stepReports),
    errorItems: failedContactIds.size,
  };
}

function countSkippedOnlyContacts(
  contactIds: string[],
  stepReports: PipelineStepReport[],
): number {
  if (contactIds.length === 0) return 0;
  let skippedOnly = 0;
  for (const contactId of contactIds) {
    const outcomes = stepReports.flatMap((report) =>
      report.outcomes.filter((o) => o.contactId === contactId),
    );
    if (outcomes.length === 0) continue;
    if (outcomes.every((o) => o.status === "skipped")) {
      skippedOnly++;
    }
  }
  return skippedOnly;
}

/**
 * #660: a refused explicit run names the first 20 invalid contact ids, with how many there are in
 * all, instead of echoing a whole cohort.
 */
function invalidContactIdsDetails(invalidContactIds: readonly string[]) {
  const sample = sampleIdList(invalidContactIds);
  return { contactIds: sample.ids, invalidCount: sample.count, truncated: sample.truncated };
}

export async function runPipelineTemplate(
  input: RunPipelineTemplateInput,
): Promise<RunPipelineTemplateResult> {
  const env = input.env ?? process.env;
  const fetchImpl = input.fetchImpl ?? fetch;
  const trigger = input.trigger ?? "template";

  const parsedInput = profilePipelineRunInputSchema.safeParse(input.input ?? {});
  if (!parsedInput.success) {
    return {
      success: false,
      error: "Validation failed",
      errorCode: "VALIDATION_ERROR",
      httpStatus: 400,
      details: parsedInput.error.flatten(),
    };
  }

  const template = getTemplate(input.templateId);
  if (!template) {
    return {
      success: false,
      error: "Template not found",
      errorCode: "not_found",
      httpStatus: 404,
    };
  }

  const existingRun = input.existingRunId
    ? getWorkflowRun(input.existingRunId)
    : undefined;
  if (input.existingRunId && !existingRun) {
    return {
      success: false,
      error: "Existing workflow run not found",
      errorCode: "not_found",
      httpStatus: 404,
    };
  }
  if (existingRun?.templateId !== undefined && existingRun.templateId !== template.id) {
    return {
      success: false,
      error: "Existing workflow run does not belong to this pipeline template",
      errorCode: "VALIDATION_ERROR",
      httpStatus: 400,
    };
  }

  const pipelineValidation = getValidatedPipelineFromTemplate(template.config);
  if (!pipelineValidation.success) {
    return {
      success: false,
      error: pipelineValidation.message,
      errorCode: pipelineValidation.errorCode,
      httpStatus: 400,
    };
  }

  const pipeline = pipelineValidation.pipeline;
  const planner = PIPELINE_PLANNERS[pipeline.planner as keyof typeof PIPELINE_PLANNERS];
  if (!planner) {
    return {
      success: false,
      error: `Unknown pipeline planner "${pipeline.planner}"`,
      errorCode: "VALIDATION_ERROR",
      httpStatus: 400,
    };
  }

  let plan: ProfilePipelineRunPlan;
  try {
    plan = planner.planRun({
      ...parsedInput.data,
      batchSize: parsedInput.data.batchSize ?? pipeline.batchSize,
      filters: {
        ...pipeline.filters,
        ...parsedInput.data.filters,
      },
    });
  } catch (error) {
    if (error instanceof ProfilePipelineValidationError) {
      return {
        success: false,
        error: error.message,
        errorCode: error.code,
        httpStatus: 400,
        details: invalidContactIdsDetails(error.invalidContactIds),
      };
    }
    throw error;
  }

  if (!plan.explicit && hasActivePipelineRun(template.id, { ignoreNamed: input.next !== undefined })) {
    return {
      success: false,
      error: "A pipeline run is already active for this template",
      errorCode: "PIPELINE_RUN_ACTIVE",
      httpStatus: 409,
    };
  }

  // Only a request that asks for it goes on by itself, with a scheduler or without one (#183).
  const isAskedToGoOn = trigger === "template" && parsedInput.data.scheduleDrain === true;
  let chain: PipelineChain | undefined;
  if (isAskedToGoOn && !plan.explicit) {
    const batch = takePipelineBatch(plan, input.next?.chain, parsedInput.data.maxContacts);
    if (batch) ({ plan, chain } = batch);
    else if (input.next) {
      return { success: false, error: "No contact is left", errorCode: "not_found", httpStatus: 404 };
    }
  }

  const forcePersona =
    trigger === "scheduled" ? false : (parsedInput.data.forcePersona ?? false);
  // The queued job takes everybody whom the template's own filters let through, so it never follows
  // a request that chose its contacts and their number.
  const scheduleDrain =
    !isAskedToGoOn && (parsedInput.data.scheduleDrain ?? pipeline.scheduleDrain ?? false);
  const now = Math.floor(Date.now() / 1000);
  const workflowType = TEMPLATE_TO_WORKFLOW_TYPE[template.templateType] ?? "enrich";

  const storedConfig: StoredPipelineRunConfig = {
    templateName: template.name,
    templateCategory: template.templateType,
    pipeline: {
      planner: pipeline.planner,
      steps: pipeline.steps.map((step) => step.id),
    },
    backlogTotal: plan.backlogTotal,
    batchSize: plan.batchSize,
    selectedContactIds: plan.selectedContactIds,
    filters: resolveProfilePipelineFilters(plan.filters),
    explicit: plan.explicit,
    forcePersona,
    ...(chain ? { chain: { batch: chain.batch, batches: chain.batches, total: chain.total } } : {}),
    rtxRuntimeSessionId: null,
  };
  const persistedConfig = {
    ...(existingRun ? parseRunConfig(existingRun.config) : {}),
    ...storedConfig,
  };

  const run = existingRun
    ? updateWorkflowRun(existingRun.id, {
        status: "running",
        config: JSON.stringify(persistedConfig),
        startedAt: now,
        completedAt: null,
        totalItems: plan.selectedContactIds.length,
      }) ?? existingRun
    : createWorkflowRun({
        ...(input.next ? { id: input.next.runId } : {}),
        templateId: template.id,
        workflowType,
        status: "running",
        config: JSON.stringify(persistedConfig),
        trigger,
        startedAt: now,
        totalItems: plan.selectedContactIds.length,
      });

  createWorkflowStep({
    workflowRunId: run.id,
    stepIndex: nextStepIndex(run.id),
    stepType: "decision",
    status: "completed",
    tool: "profile_pipeline_planner",
    output: JSON.stringify(plan),
    durationMs: 0,
    createdAt: now,
  });

  let threadPath: string | undefined;
  let workspaceSlug: string | null = null;
  let threadSlug: string | null = null;
  let replyThread: ReplyThreadChoice | undefined;
  let runErrors = parseRunErrors(run.errors);

  if (isRtxEmbedded(env)) {
    try {
      workspaceSlug = await ensureRtxWorkspace(
        getSignalsRtxWorkspaceSlug(env),
        "Signals",
        env,
        fetchImpl,
      );
      threadSlug = input.next?.thread?.threadSlug ?? (
        await getOrCreateTemplateThread(
          {
            template,
            workspaceSlug,
            threadName: resolveTemplateThreadName(template),
            freshThread: input.freshThread,
            // Every batch lands there, so the name counts no contacts.
            freshThreadName: buildSeparateThreadName(resolveTemplateThreadName(template), {}),
          },
          env,
          fetchImpl,
        )
      ).threadSlug;
      threadPath = `/workspace/${workspaceSlug}/t/${threadSlug}`;
      const reply = input.replyThread
        ? await resolveReplyThread(input.replyThread, workspaceSlug, env, fetchImpl)
        : null;
      replyThread = reply?.choice;

      updateWorkflowRun(run.id, {
        config: JSON.stringify({
          // Read again: a person may have asked this run to stop in the meantime.
          ...parseRunConfig(getWorkflowRun(run.id)?.config),
          rtxWorkspaceSlug: workspaceSlug,
          rtxThreadSlug: threadSlug,
          rtxRuntimeSessionId: null,
          ...(reply?.thread ? { [REPLY_THREAD_CONFIG_KEY]: reply.thread } : {}),
        }),
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Thread provisioning failed";
      runErrors = [...runErrors, message];
      updateWorkflowRun(run.id, {
        errors: JSON.stringify(runErrors),
      });
    }
  }

  const runNumber = template.totalRuns + 1;
  updateTemplate(template.id, {
    totalRuns: runNumber,
    lastRunAt: now,
  });

  const updatedRun =
    updateWorkflowRun(run.id, {
      errors: runErrors.length > 0 ? JSON.stringify(runErrors) : run.errors,
    }) ?? run;

  const execution = executePipelineRun({
    workflowRunId: run.id,
    templateId: template.id,
    pipeline,
    plan,
    forcePersona,
    scheduleDrain,
    chain,
    freshThread: input.freshThread,
    waitForNext: input.waitForCompletion,
    trigger,
    workspaceSlug,
    threadSlug,
    runNumber,
    fetchImpl,
    env,
  }).catch(async (error) => {
    const message = error instanceof Error ? error.message : "Pipeline execution failed";
    const contacts = countContactsOfPress(plan.selectedContactIds, chain, plan.filters);
    // Named contacts were not taken from the backlog, so "run this workflow again" is no advice for them.
    const { outcome, message: whole } = stoppedBecause(
      `Stopped because of an error: ${message}`,
      plan.explicit ? { ...contacts, remaining: 0 } : contacts,
    );
    updateWorkflowRun(run.id, {
      status: "failed",
      completedAt: Math.floor(Date.now() / 1000),
      errors: JSON.stringify([...parseRunErrors(run.errors), `Pipeline execution failed: ${message}`]),
      result: withContinuation(
        getWorkflowRun(run.id)?.result ?? null,
        { outcome, message: whole, remaining: contacts.remaining },
      ),
      errorItems: 1,
    });
    await postWorkflowCompletionThreadMessage(run, env, fetchImpl);
  });

  if (input.waitForCompletion) await execution;

  return {
    success: true,
    workflowRunId: run.id,
    plan,
    threadPath,
    ...(replyThread ? { replyThread } : {}),
    workflowRun: updatedRun,
  };
}

type ExecutePipelineRunInput = {
  workflowRunId: string;
  templateId: string;
  pipeline: PipelineConfig;
  plan: ProfilePipelineRunPlan;
  forcePersona: boolean;
  /** Queue the job that takes the next batch, where a scheduler runs. Never set together with `chain`. */
  scheduleDrain: boolean;
  /** Set when this run goes on with the next batch itself. */
  chain?: PipelineChain;
  freshThread?: boolean;
  /** Await the next batch too, and all batches after it. */
  waitForNext?: boolean;
  trigger: "template" | "scheduled";
  workspaceSlug: string | null;
  threadSlug: string | null;
  /** Ordinal of this run for the template, used to label messages in the shared thread. */
  runNumber?: number;
  fetchImpl: typeof fetch;
  env: EnvLike;
};

export async function executePipelineRun(input: ExecutePipelineRunInput): Promise<void> {
  const run = db
    .select()
    .from(workflowRuns)
    .where(eq(workflowRuns.id, input.workflowRunId))
    .get();
  if (!run) return;

  const onlyWaitingForX = new Set(
    input.scheduleDrain ? listContactsOnlyWaitingForX(input.plan.selectedContactIds, input.plan.filters) : [],
  );
  let runErrors = parseRunErrors(run.errors);
  /** Errors of the work itself, without messages that RealTimeX did not take. */
  const workErrors: string[] = [];
  // Runs of one template share a thread, so every message is labelled with its ordinal.
  const runLabel = formatRunLabelPrefix(input.runNumber);
  const appendThreadMessage = async (markdown: string) => {
    if (!input.workspaceSlug || !input.threadSlug) return;
    const result = await appendRtxThreadMessage(
      {
        workspaceSlug: input.workspaceSlug,
        threadSlug: input.threadSlug,
        message: `${runLabel}${markdown}`,
        reason: `Profile pipeline run ${input.workflowRunId}`,
      },
      input.env,
      input.fetchImpl,
    );
    if (!result.success) {
      runErrors = [...runErrors, result.error];
      updateWorkflowRun(input.workflowRunId, {
        errors: JSON.stringify(runErrors),
      });
    }
  };

  await appendThreadMessage(formatKickoffMessage(input.workflowRunId, input.plan, input.chain));

  const cleanupTasks: Array<() => void | Promise<void>> = [];
  const runScope: PipelineRunScope = {
    contactIds: input.plan.selectedContactIds,
    resources: new Map<string, unknown>(),
    limitedPictureHosts: input.chain?.limitedPictureHosts ?? new Set(),
    deferCleanup: (cleanup) => cleanupTasks.push(cleanup),
  };
  const stepStates = input.pipeline.steps.map((stepDecl) => {
    const handler = PIPELINE_STEP_HANDLERS[stepDecl.handler];
    if (!handler) {
      throw new Error(`Missing pipeline handler: ${stepDecl.handler}`);
    }
    const tool = STEP_TOOL_BY_HANDLER[stepDecl.handler] ?? stepDecl.handler;
    const recordedContactIds = new Set<string>();
    const recordContactOutcome = (
      outcome: PipelineContactOutcome,
      timing: PipelineContactStepTiming,
    ) => {
      recordPipelineContactStep({
        workflowRunId: input.workflowRunId,
        tool,
        outcome,
        durationMs: timing.durationMs,
        completedAtMs: timing.completedAtMs ?? Date.now(),
      });
      recordedContactIds.add(outcome.contactId);
    };
    const report: PipelineStepReport = {
      stepId: stepDecl.id,
      outcomes: [],
      aborted: false,
    };
    return {
      stepDecl,
      handler,
      tool,
      recordedContactIds,
      recordContactOutcome,
      report,
      durationMs: 0,
      started: false,
    };
  });

  const hydrationDeferredContactIds = new Set<string>();
  const notReached = new Set(input.plan.selectedContactIds);
  /** Whose X profile is due now. The picture step can change that during the batch. */
  const needsXLookup = new Set(input.chain ? input.plan.selectedContactIds.filter(needsXProfileLookup) : []);

  try {
    contactLoop: for (const contactId of input.plan.selectedContactIds) {
      if (isPipelineRunStopRequested(input.workflowRunId)) break;
      notReached.delete(contactId);
      let hasXProfileStepRun = false;
      for (const state of stepStates) {
        const invocationStartedAtMs = Date.now();
        state.started = true;
        // Deleted, archived or merged since the batch was planned. No step row: it would name a
        // contact that may be gone.
        if (!isProfilePipelineContact(contactId)) {
          state.report.outcomes.push({ contactId, status: "skipped", reason: "contact_gone" });
          continue contactLoop;
        }
        const invocation = state.handler([contactId], {
          workflowRunId: input.workflowRunId,
          stepId: state.stepDecl.id,
          trigger: input.trigger,
          forcePersona: input.forcePersona,
          personaStale: input.plan.filters.personaStale ?? false,
          fetchImpl: input.fetchImpl,
          env: input.env,
          options: state.stepDecl.options,
          runScope,
          hasXProfileStepRun,
          isExplicitSelection: input.plan.explicit,
          appendThreadMessage,
          recordContactOutcome: state.recordContactOutcome,
        });
        let invocationReport: PipelineStepReport;
        try {
          // react-doctor-disable-next-line react-doctor/async-await-in-loop -- one contact at a time, so a Stop counts before the next one
          invocationReport = await invocation;
        } catch (error) {
          if (isProfilePipelineContact(contactId)) throw error;
          state.report.outcomes.push({ contactId, status: "skipped", reason: "contact_gone" });
          continue contactLoop;
        }
        if (state.stepDecl.handler === "hydrate_x_profiles") hasXProfileStepRun = true;
        const invocationEndedAtMs = Date.now();
        state.durationMs += Math.max(invocationEndedAtMs - invocationStartedAtMs, 0);
        state.report.outcomes.push(...invocationReport.outcomes);

        const unrecordedOutcomes = invocationReport.outcomes.filter(
          (outcome) => !state.recordedContactIds.has(outcome.contactId),
        );
        if (unrecordedOutcomes.length > 0) {
          recordDistributedPipelineContactSteps({
            workflowRunId: input.workflowRunId,
            tool: state.tool,
            outcomes: unrecordedOutcomes,
            phaseStartedAtMs: invocationStartedAtMs,
            phaseEndedAtMs: invocationEndedAtMs,
          });
        }

        const incrementalReports = stepStates
          .filter((candidate) => candidate.started)
          .map((candidate) => candidate.report);
        updateWorkflowRun(
          input.workflowRunId,
          computeRunItemCounts(input.plan.selectedContactIds, incrementalReports),
        );

        if (invocationReport.aborted) {
          state.report.aborted = true;
          state.report.abortReason = invocationReport.abortReason;
          if (invocationReport.abortReason) {
            runErrors = [...runErrors, invocationReport.abortReason];
          }
          workErrors.push(invocationReport.abortReason ?? "A step gave up.");
          break contactLoop;
        }

        // A deferred hydration used to end all work for the contact, to stop downstream steps
        // clearing it from the backlog while its hydration was incomplete. But hydration is not a
        // backlog criterion — `buildBacklogPredicate` is needsAvatar/needsPersona/personaStale only
        // — so a contact is never queued *for* hydration, and withholding avatar and persona work
        // buys nothing. It costs a great deal: the anonymous X breaker holds a 15-minute cooldown,
        // so one tripped breaker starved every remaining contact in the batch of avatar work it
        // could have done from a completely unrelated source (#436).
        if (
          state.stepDecl.handler === "hydrate_x_profiles" &&
          invocationReport.outcomes.some(
            (outcome) =>
              outcome.contactId === contactId &&
              outcome.status === "skipped" &&
              outcome.reason === X_ANON_DEFERRED_REASON,
          )
        ) {
          hydrationDeferredContactIds.add(contactId);
        }
      }
    }
  } finally {
    for (const cleanup of cleanupTasks.reverse()) {
      try {
        await cleanup();
      } catch (error) {
        const message = `Pipeline cleanup failed: ${error instanceof Error ? error.message : String(error)}`;
        runErrors = [...runErrors, message];
        workErrors.push(message);
      }
    }
  }

  const completedStepStates = stepStates.filter((state) => state.started);
  const stepReports = completedStepStates.map((state) => state.report);
  for (const state of completedStepStates) {
    const advice = stepAdvice(state.stepDecl.handler, state.report);
    const stepSummary = {
      ...summarizeStepReport(state.report),
      ...(advice ? { message: advice } : {}),
    };
    const stepSummaryCompletedAtMs = Date.now();
    createWorkflowStep({
      workflowRunId: input.workflowRunId,
      stepIndex: nextStepIndex(input.workflowRunId),
      stepType: "decision",
      status: "completed",
      tool: "profile_pipeline_step_summary",
      output: JSON.stringify(stepSummary),
      durationMs: state.durationMs,
      createdAt: Math.floor(stepSummaryCompletedAtMs / 1000),
    });

    await appendThreadMessage(
      formatStepSummaryMessage(state.stepDecl.id, state.stepDecl.handler, state.report),
    );
  }

  const result = aggregateRunResult({
    hydrationDeferred: hydrationDeferredContactIds.size,
    plan: input.plan,
    stepReports,
    pipeline: input.pipeline,
    filters: resolveProfilePipelineFilters(input.plan.filters),
    isStopRequested: isPipelineRunStopRequested(input.workflowRunId),
  });

  const reportOf = (handler: string) =>
    completedStepStates.find((state) => state.stepDecl.handler === handler)?.report;
  const hydration = reportOf("hydrate_x_profiles");
  const personas = reportOf("generate_persona");
  const continuation = concludePipelineRun({
    chain: input.chain,
    filters: input.plan.filters,
    selected: input.plan.selectedContactIds.length,
    notReached: [...notReached],
    isStopRequested: isPipelineRunStopRequested(input.workflowRunId),
    stepReports,
    workErrors,
    cleared: result.cleared,
    hydration,
    personas,
    needsXLookup,
    hydrationAdvice: hydration ? stepAdvice("hydrate_x_profiles", hydration) : null,
  });
  const nextChain = continuation?.outcome === "continued" ? input.chain : undefined;
  // "Goes on with…" is written only once the next run is there, so that no page ever promises a
  // batch that does not follow.
  result.continuation = nextChain ? undefined : continuation;

  const summaryCompletedAtMs = Date.now();
  createWorkflowStep({
    workflowRunId: input.workflowRunId,
    stepIndex: nextStepIndex(input.workflowRunId),
    stepType: "decision",
    status: "completed",
    tool: "profile_pipeline_summary",
    output: JSON.stringify(result),
    durationMs: 0,
    createdAt: Math.floor(summaryCompletedAtMs / 1000),
  });

  const finalCounts = computeRunItemCounts(
    input.plan.selectedContactIds,
    stepReports,
  );

  const isStopped = continuation?.outcome === "stopped" && isPipelineRunStopRequested(input.workflowRunId);
  const finalStatus = isStopped ? "cancelled" : computeRunStatus(result, runErrors);

  updateWorkflowRun(input.workflowRunId, {
    status: finalStatus,
    processedItems: result.processed,
    successItems: finalCounts.successItems,
    skippedItems: finalCounts.skippedItems,
    errorItems: result.failed,
    result: JSON.stringify(result),
    errors: runErrors.length > 0 ? JSON.stringify(runErrors) : "[]",
    completedAt: Math.floor(Date.now() / 1000),
  });
  // Under way before the next batch says that it starts, and awaited only after that batch is there.
  const reported = postWorkflowCompletionThreadMessage(run, input.env, input.fetchImpl);

  // A contact that only waited for X is done for now as soon as X was asked, so it says nothing
  // about the others: a next run could be stuck on them for good.
  const hasClearedOtherWork = () => {
    const others = [...new Set(input.plan.selectedContactIds)].filter((id) => !onlyWaitingForX.has(id));
    return countProfilePipelineBacklogAmong(others, withoutScoreLimit(input.plan.filters)) < others.length;
  };
  if (nextChain && continuation) {
    // No await since this run ended, so no other start can come in between.
    const chain = {
      ...nextChain,
      hasUnreadBatchBefore: isUnreadBatch(hydration),
      hasUnwrittenBatchBefore: isUnwrittenBatch(personas),
    };
    await startNextBatch(input, chain, result, continuation);
  } else if (
    input.scheduleDrain &&
    !isPipelineRunStopRequested(input.workflowRunId) &&
    result.remainingBacklog > 0 &&
    runErrors.length === 0 &&
    hasClearedOtherWork()
  ) {
    ensureProfilePipelineDrainJob(input.templateId);
  }
  await reported;
}

async function startNextBatch(
  input: ExecutePipelineRunInput,
  chain: PipelineChain,
  result: PipelineRunResult,
  continuation: PipelineRunContinuation,
): Promise<void> {
  const nextRunId = nanoid();
  const saveContinuation = (value: PipelineRunContinuation) =>
    updateWorkflowRun(input.workflowRunId, { result: JSON.stringify({ ...result, continuation: value }) });

  const started = runPipelineTemplate({
    templateId: input.templateId,
    trigger: input.trigger,
    input: {
      batchSize: input.plan.batchSize,
      // Every filter by name, so that a template edited meanwhile adds none.
      filters: resolveProfilePipelineFilters(input.plan.filters),
      forcePersona: input.forcePersona,
      scheduleDrain: true,
    },
    fetchImpl: input.fetchImpl,
    env: input.env,
    waitForCompletion: input.waitForNext,
    freshThread: input.freshThread,
    next: {
      runId: nextRunId,
      chain,
      ...(input.freshThread && input.workspaceSlug && input.threadSlug
        ? { thread: { workspaceSlug: input.workspaceSlug, threadSlug: input.threadSlug } }
        : {}),
    },
  });
  // The next run is made before the first await in there.
  if (getWorkflowRun(nextRunId)) saveContinuation({ ...continuation, nextRunId });

  let refusal: string | undefined;
  try {
    const answer = await started;
    if (!answer.success) refusal = answer.error;
  } catch (error) {
    refusal = error instanceof Error ? error.message : String(error);
  }
  if (refusal === undefined) return;

  const contacts = countContactsOfPress([], chain, input.plan.filters);
  const nextRun = getWorkflowRun(nextRunId);
  if (!nextRun) {
    saveContinuation(stoppedBecause(`Stopped, because the next batch could not start: ${refusal}`, contacts));
    return;
  }
  // It broke between the making of its row and its work. Left running, it would block every new start.
  const reason = `This batch could not start: ${refusal}`;
  updateWorkflowRun(nextRunId, {
    status: "failed",
    completedAt: Math.floor(Date.now() / 1000),
    errors: JSON.stringify([...parseRunErrors(nextRun.errors), reason]),
    result: withContinuation(nextRun.result, stoppedBecause(reason, contacts)),
    errorItems: 1,
  });
  await postWorkflowCompletionThreadMessage(nextRun, input.env, input.fetchImpl);
}

function summarizeStepReport(report: PipelineStepReport): Record<string, number> {
  const summary: Record<string, number> = {};
  for (const outcome of report.outcomes) {
    const key = outcome.status === "skipped" && outcome.reason
      ? `skipped_${outcome.reason}`
      : outcome.status;
    summary[key] = (summary[key] ?? 0) + 1;
  }
  if (report.aborted) {
    summary.aborted = 1;
  }
  return summary;
}
