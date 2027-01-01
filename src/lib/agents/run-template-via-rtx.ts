import {
  createWorkflowRun,
  createWorkflowStep,
  getWorkflowRun,
  nextStepIndex,
  updateWorkflowRun,
} from "@/lib/db/queries/workflows";
import { db } from "@/lib/db/client";
import { getTemplate, updateTemplate } from "@/lib/db/queries/workflow-templates";
import type { WorkflowRun, WorkflowTemplate } from "@/lib/db/types";
import { getPlatformTargetById } from "@/lib/db/queries/platform-targets";
import {
  CONTACT_NURTURE_CONFIG_KEY,
  isContactNurtureTemplateConfig,
} from "@/lib/workflows/contact-relationship-nurture";
import {
  CONTACT_NURTURE_BROWSER_SETTINGS_PATH,
  CONTACT_NURTURE_BROWSER_TARGET_CONFIG_KEY,
} from "@/lib/workflows/contact-nurture-browser-target";
import { verifyContactNurtureBrowserTarget } from "@/lib/workflows/contact-nurture-browser-preflight";
import {
  NURTURE_APPROVAL_GATE_CONFIG_KEY,
  resolveNurtureApprovalGate,
} from "@/lib/workflows/nurture-approval-gate";
import { getLaunchById, upsertLaunch } from "@/lib/db/queries/launches";
import {
  isSignalsWritingTemplateConfig,
  readSignalsWritingTemplateConfig,
} from "@/lib/workflows/signals-writing";
import {
  buildAgentWorkflowBrief,
  mergeRunConfig,
  resolveTemplateThreadName,
} from "@/lib/workflows/template-brief";
import {
  ensureRtxWorkspace,
  getSignalsRtxWorkspaceSlug,
} from "@/lib/rtx/cli-provisioning";
import { getOrCreateTemplateThread } from "@/lib/rtx/template-thread";
import { THIS_START, putWaitingRunBack } from "@/lib/db/queries/waiting-runs";
import { isBrowserInUse } from "@/lib/rtx/browser-in-use";
import { mintEventReportKey } from "@/lib/workflows/event-sources/access";
import {
  takeRunThread,
  type Inspect,
  type RunHasToWait,
  type RunThread,
  withCallTimeout,
} from "@/lib/rtx/run-thread";
import {
  CONTINUES_CONFIG_KEY,
  RUN_START_CONFIG_KEY,
  STARTED_IN_CONFIG_KEY,
  WAITING_RUN_CONFIG_KEY,
  isWaitingRun,
  readContinuedRunId,
  readWaitingRunRecord,
  withoutContinuationRecords,
  withoutWaitingStart,
  type WaitingRunStart,
} from "@/lib/rtx/waiting-run-record";
import { canKindBeContinued } from "@/lib/workflows/continuation";
import { buildContinuedRunSection } from "@/lib/workflows/continued-run-brief";
import { wasCancelledAtWork } from "@/lib/rtx/cancelled-agent";
import { RUN_THREAD_CONFIG_KEY, type RunThreadRecord } from "@/lib/rtx/run-thread-record";
import { buildSeparateThreadName, describeRunScope } from "@/lib/workflows/run-scope";
import type { TemplateThreadLiveness } from "@/lib/rtx/template-thread-liveness";
import { UNCERTAIN_DISPATCH_SCOPE_HOLD_CONFIG_KEY } from "@/lib/rtx/workflow-run-watchdog-markers";
import { isRtxEmbedded } from "@/lib/rtx/env";
import { resolveSignalsBaseUrlFromEnv } from "@/lib/rtx/resolve-signals-base-url";
import {
  dispatchTerminalAgentViaSendMessage,
  isConnectionRefused,
  openRtxRuntimeLauncher,
} from "@/lib/rtx/runtime-sessions";
import {
  beginWorkflowTerminalDispatch,
  readWorkflowTerminalLifecycle,
  settleWorkflowTerminalDispatch,
  stripWorkflowTerminalLifecycle,
  UNCERTAIN_DISPATCH_CLEANUP_REASON,
  writeWorkflowTerminalLifecycle,
} from "@/lib/rtx/workflow-terminal-lifecycle";
import { requestWorkflowTerminalCleanup } from "@/lib/rtx/workflow-terminal-reconciler";
import {
  buildWorkflowRunBriefRoutingMessage,
  workflowRunBriefRelativePath,
  writeRtxWorkspaceBriefFile,
} from "@/lib/rtx/workspace-brief-files";
import type { TemplateThreadResolution } from "@/lib/rtx/template-thread";
import type { WorkflowType } from "@/lib/workflows/types";
import {
  GOAL_TACTIC_DISPATCH_CONFIG_KEY,
  type GoalTacticDispatchRecord,
} from "@/lib/workflows/goal-tactic-dispatch-outcome";
import {
  CONTACT_RUNBOOK_CONFIG_KEY,
  readContactRunbookForRun,
  type ContactRunbookRef,
  type ContactRunbookUse,
} from "@/lib/runbook/hand-off";
import type { ContactRunbookView } from "@/lib/db/queries/contact-runbooks";
import { getWritingApprovalPolicy } from "@/lib/settings/writing-approval-policy";
import { readWritingIntentComposition } from "@/lib/workflows/writing-composition";
import { WRITING_INTENT_CONFIG_KEY } from "@/lib/writing/writing-intent";
import {
  ACCOUNT_OBJECTIVE_CONFIG_KEY,
  normalizeAccountObjective,
} from "@/lib/writing/account-objective";
import { resolvePersonalityWorkspace } from "@/lib/personality/workspace";
import {
  WRITING_SCOPE_TOKEN_CONFIG_KEY,
  mintWritingScopeToken,
} from "@/lib/writing/writing-scope-token";
import { getContactById } from "@/lib/db/queries/contacts";
import { loadAndProjectContactToArpp } from "@/lib/arpp/load";
import {
  getContactWebResearchArppMissing,
  isContactWebResearchTemplateConfig,
  type ContactWebResearchBriefContext,
} from "@/lib/workflows/contact-web-research";
import { readContactWebResearchEmployer } from "@/lib/workflows/contact-web-research-employer";
import { resolveEmailVerificationSettings } from "@/lib/settings/email-verification-settings";
import { giveBackResearchTab } from "@/lib/workflows/contact-web-research-tab";
import {
  CONTACT_WEB_RESEARCH_SETTINGS_PATH,
  prepareContactWebResearchTarget,
  releaseContactWebResearchTarget,
  type ContactWebResearchPreparedTarget,
} from "@/lib/workflows/contact-web-research-target";
import {
  NETWORK_SNOWBALL_CONFIG_KEY,
  isNetworkSnowballTemplateConfig,
  readNetworkSnowballConfig,
  sanitizeNetworkSnowballConfigRecord,
  stripServerOwnedNetworkSnowballConfig,
  type NetworkSnowballBrowserFallback,
} from "@/lib/workflows/network-snowball";
import type {
  SnowballSourcePreparation,
  UnreadableSnowballSource,
} from "@/lib/workflows/snowball-sources/types";
import { resolveSnowballSourceUrl } from "@/lib/workflows/snowball-sources/url";
import {
  isXPostSource,
  X_POST_READ_FAILED,
  X_POST_UNREADABLE_CODE,
} from "@/lib/workflows/snowball-sources/x-post";
import {
  prepareNetworkSnowballSource,
  SNOWBALL_RESOLVED_SOURCE_CONFIG_KEY,
  SNOWBALL_SOURCE_ACCESS_CONFIG_KEY,
} from "@/lib/workflows/snowball-sources/service";
import {
  assertPublicSnowballSourceDestination,
  type PublicSourceDestinationValidator,
  type PublicSourceTransport,
} from "@/lib/workflows/snowball-sources/public-fetch";
import {
  SNOWBALL_BROWSER_TARGET_CONFIG_KEY,
  prepareNetworkSnowballTarget,
  releaseNetworkSnowballTargetForRun,
  type NetworkSnowballPreparedTarget,
} from "@/lib/workflows/network-snowball-target";
import {
  REPLY_THREAD_CONFIG_KEY,
  readReplyThread,
  resolveReplyThread,
  type ReplyThreadChoice,
  type ReplyThreadInput,
} from "@/lib/rtx/reply-thread";
import {
  SNOWBALL_IDENTITY_SCOPE_TOKEN_CONFIG_KEY,
  mintSnowballIdentityScopeToken,
} from "@/lib/workflows/snowball-identity-evidence";

const TEMPLATE_TO_WORKFLOW_TYPE: Record<string, WorkflowType> = {
  prospecting: "search",
  enrichment: "enrich",
  pruning: "prune",
  outreach: "sequence",
  engagement: "agent",
  content: "agent",
  nurture: "agent",
};

export type RunTemplateViaRtxInput = {
  templateId: string;
  config?: Record<string, unknown>;
  systemPrompt?: string;
  /** Base URL of the running Signals instance (derive from the incoming HTTP request). */
  signalsBaseUrl?: string;
  /** Run in a throwaway thread instead of the template's dedicated one. */
  freshThread?: boolean;
  /** Existing run ID if already pre-created (e.g. by cascade dispatcher). */
  existingRunId?: string;
  /** Set by `dispatchGoalTactic` only: what a failed run must undo (#623). */
  goalTacticDispatch?: GoalTacticDispatchRecord;
  /**
   * Set by `dispatchGoalTactic` only, for the run's own contact and goal: give the agent their
   * runbook (#733). It is read when the brief goes out, so one that no longer holds is left out.
   */
  contactRunbook?: ContactRunbookRef;
  /** The caller's thread, which gets the report of the run (#553, #556) as well as the run's own. */
  replyThread?: ReplyThreadInput;
  /**
   * Set by `dispatchGoalTactic` only: Signals made `systemPrompt` itself, and makes it again if the run
   * has to wait. A waiting run doesn't store it, because it can hold what is private.
   */
  goalTacticPrompt?: { includeLocalOnly: boolean };
  /** For a caller that needs to know at once whether an agent has the run (#556). */
  cannotWait?: boolean;
  /** Set by the pass that sends waiting runs only (#556). */
  waited?: { since: number; inspect: Inspect };
};

const ENDED_BEFORE_HAND_OVER = "The run ended before Signals handed it over, so no agent got it.";

/** What a caller is told when RealTimeX could not confirm a handoff that stays live (#581). */
export const UNCERTAIN_DISPATCH_MESSAGE =
  "RealTimeX did not confirm the handoff in time, but the agent may already have it. " +
  "The run stays pending: poll it instead of dispatching again. If the agent never reports back, " +
  "Signals fails the run as dispatch_lost after the liveness window, and a new request is allowed then.";

export type RunTemplateViaRtxResult =
  | {
      /** The run waits in Signals until the agent of its template is done (#556). Nothing was sent. */
      success: true;
      waiting: RunHasToWait & { message: string };
      workflowRunId: string;
      workflowRun: WorkflowRun;
      workspaceSlug: null;
      threadSlug: null;
      threadPath: null;
      threadResolution: null;
      dispatchState?: undefined;
      dispatchMessage?: undefined;
      contactRunbook?: undefined;
      replyThread?: ReplyThreadChoice;
      /** For an event whose guests are read with a sign-in. The report opens after the run was sent. */
      eventReportCapability?: { token: string };
    }
  | {
      success: true;
      waiting?: undefined;
      workflowRunId: string;
      workspaceSlug: string;
      threadSlug: string;
      threadPath: string;
      threadResolution: TemplateThreadResolution;
      workflowRun: WorkflowRun;
      /**
       * `uncertain` (#581): RealTimeX could not confirm the handoff, but the terminal may have
       * received it. The run stays live under the dispatch-liveness watchdog; callers must poll
       * the run, not dispatch it again. Absent when the terminal accepted the dispatch.
       */
      dispatchState?: "uncertain";
      /** Human-readable instruction for an `uncertain` dispatch: wait and poll, do not re-send. */
      dispatchMessage?: string;
      /** With the `contactRunbook` input: what became of the runbook at the hand-off. */
      contactRunbook?: ContactRunbookUse;
      /** For a nurture run or with the `replyThread` input: where the report goes, and why not to that thread. */
      replyThread?: ReplyThreadChoice;
      eventReportCapability?: NonNullable<SnowballSourcePreparation["eventReportCapability"]>;
    }
  | {
      success: false;
      error: string;
      errorCode: string;
      httpStatus: number;
      workflowRunId?: string;
      details?: Record<string, unknown>;
      eventReportCapability?: NonNullable<SnowballSourcePreparation["eventReportCapability"]>;
    };

/** Whether a run can store a protected guest report, by what is known before its source is read. */
function mayStoreGuestReport(config: Record<string, unknown>): boolean {
  if (!isNetworkSnowballTemplateConfig(config)) return false;
  const { seedType, seedValue, participantAccess } = readNetworkSnowballConfig(config);
  return (
    seedType === "source_url" &&
    participantAccess.enabled &&
    Boolean(participantAccess.browserSessionName) &&
    resolveSnowballSourceUrl(seedValue ?? "")?.capabilities.signedInRead === true
  );
}

/** What the start needs again when the run is sent. */
function readWaitingRunStart(input: RunTemplateViaRtxInput, eventReportKeyHash?: string): WaitingRunStart {
  return {
    ...(eventReportKeyHash ? { eventReportKeyHash } : {}),
    config: input.config,
    ...(input.goalTacticPrompt
      ? { goalTacticPrompt: input.goalTacticPrompt }
      : { systemPrompt: input.systemPrompt }),
    goalTacticDispatch: input.goalTacticDispatch,
    contactRunbook: input.contactRunbook,
    replyThread: input.replyThread,
  };
}

/** What a caller is told about a run that waits. Agents read it, too. */
export const WAITING_RUN_MESSAGE =
  "The run waits in Signals for its turn, because runs of one workflow go one after the other. Signals normally " +
  "starts it when the agent is done with the run ahead and, if the run needs the signed-in browser, that is free. " +
  "Don't start it again, and don't wait for its result in this turn.";

function describeWaitingRun(
  run: WorkflowRun,
  behindRunId: string | null,
): Extract<RunTemplateViaRtxResult, { waiting: object }> {
  return {
    success: true,
    waiting: { behindRunId, message: WAITING_RUN_MESSAGE },
    workflowRunId: run.id,
    workflowRun: withoutWaitingStart(run),
    workspaceSlug: null,
    threadSlug: null,
    threadPath: null,
    threadResolution: null,
  };
}

/** RealTimeX didn't confirm a new conversation. It may be there, and another try would make another one. */
function mayHaveLeftThread(error: unknown): boolean {
  return (
    error instanceof Error &&
    "whileCreatingThread" in error &&
    isNoAnswerAtAll(error) &&
    !isConnectionRefused(error)
  );
}

/** RealTimeX didn't answer, or only that it can't, and has made nothing: worth another try later. */
function isNoAnswer(error: unknown): boolean {
  return isNoAnswerAtAll(error) && !mayHaveLeftThread(error);
}

function isNoAnswerAtAll(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { status } = error as Error & { status?: unknown };
  if (typeof status === "number") return status >= 500;
  return error.name === "TimeoutError" || error.name === "AbortError" || error.message === "fetch failed";
}

function buildStoredRunConfig(
  template: WorkflowTemplate,
  mergedConfig: Record<string, unknown>,
  rtx: { workspaceSlug: string; threadSlug: string; runtimeSessionId?: string }
): string {
  return JSON.stringify({
    ...mergedConfig,
    templateName: template.name,
    templateCategory: template.templateType,
    rtxWorkspaceSlug: rtx.workspaceSlug,
    rtxThreadSlug: rtx.threadSlug,
    rtxRuntimeSessionId: rtx.runtimeSessionId ?? null,
  });
}

function parseObject(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      return parseObject(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function recordWritingLaunchRun(input: {
  config: Record<string, unknown>;
  workflowRunId: string;
  startedAt: number;
  rtxThreadSlug: string;
}): void {
  if (!isSignalsWritingTemplateConfig(input.config)) return;
  const writingConfig = readSignalsWritingTemplateConfig(input.config);
  if (!writingConfig?.launchId) return;
  const { launchId, mode } = writingConfig;
  // Read and write under one lock, and send only what the run changes (#562): the whole document would
  // undo an approval or withdrawal that another process records in between.
  db.transaction(() => recordRunOnLaunch({ ...input, launchId, mode }), { behavior: "immediate" });
}

function recordRunOnLaunch(input: {
  launchId: string;
  mode: string;
  workflowRunId: string;
  startedAt: number;
  rtxThreadSlug: string;
}): void {
  const launch = getLaunchById(input.launchId);
  if (!launch) return;
  const writing = parseObject(parseObject(launch.metadata).writing);
  const priorRuns = Array.isArray(writing.runs)
    ? writing.runs.filter((run) => {
        const record = parseObject(run);
        return record.workflowRunId !== input.workflowRunId;
      })
    : [];
  upsertLaunch({
    id: launch.id,
    name: launch.name,
    status: launch.status === "draft" ? "generating" : launch.status,
    metadata: {
      writing: {
        approvalPolicy: writing.approvalPolicy ?? getWritingApprovalPolicy(),
        runs: [
          ...priorRuns,
          {
            workflowRunId: input.workflowRunId,
            mode: input.mode,
            startedAt: input.startedAt,
            rtxThreadSlug: input.rtxThreadSlug,
          },
        ],
      },
    },
  });
}

export {
  getRtxRefsFromRunConfig,
  getRtxRuntimeSessionIdFromRunConfig,
} from "@/lib/rtx/workflow-run-refs";

async function verifySignalsHealth(
  signalsBaseUrl: string,
  fetchImpl: typeof fetch
): Promise<{ ok: true } | { ok: false; error: string }> {
  const url = `${signalsBaseUrl.replace(/\/+$/, "")}/api/health`;
  try {
    const response = await fetchImpl(url, { method: "GET" });
    if (!response.ok) {
      return {
        ok: false,
        error: `Signals health check failed (${response.status}) at ${url}`,
      };
    }
    const body = (await response.json()) as { app?: string; status?: string };
    if (body.app !== "signals" || body.status !== "ok") {
      return {
        ok: false,
        error: `Signals health check returned unexpected payload at ${url}`,
      };
    }
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Health check failed";
    return {
      ok: false,
      error: `Signals health check failed at ${url}: ${message}`,
    };
  }
}

export async function runTemplateViaRtx(
  input: RunTemplateViaRtxInput,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  sourceTransport?: PublicSourceTransport,
  sourceDestinationValidator: PublicSourceDestinationValidator = assertPublicSnowballSourceDestination,
): Promise<RunTemplateViaRtxResult> {
  if (!isRtxEmbedded(env)) {
    return {
      success: false,
      error: "Agent workflows require the RealTimeX Local App",
      errorCode: "standalone",
      httpStatus: 400,
    };
  }

  // A run that waits is sent by `sendWaitingRuns` alone, however often its start is repeated.
  const known = input.existingRunId && !input.waited ? getWorkflowRun(input.existingRunId) : undefined;
  if (known && isWaitingRun(known)) {
    return describeWaitingRun(known, readWaitingRunRecord(known.config)!.behindRunId);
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

  const storedTemplateConfig = mergeRunConfig(template);
  const isContactNurture = isContactNurtureTemplateConfig(storedTemplateConfig);
  const isNetworkSnowball = isNetworkSnowballTemplateConfig(storedTemplateConfig);
  let mergedConfig = stripWorkflowTerminalLifecycle(
    mergeRunConfig(template, input.config),
  );
  mergedConfig = stripServerOwnedNetworkSnowballConfig(mergedConfig);
  // The approval gate is capability-derived and server-owned. A caller may select a target and
  // request approval, but it cannot submit a gate that widens the surface policy. Workflow kind
  // and writing composition are structural template declarations too: determine them from the
  // stored template and restore them after merging untrusted run overrides.
  delete mergedConfig[NURTURE_APPROVAL_GATE_CONFIG_KEY];
  // A goal-tactic dispatch's record of what a failed run must undo (#623) is server-owned too: only
  // the dispatch writes it, through its typed input, never through caller config.
  delete mergedConfig[GOAL_TACTIC_DISPATCH_CONFIG_KEY];
  // So is the id of the shared runbook in the run's brief (#733): written below, when the brief is.
  delete mergedConfig[CONTACT_RUNBOOK_CONFIG_KEY];
  // And the thread its report goes to (#553), which is checked below, or was when the run began to wait.
  delete mergedConfig[REPLY_THREAD_CONFIG_KEY];
  // Signals chooses the thread, and a run doesn't inherit another one's (#556). It is written below, once
  // the run has one: until then no report may go anywhere but to the thread that was checked.
  delete mergedConfig[RUN_THREAD_CONFIG_KEY];
  delete mergedConfig.rtxWorkspaceSlug;
  delete mergedConfig.rtxThreadSlug;
  // A record of waiting comes from Signals, too. A run that is sent now keeps its own, so that it can
  // wait again if Signals stops before the hand-off.
  delete mergedConfig[WAITING_RUN_CONFIG_KEY];
  const waitedRecord = input.waited && input.existingRunId
    ? readWaitingRunRecord(getWorkflowRun(input.existingRunId)?.config)
    : null;
  if (waitedRecord) mergedConfig[WAITING_RUN_CONFIG_KEY] = waitedRecord;
  const checkedReplyThread = waitedRecord ? readReplyThread(getWorkflowRun(input.existingRunId!)?.config) : null;
  if (checkedReplyThread) mergedConfig[REPLY_THREAD_CONFIG_KEY] = checkedReplyThread;
  // What this run was started with, and which run it continues (#850), are Signals' own records as well.
  mergedConfig = withoutContinuationRecords(mergedConfig);
  mergedConfig[STARTED_IN_CONFIG_KEY] = THIS_START;
  const continuedRunId = input.existingRunId
    ? readContinuedRunId(getWorkflowRun(input.existingRunId)?.config)
    : null;
  if (continuedRunId) mergedConfig[CONTINUES_CONFIG_KEY] = { runId: continuedRunId };
  if (canKindBeContinued(template, mergedConfig) && !input.systemPrompt && !input.freshThread) {
    mergedConfig[RUN_START_CONFIG_KEY] = { config: input.config ?? {} };
  }
  // The browser session a nurture run may use is the one Signals checks at dispatch (#645). The key
  // is reserved only for nurture: other templates' configs pass it through unchanged.
  if (isContactNurture) delete mergedConfig[CONTACT_NURTURE_BROWSER_TARGET_CONFIG_KEY];
  if (input.goalTacticDispatch) {
    mergedConfig[GOAL_TACTIC_DISPATCH_CONFIG_KEY] = input.goalTacticDispatch;
  }
  if (isContactNurture) {
    mergedConfig = {
      ...mergedConfig,
      [CONTACT_NURTURE_CONFIG_KEY]: storedTemplateConfig[CONTACT_NURTURE_CONFIG_KEY],
      [WRITING_INTENT_CONFIG_KEY]: storedTemplateConfig[WRITING_INTENT_CONFIG_KEY],
    };
  }
  if (!isNetworkSnowball) {
    delete mergedConfig[NETWORK_SNOWBALL_CONFIG_KEY];
  } else {
    const rawSourceSeed = typeof mergedConfig.seedValue === "string"
      ? mergedConfig.seedValue.trim()
      : "";
    mergedConfig = {
      ...mergedConfig,
      [NETWORK_SNOWBALL_CONFIG_KEY]: storedTemplateConfig[NETWORK_SNOWBALL_CONFIG_KEY],
    };
    mergedConfig = sanitizeNetworkSnowballConfigRecord(mergedConfig);
    const snowball = readNetworkSnowballConfig(mergedConfig);
    if (snowball.seedType === "source_url" && rawSourceSeed && !snowball.seedValue) {
      return {
        success: false,
        error: "Network Snowball requires a public HTTPS source link without credentials or a custom port.",
        errorCode: "invalid_source_url",
        httpStatus: 422,
      };
    }
    if (snowball.seedType === "source_url" && snowball.seedValue) {
      try {
        await sourceDestinationValidator(snowball.seedValue);
      } catch {
        return {
          success: false,
          error: "Network Snowball source links must resolve to a public HTTPS destination.",
          errorCode: "invalid_source_url",
          httpStatus: 422,
        };
      }
    }
  }
  const actingTarget = typeof mergedConfig.targetId === "string" && mergedConfig.targetId.trim()
    ? getPlatformTargetById(mergedConfig.targetId.trim())
    : undefined;
  if (isContactNurture) {
    const approvalGate = resolveNurtureApprovalGate(actingTarget?.platform ?? null);
    if (approvalGate.mode === "locked_explicit" && mergedConfig.requireApproval === false) {
      return {
        success: false,
        error:
          "Approval is locked on because every selected nurture surface is assist-only and requires explicit operator review.",
        errorCode: "approval_gate_locked",
        httpStatus: 422,
        details: { reason: approvalGate.reason, approvalGate },
      };
    }
    mergedConfig = {
      ...mergedConfig,
      [NURTURE_APPROVAL_GATE_CONFIG_KEY]: approvalGate,
    };
  }
  if (actingTarget) {
    mergedConfig = {
      ...mergedConfig,
      targetPlatform: actingTarget.platform,
      targetName: actingTarget.name,
      targetHandle: actingTarget.handle,
    };
  }
  // The account objective (#549) is normalized here, before any run row exists, so an invalid one
  // is a refusal rather than a failed run. Every composed run carries one: the run override wins
  // over a template default, and with neither the run is stamped relationship-only by default. The
  // server computes the snapshot, mentions, limitations, id and hash; nothing a caller sends for
  // those survives.
  if (readWritingIntentComposition(mergedConfig)) {
    const fromRun = input.config?.[ACCOUNT_OBJECTIVE_CONFIG_KEY];
    const fromTemplate = storedTemplateConfig[ACCOUNT_OBJECTIVE_CONFIG_KEY];
    const normalized = await normalizeAccountObjective({
      raw: fromRun ?? fromTemplate,
      source: fromRun !== undefined && fromRun !== null ? "run_config" : "template_config",
      resolveWorkspace: () => resolvePersonalityWorkspace(env, fetchImpl),
    });
    if (!normalized.ok) {
      return {
        success: false,
        error: normalized.message,
        errorCode: "invalid_account_objective",
        httpStatus: 422,
        details: { reason: normalized.reason, ...normalized.details },
      };
    }
    mergedConfig = { ...mergedConfig, [ACCOUNT_OBJECTIVE_CONFIG_KEY]: normalized.objective };
  } else {
    delete mergedConfig[ACCOUNT_OBJECTIVE_CONFIG_KEY];
  }
  const workflowType = TEMPLATE_TO_WORKFLOW_TYPE[template.templateType] ?? "agent";
  const now = Math.floor(Date.now() / 1000);

  let run: WorkflowRun;
  if (input.existingRunId) {
    const existing = getWorkflowRun(input.existingRunId);
    if (existing) {
      updateWorkflowRun(existing.id, {
        status: "running",
        startedAt: now,
        config: JSON.stringify({
          ...mergedConfig,
          templateName: template.name,
          templateCategory: template.templateType,
        }),
      });
      run = getWorkflowRun(existing.id)!;
    } else {
      run = createWorkflowRun({
        templateId: template.id,
        workflowType,
        status: "running",
        config: JSON.stringify({
          ...mergedConfig,
          templateName: template.name,
          templateCategory: template.templateType,
        }),
        trigger: "template",
        startedAt: now,
      });
    }
  } else {
    run = createWorkflowRun({
      templateId: template.id,
      workflowType,
      status: "running",
      config: JSON.stringify({
        ...mergedConfig,
        templateName: template.name,
        templateCategory: template.templateType,
      }),
      trigger: "template",
      startedAt: now,
    });
  }

  const signalsBaseUrl = input.signalsBaseUrl ?? resolveSignalsBaseUrlFromEnv(env);
  const health = await verifySignalsHealth(signalsBaseUrl, fetchImpl);
  if (!health.ok) {
    updateWorkflowRun(run.id, {
      status: "failed",
      completedAt: now,
      errors: JSON.stringify([health.error]),
      errorItems: 1,
    });
    createWorkflowStep({
      workflowRunId: run.id,
      stepIndex: nextStepIndex(run.id),
      stepType: "error",
      status: "failed",
      tool: "signals_health_preflight",
      error: health.error,
      durationMs: 0,
    });
    return {
      success: false,
      error: health.error,
      errorCode: "signals_not_running",
      httpStatus: 503,
      workflowRunId: run.id,
    };
  }

  let preparedLeaseId: string | null = null;
  let preparedLeaseOwner: "contact_research" | "network_snowball" | null = null;
  let dispatchAccepted = false;
  let writingScopeMinted = false;
  let snowballIdentityScopeMinted = false;
  let sourcePreparation: SnowballSourcePreparation | null = null;
  let threadLivenessFailure: Extract<TemplateThreadLiveness, { alive: false }> | null = null;
  let hasThread = false;
  let hasReadSource = false;

  /**
   * Drop the composed dispatch's capability when the dispatch never happened.
   *
   * The plaintext token is already sitting in the brief file on disk by the time a send can be
   * rejected, so leaving the hash on the run row would let anyone who can read that file mint a
   * scope for a dispatch that does not exist. Only called while `dispatchAccepted` is false: an
   * agent that *was* accepted keeps its capability even if later bookkeeping fails.
   */
  function revokeWritingScopeIfUnaccepted(): string {
    if (!writingScopeMinted || dispatchAccepted) return "";
    try {
      const current = parseObject(getWorkflowRun(run.id)?.config);
      delete current[WRITING_SCOPE_TOKEN_CONFIG_KEY];
      updateWorkflowRun(run.id, { config: JSON.stringify(current) });
      writingScopeMinted = false;
      return "";
    } catch (error) {
      return ` Writing scope revocation failed: ${error instanceof Error ? error.message : "unknown error"}`;
    }
  }
  function revokeSnowballIdentityScopeIfUnaccepted(): string {
    if (!snowballIdentityScopeMinted || dispatchAccepted) return "";
    try {
      const current = parseObject(getWorkflowRun(run.id)?.config);
      delete current[SNOWBALL_IDENTITY_SCOPE_TOKEN_CONFIG_KEY];
      updateWorkflowRun(run.id, { config: JSON.stringify(current) });
      snowballIdentityScopeMinted = false;
      return "";
    } catch (error) {
      return ` Snowball identity scope revocation failed: ${error instanceof Error ? error.message : "unknown error"}`;
    }
  }
  /** The lease is the launcher's. The browser session is the user's connection, so it stays (#388). */
  const releaseLauncherOwnedResources = async () => {
    if (!preparedLeaseId) return null;
    const leaseId = preparedLeaseId;
    const owner = preparedLeaseOwner;
    preparedLeaseId = null;
    preparedLeaseOwner = null;
    if (owner === "network_snowball") return releaseNetworkSnowballTargetForRun(run.id);
    await giveBackResearchTab(run.id, env, fetchImpl);
    return releaseContactWebResearchTarget(leaseId);
  };

  /**
   * For a run that has waited and can't have its browser: it goes on waiting if somebody uses that (#948).
   * Nothing was sent, and the run holds neither a lease nor a token yet. Another try would read the source
   * of a snowball a second time, out of the same budget, so after that the run doesn't go back.
   */
  const waitForBrowser = async (reason: string) => {
    if (!waitedRecord || preparedLeaseId || hasReadSource) return null;
    if (reason !== "SESSION_LEASE_HELD" && !(await isBrowserInUse(run.id, mergedConfig, env, fetchImpl))) return null;
    const held = putWaitingRunBack(run.id);
    return held && describeWaitingRun(held, waitedRecord.behindRunId);
  };

  try {
    const workspaceSlug = await ensureRtxWorkspace(
      getSignalsRtxWorkspaceSlug(env),
      "Signals",
      env,
      withCallTimeout(fetchImpl)
    );
    const eventReportKey =
      !input.cannotWait && !waitedRecord && mayStoreGuestReport(mergedConfig) ? mintEventReportKey() : null;
    const threadName = resolveTemplateThreadName(template);
    // Before the run may have to wait: one that ends while it waits reports there, too.
    const reply = checkedReplyThread
      ? { thread: checkedReplyThread, choice: { reportGoesTo: "reply_thread" as const } }
      : isContactNurture || input.replyThread
        ? await resolveReplyThread(input.replyThread, workspaceSlug, env, fetchImpl)
        : null;
    if (reply?.thread && !checkedReplyThread) {
      mergedConfig[REPLY_THREAD_CONFIG_KEY] = reply.thread;
      updateWorkflowRun(run.id, {
        config: JSON.stringify({ ...parseObject(getWorkflowRun(run.id)?.config), [REPLY_THREAD_CONFIG_KEY]: reply.thread }),
      });
    }
    const thread: (Omit<RunThread, "record"> & { record?: RunThreadRecord }) | RunHasToWait = input.freshThread
      ? await getOrCreateTemplateThread(
          {
            template,
            workspaceSlug,
            threadName,
            freshThread: true,
            freshThreadName: buildSeparateThreadName(threadName, mergedConfig),
          },
          env,
          fetchImpl,
        )
      : await takeRunThread(
          {
            template,
            workspaceSlug,
            threadName,
            runId: run.id,
            waiting: input.cannotWait
              ? null
              : {
                  since: input.waited?.since ?? Date.now(),
                  // A thread that wasn't used isn't looked up again: the caller is told now.
                  start: waitedRecord?.start ??
                    readWaitingRunStart({ ...input, replyThread: reply?.thread ?? undefined }, eventReportKey?.capabilityHash),
                },
            inspect: input.waited?.inspect,
          },
          env,
          fetchImpl,
        );
    // Before any lease, token or brief: they are made when the run is sent.
    if ("behindRunId" in thread) {
      return {
        ...describeWaitingRun(getWorkflowRun(run.id) ?? run, thread.behindRunId),
        ...(reply ? { replyThread: reply.choice } : {}),
        ...(eventReportKey ? { eventReportCapability: { token: eventReportKey.capability } } : {}),
      };
    }
    hasThread = true;
    if (thread.unsure && waitedRecord) {
      mergedConfig[WAITING_RUN_CONFIG_KEY] = { ...waitedRecord, sentUnsure: true };
    }
    if (thread.record) mergedConfig[RUN_THREAD_CONFIG_KEY] = thread.record;
    if (thread.replaced) {
      const { liveness, staleThreadSlug } = thread.replaced;
      threadLivenessFailure = liveness;
      createWorkflowStep({
        workflowRunId: run.id,
        stepIndex: nextStepIndex(run.id),
        stepType: "tool_call",
        status: "completed",
        tool: "rtx_thread_liveness",
        output: JSON.stringify({
          alive: false,
          reason: liveness.reason,
          previousRunId: liveness.previousRunId,
          previousErrorCode: liveness.previousErrorCode,
          staleThreadSlug,
          threadSlug: thread.threadSlug,
          threadResolution: thread.resolution,
        }),
        durationMs: 0,
      });
    }
    const { threadSlug, resolution: threadResolution } = thread;

    let runtimeConfig = { ...mergedConfig };
    // Persist the server-resolved owner before event ingestion. RealTimeX may reuse an
    // existing workspace under a slug other than the configured preference, and the
    // protected event report must remain bound to that authoritative owner even when a
    // later platform-target preflight or terminal dispatch fails.
    updateWorkflowRun(run.id, {
      config: buildStoredRunConfig(template, runtimeConfig, {
        workspaceSlug,
        threadSlug,
      }),
    });
    let snowballTarget: NetworkSnowballPreparedTarget | undefined;
    let snowballBrowserFallback: NetworkSnowballBrowserFallback | null = null;
    // #756: read the source before the signed-in browser is prepared and leased, so a post that can't
    // be read never takes it.
    if (isNetworkSnowballTemplateConfig(runtimeConfig)) {
      const snowball = readNetworkSnowballConfig(runtimeConfig);
      if (snowball.seedType === "source_url" && snowball.seedValue) {
        hasReadSource = true;
        let unreadableSource: UnreadableSnowballSource | null = null;
        try {
          sourcePreparation = await prepareNetworkSnowballSource({
            runId: run.id,
            ownerWorkspace: workspaceSlug,
            seedUrl: snowball.seedValue,
            traversal: snowball.eventTraversal,
            participantAccess: snowball.participantAccess,
            writeGraphEdges: snowball.autoLinkGraphEdges && !snowball.requireApproval,
            eventReportKeyHash: waitedRecord?.start.eventReportKeyHash,
            fetchImpl,
            transport: sourceTransport,
            env,
          });
          unreadableSource = sourcePreparation?.unreadable ?? null;
          if (sourcePreparation && !unreadableSource) {
            runtimeConfig = {
              ...runtimeConfig,
              [SNOWBALL_RESOLVED_SOURCE_CONFIG_KEY]: sourcePreparation.resolvedSource,
              [SNOWBALL_SOURCE_ACCESS_CONFIG_KEY]: sourcePreparation.accessPlan,
              participantAccess: sourcePreparation.accessPlan.signedInSupported
                ? snowball.participantAccess
                : { enabled: false },
            };
            updateWorkflowRun(run.id, {
              config: buildStoredRunConfig(template, runtimeConfig, { workspaceSlug, threadSlug }),
              ...(sourcePreparation.partial
                ? {
                    result: JSON.stringify({
                      ...parseObject(getWorkflowRun(run.id)?.result),
                      partial: true,
                    }),
                  }
                : {}),
            });
            createWorkflowStep({
              workflowRunId: run.id,
              stepIndex: nextStepIndex(run.id),
              stepType: "tool_call",
              status: sourcePreparation.errors.length > 0 ? "failed" : "completed",
              tool: "snowball_source_ingest",
              output: JSON.stringify({
                resolvedSource: sourcePreparation.resolvedSource,
                accessPlan: sourcePreparation.accessPlan,
                contentItemIds: sourcePreparation.contentItemIds,
                partial: sourcePreparation.partial,
                errors: sourcePreparation.errors,
              }),
              // The page of the run shows a step's error in place of its output, so the link goes with it.
              ...(sourcePreparation.publicSource === null && sourcePreparation.errors.length > 0
                ? { url: sourcePreparation.resolvedSource.canonicalUrl, error: sourcePreparation.errors.join(" ") }
                : {}),
              durationMs: 0,
            });
            if (sourcePreparation.accessPlan.reason) {
              createWorkflowStep({
                workflowRunId: run.id,
                stepIndex: nextStepIndex(run.id),
                stepType: "tool_call",
                status: "completed",
                tool: "snowball_source_access_preflight",
                output: JSON.stringify(sourcePreparation.accessPlan),
                durationMs: 0,
              });
            }
          }
        } catch {
          if (!sourcePreparation && isXPostSource(resolveSnowballSourceUrl(snowball.seedValue))) {
            unreadableSource = X_POST_READ_FAILED;
          } else {
            createWorkflowStep({
              workflowRunId: run.id,
              stepIndex: nextStepIndex(run.id),
              stepType: "error",
              status: "failed",
              tool: "snowball_source_ingest",
              error: "Source extraction failed",
              durationMs: 0,
            });
          }
        }
        // #756: without the post's text the agent has nothing to work with. End the run here,
        // before any lease, scope, brief or hand-off exists.
        if (unreadableSource) {
          const message = `${unreadableSource.message} No agent was started.`;
          const details = { reason: unreadableSource.reason, sourceUrl: snowball.seedValue };
          updateWorkflowRun(run.id, {
            status: "failed",
            completedAt: Math.floor(Date.now() / 1000),
            errors: JSON.stringify([message]),
            errorItems: 1,
            result: JSON.stringify({
              ...parseObject(getWorkflowRun(run.id)?.result),
              message,
              errorCode: X_POST_UNREADABLE_CODE,
              blocked: unreadableSource.reason,
            }),
          });
          createWorkflowStep({
            workflowRunId: run.id,
            stepIndex: nextStepIndex(run.id),
            stepType: "error",
            status: "failed",
            tool: "snowball_source_ingest",
            error: message,
            output: JSON.stringify({ code: X_POST_UNREADABLE_CODE, ...details }),
            durationMs: 0,
          });
          return {
            success: false,
            error: message,
            errorCode: X_POST_UNREADABLE_CODE,
            httpStatus: 409,
            workflowRunId: run.id,
            details,
          };
        }
      }
    }
    if (isNetworkSnowballTemplateConfig(runtimeConfig)) {
      const snowball = readNetworkSnowballConfig(runtimeConfig);
      const prepared = await prepareNetworkSnowballTarget(
        { config: runtimeConfig, workflowRunId: run.id },
        env,
        fetchImpl,
      );
      const targetFailure = !prepared.ok
        ? {
            code: prepared.error.code,
            message: prepared.error.message,
            details: prepared.error.details,
          }
        : null;
      const waiting = targetFailure && (await waitForBrowser(targetFailure.code));
      if (waiting) return waiting;
      if (targetFailure) {
        updateWorkflowRun(run.id, {
          errors: JSON.stringify([targetFailure.message]),
          errorItems: 1,
        });
        createWorkflowStep({
          workflowRunId: run.id,
          stepIndex: nextStepIndex(run.id),
          stepType: "error",
          status: "failed",
          tool: "snowball_browser_target_preflight",
          error: targetFailure.message,
          output: JSON.stringify({
            code: targetFailure.code,
            ...(targetFailure.details ?? {}),
          }),
          durationMs: 0,
        });
      } else if (prepared.ok) {
        snowballTarget = prepared.target;
        preparedLeaseId = snowballTarget.leaseId;
        preparedLeaseOwner = "network_snowball";
        runtimeConfig = {
          ...runtimeConfig,
          [SNOWBALL_BROWSER_TARGET_CONFIG_KEY]: snowballTarget,
        };
        updateWorkflowRun(run.id, {
          config: buildStoredRunConfig(template, runtimeConfig, {
            workspaceSlug,
            threadSlug,
          }),
        });
      }
      const fallbackMessages = [targetFailure?.message].filter((message): message is string => Boolean(message));
      const fallbackCode = targetFailure?.code;
      if (fallbackMessages.length > 0 && fallbackCode) {
        snowballBrowserFallback = {
          code: fallbackCode,
          message: fallbackMessages.join(" "),
        };
        updateWorkflowRun(run.id, {
          result: JSON.stringify({
            ...parseObject(getWorkflowRun(run.id)?.result),
            partial: true,
            browserFallback: snowballBrowserFallback,
          }),
        });
      }
    }
    // #645: a nurture run browses only in the signed-in `signals-publish` session. Check it once,
    // before any scope is minted, brief written or hand-off sent, and fail the run with a clear
    // "no signed-in session" result instead of letting the agent open a new, signed-out browser.
    if (isContactNurture) {
      const browser = await verifyContactNurtureBrowserTarget(
        { config: runtimeConfig, workflowRunId: run.id },
        env,
        fetchImpl,
      );
      const waiting = browser.ok ? null : await waitForBrowser(browser.error.reason);
      if (waiting) return waiting;
      if (!browser.ok) {
        const completedAt = Math.floor(Date.now() / 1000);
        updateWorkflowRun(run.id, {
          status: "failed",
          completedAt,
          errors: JSON.stringify([browser.error.message]),
          errorItems: 1,
          result: JSON.stringify({
            ...parseObject(getWorkflowRun(run.id)?.result),
            message: browser.error.message,
            errorCode: browser.error.code,
            blocked: browser.error.reason,
          }),
        });
        createWorkflowStep({
          workflowRunId: run.id,
          stepIndex: nextStepIndex(run.id),
          stepType: "error",
          status: "failed",
          tool: "platform_target_preflight",
          error: browser.error.message,
          output: JSON.stringify({
            code: browser.error.code,
            reason: browser.error.reason,
            platform: browser.error.platform,
            sessionName: browser.error.sessionName,
          }),
          durationMs: 0,
        });
        return {
          success: false,
          error: browser.error.message,
          errorCode: browser.error.code,
          httpStatus: 409,
          workflowRunId: run.id,
          details: {
            reason: browser.error.reason,
            platform: browser.error.platform,
            sessionName: browser.error.sessionName,
            settingsPath: CONTACT_NURTURE_BROWSER_SETTINGS_PATH,
            settingsTab: "Platform connections",
          },
        };
      }
      runtimeConfig = {
        ...runtimeConfig,
        [CONTACT_NURTURE_BROWSER_TARGET_CONFIG_KEY]: browser.target,
      };
      updateWorkflowRun(run.id, {
        config: buildStoredRunConfig(template, runtimeConfig, { workspaceSlug, threadSlug }),
      });
    }
    // Mint the composed dispatch's capability here, where the server still owns the whole context.
    // Only the hash is persisted (under a `_` key, so `stripInternalConfigKeys` keeps it out of the
    // brief's config block); the plaintext goes to this run's brief and nowhere else.
    const writingScope = readWritingIntentComposition(mergedConfig)
      ? mintWritingScopeToken(run.id)
      : null;
    if (writingScope) {
      runtimeConfig = {
        ...runtimeConfig,
        [WRITING_SCOPE_TOKEN_CONFIG_KEY]: writingScope.tokenHash,
      };
      // Persist before the plaintext leaves the server. Handing an agent a capability whose hash is
      // not yet stored would leave an accepted dispatch holding a token that verifies against
      // nothing — permanently, if the process dies before the post-dispatch config write below.
      // The objective goes in the same write as the token hash, so a run can never hold a token
      // whose scope would stamp an objective the row does not have (#549).
      updateWorkflowRun(run.id, {
        config: JSON.stringify({
          ...parseObject(getWorkflowRun(run.id)?.config),
          [WRITING_SCOPE_TOKEN_CONFIG_KEY]: writingScope.tokenHash,
          [ACCOUNT_OBJECTIVE_CONFIG_KEY]: mergedConfig[ACCOUNT_OBJECTIVE_CONFIG_KEY],
        }),
      });
      writingScopeMinted = true;
    }
    // Resolve the acting profile once, and hand the row to the brief rather than letting the brief
    // re-derive a platform from loose config keys.
    if (actingTarget && !mergedConfig.targetPlatform) {
      runtimeConfig = {
        ...runtimeConfig,
        targetPlatform: actingTarget.platform,
        targetName: actingTarget.name || actingTarget.handle,
        targetHandle: actingTarget.handle,
      };
    }

    let researchTarget: ContactWebResearchPreparedTarget | undefined;
    if (isContactWebResearchTemplateConfig(runtimeConfig)) {
      const prepared = await prepareContactWebResearchTarget(
        { config: runtimeConfig, workflowRunId: run.id },
        env,
        fetchImpl,
      );
      const waiting = prepared.ok ? null : await waitForBrowser(prepared.error.code);
      if (waiting) return waiting;
      if (!prepared.ok) {
        const completedAt = Math.floor(Date.now() / 1000);
        updateWorkflowRun(run.id, {
          status: "failed",
          completedAt,
          errors: JSON.stringify([prepared.error.message]),
          errorItems: 1,
          result: JSON.stringify({
            ...parseObject(getWorkflowRun(run.id)?.result),
            message: prepared.error.message,
            partial: true,
            blocked: prepared.error.code,
          }),
        });
        createWorkflowStep({
          workflowRunId: run.id,
          stepIndex: nextStepIndex(run.id),
          stepType: "error",
          status: "failed",
          tool: "platform_target_preflight",
          error: prepared.error.message,
          output: JSON.stringify({
            code: prepared.error.code,
            ...(prepared.error.details ?? {}),
          }),
          durationMs: 0,
        });
        return {
          success: false,
          error: prepared.error.message,
          errorCode: "research_target_unavailable",
          httpStatus: 409,
          workflowRunId: run.id,
          details: {
            reason: prepared.error.code,
            ...(prepared.error.details ?? {}),
            settingsPath: CONTACT_WEB_RESEARCH_SETTINGS_PATH,
            settingsTab: "Platform connections",
          },
        };
      }
      researchTarget = prepared.target;
      preparedLeaseId = researchTarget.leaseId;
      preparedLeaseOwner = "contact_research";
      runtimeConfig = { ...runtimeConfig, researchTarget };
      updateWorkflowRun(run.id, {
        config: buildStoredRunConfig(template, runtimeConfig, {
          workspaceSlug,
          threadSlug,
        }),
      });
    }

    const snowballIdentityScope = snowballTarget
      ? mintSnowballIdentityScopeToken(run.id)
      : null;
    if (snowballIdentityScope) {
      runtimeConfig = {
        ...runtimeConfig,
        [SNOWBALL_IDENTITY_SCOPE_TOKEN_CONFIG_KEY]: snowballIdentityScope.tokenHash,
      };
      updateWorkflowRun(run.id, {
        config: JSON.stringify({
          ...parseObject(getWorkflowRun(run.id)?.config),
          [SNOWBALL_IDENTITY_SCOPE_TOKEN_CONFIG_KEY]: snowballIdentityScope.tokenHash,
        }),
      });
      snowballIdentityScopeMinted = true;
    }

    let contactWebResearchContext: ContactWebResearchBriefContext | undefined;
    if (researchTarget && typeof runtimeConfig.contactId === "string") {
      // Shared details only, also for the search query.
      const contact = getContactById(runtimeConfig.contactId, { sharedOnly: true });
      const arpp = loadAndProjectContactToArpp(runtimeConfig.contactId, {
        visibility: "internal",
        sharedOnly: true,
      });
      if (contact && arpp) {
        contactWebResearchContext = {
          contact,
          arppMissing: getContactWebResearchArppMissing(arpp),
          employer: readContactWebResearchEmployer(contact.id),
          isMailboxCheckOn: resolveEmailVerificationSettings().smtpProbeEnabled.effectiveValue,
          researchTarget,
        };
      }
    }
    if (researchTarget && !contactWebResearchContext) {
      throw new Error("Contact research context is unavailable");
    }

    const dispatchConfig = runtimeConfig;
    const composeBrief = (contactRunbook: ContactRunbookView | null) => buildAgentWorkflowBrief({
      contactRunbook,
      continuedRunSection: buildContinuedRunSection(template.name, getWorkflowRun(run.id)?.config),
      template,
      workflowRunId: run.id,
      config: dispatchConfig,
      signalsBaseUrl,
      systemPromptOverride: input.systemPrompt,
      contactWebResearchContext,
      writingScopeToken: writingScope?.token,
      snowballIdentityScopeToken: snowballIdentityScope?.token,
      snowballBrowserTarget: snowballTarget,
      snowballBrowserFallback,
      sourcePreparation,
      platformTarget: actingTarget
        ? {
            id: actingTarget.id,
            platform: actingTarget.platform,
            name: actingTarget.name ?? "",
            handle: actingTarget.handle,
          }
        : null,
    });

    const readRunbook = () =>
      input.contactRunbook ? readContactRunbookForRun(input.contactRunbook) : null;
    let runbookHandOff = readRunbook();
    const writeBrief = async () => {
      const written = await writeRtxWorkspaceBriefFile(
        workspaceSlug,
        workflowRunBriefRelativePath(run.id),
        composeBrief(runbookHandOff?.runbook ?? null),
        env,
      );
      if (!written.success) throw new Error(written.error);
      return written;
    };
    const briefWrite = await writeBrief();
    // #733: this message can wait for other runs in the shared thread, and the CRM can change
    // meanwhile. The agent reads the file, so the file must hold the runbook only if it still holds
    // when the message goes out. The loop ends with a check that nothing awaits after.
    const settleRunbook = async () => {
      for (;;) {
        const writtenId = runbookHandOff?.runbook?.id;
        runbookHandOff = readRunbook();
        if (runbookHandOff?.runbook?.id === writtenId) break;
        // react-doctor-disable-next-line react-doctor/async-await-in-loop -- each round looks for a runbook that changed during the write before it
        await writeBrief();
      }
      // Null for a private runbook: a run's config is returned by the API.
      const runbookId = runbookHandOff?.use.used ? runbookHandOff.use.id : null;
      if (!runbookId) return;
      runtimeConfig = { ...runtimeConfig, [CONTACT_RUNBOOK_CONFIG_KEY]: runbookId };
      updateWorkflowRun(run.id, {
        config: JSON.stringify({
          ...parseObject(getWorkflowRun(run.id)?.config),
          [CONTACT_RUNBOOK_CONFIG_KEY]: runbookId,
        }),
      });
    };

    // Read again: another run of the template may have been counted since this one began.
    const countRuns = () => getTemplate(template.id)?.totalRuns ?? template.totalRuns;
    const routingMessage = buildWorkflowRunBriefRoutingMessage({
      templateName: template.name,
      runId: run.id,
      runNumber: countRuns() + 1,
      scope: describeRunScope(runtimeConfig),
      runPage: `${signalsBaseUrl.replace(/\/+$/, "")}/dashboard/workflows/${run.id}`,
      absolutePath: briefWrite.absolutePath,
    });
    const dispatchLifecycle = beginWorkflowTerminalDispatch(
      getWorkflowRun(run.id)?.config,
      {
        runId: run.id,
        workspaceSlug,
        threadSlug,
        briefPath: briefWrite.absolutePath,
        message: routingMessage,
      },
    );
    updateWorkflowRun(run.id, {
      config: writeWorkflowTerminalLifecycle(
        getWorkflowRun(run.id)?.config,
        dispatchLifecycle,
      ),
    });

    let isHeldBack = false;
    const launch = await dispatchTerminalAgentViaSendMessage(
      {
        workspaceSlug,
        threadSlug,
        message: routingMessage,
        reason: `Run agent workflow template ${template.name} (${template.id})`,
        beforeSend: async () => {
          if (input.contactRunbook) await settleRunbook();
          // The message can wait for its turn, and a person can cancel the run meanwhile.
          isHeldBack = getWorkflowRun(run.id)?.status !== "running";
          if (isHeldBack) throw new Error(ENDED_BEFORE_HAND_OVER);
        },
      },
      env,
      fetchImpl
    );

    // #581: RTX could not confirm the handoff, but the terminal may well have it (a cold-starting
    // thread can hold the turn at `capturing` for a while and still run it). For Contact Web
    // Research, failing the run here sent callers to re-POST while the agent was already working,
    // and stopped the browser session and released the research lease under it. Keep the run live
    // instead: the dispatch-liveness watchdog (#572) fails it as `dispatch_lost` if nothing is
    // heard within its window, and a completion from the agent settles it normally.
    //
    // A run holding a writing or Snowball identity scope (Contact Relationship Nurture and other
    // composed writing runs, Network Snowball) is kept live the same way, with its scope valid
    // until the watchdog settles the run: 15 minutes without a heartbeat while the terminal is
    // idle, or up to the 4-hour terminal-run timeout while RealTimeX stays unreachable or a
    // terminal in the run's thread stays busy (no session is known for an uncertain dispatch, so
    // the watchdog asks about the thread). When a watchdog fails it, both scopes are revoked (the
    // scope-hold marker below tells it to). Templates without a scope keep failing fast below.
    const holdsScope = writingScopeMinted || snowballIdentityScopeMinted;
    if (
      !launch.success &&
      launch.dispatchState === "uncertain" &&
      (isContactWebResearchTemplateConfig(runtimeConfig) || holdsScope)
    ) {
      // From here the agent may own the run's resources; a bookkeeping failure must not take
      // them away (see the catch block).
      dispatchAccepted = true;
      const uncertainLifecycle = settleWorkflowTerminalDispatch(
        readWorkflowTerminalLifecycle(getWorkflowRun(run.id)?.config) ??
          dispatchLifecycle,
        { state: "uncertain", error: launch.error },
      );
      const currentConfig = parseObject(getWorkflowRun(run.id)?.config);
      const updatedRun = updateWorkflowRun(run.id, {
        config: writeWorkflowTerminalLifecycle(
          JSON.stringify(
            holdsScope
              ? { ...currentConfig, [UNCERTAIN_DISPATCH_SCOPE_HOLD_CONFIG_KEY]: true }
              : currentConfig,
          ),
          uncertainLifecycle,
        ),
      });
      createWorkflowStep({
        workflowRunId: run.id,
        stepIndex: nextStepIndex(run.id),
        stepType: "tool_call",
        status: "pending",
        tool: "rtx_terminal_agent",
        input: JSON.stringify({ templateId: template.id, threadSlug }),
        output: JSON.stringify({
          dispatchState: "uncertain",
          threadResolution,
          threadName: thread.threadName,
          ...(launch.httpStatus !== undefined ? { rtxHttpStatus: launch.httpStatus } : {}),
          rtxError: launch.error,
        }),
        durationMs: 0,
      });
      updateTemplate(template.id, {
        totalRuns: countRuns() + 1,
        lastRunAt: now,
      });
      return {
        success: true,
        workflowRunId: run.id,
        workspaceSlug,
        threadSlug,
        threadPath: `/workspace/${workspaceSlug}/t/${threadSlug}`,
        threadResolution,
        workflowRun: withoutWaitingStart(updatedRun ?? run),
        dispatchState: "uncertain",
        dispatchMessage: UNCERTAIN_DISPATCH_MESSAGE,
        ...(runbookHandOff ? { contactRunbook: runbookHandOff.use } : {}),
        ...(reply ? { replyThread: reply.choice } : {}),
        ...(sourcePreparation?.eventReportCapability
          ? { eventReportCapability: sourcePreparation.eventReportCapability }
          : {}),
      };
    }

    if (!launch.success) {
      let errorMessage = launch.error;
      try {
        await releaseLauncherOwnedResources();
      } catch (error) {
        errorMessage += ` Resource cleanup failed: ${error instanceof Error ? error.message : "unknown error"}`;
      }
      errorMessage += revokeWritingScopeIfUnaccepted();
      errorMessage += revokeSnowballIdentityScopeIfUnaccepted();
      // RTX answered the workspace and thread calls a moment ago, so it is up: a dispatch failure
      // here is a launch failure, not "RealTimeX unavailable" (#572). Only a 404 from the runtime
      // sessions surface (old host, or the permission not granted) still means unavailable.
      const errorCode =
        launch.errorCode === "rtx_unavailable" && launch.httpStatus !== 404
          ? "launch_failed"
          : launch.errorCode;
      const settledLifecycle = settleWorkflowTerminalDispatch(
        readWorkflowTerminalLifecycle(getWorkflowRun(run.id)?.config) ??
          dispatchLifecycle,
        {
          state:
            launch.dispatchState === "uncertain" ? "uncertain" : "failed",
          error: errorMessage,
          isHeldBack,
        },
      );
      const settledConfig = writeWorkflowTerminalLifecycle(
        getWorkflowRun(run.id)?.config,
        settledLifecycle,
      );
      const ended = updateWorkflowRun(run.id, {
        status: "failed",
        completedAt: now,
        errors: JSON.stringify([errorMessage]),
        errorItems: 1,
        result: JSON.stringify({
          ...parseObject(getWorkflowRun(run.id)?.result),
          message: errorMessage,
          errorCode,
          ...(errorCode !== launch.errorCode ? { rtxErrorCode: launch.errorCode } : {}),
        }),
        config: settledConfig,
      });
      // A run that was cancelled meanwhile stays cancelled, and its hand-over is settled all the same.
      if (ended && ended.config !== settledConfig) {
        updateWorkflowRun(run.id, {
          config: settledConfig,
          ...(isHeldBack && wasCancelledAtWork(ended) ? { errors: JSON.stringify([ENDED_BEFORE_HAND_OVER]) } : {}),
        });
      }
      if (launch.dispatchState === "uncertain") {
        requestWorkflowTerminalCleanup(
          run.id,
          UNCERTAIN_DISPATCH_CLEANUP_REASON,
          env,
          fetchImpl,
        );
      }
      createWorkflowStep({
        workflowRunId: run.id,
        stepIndex: nextStepIndex(run.id),
        stepType: "error",
        status: "failed",
        tool: "rtx_terminal_agent",
        error: errorMessage,
        durationMs: 0,
      });

      const httpStatus =
        errorCode === "permission_required"
          ? 403
          : errorCode === "standalone"
            ? 400
            : errorCode === "terminal_dispatch_required"
              ? 409
            : errorCode === "launch_failed"
              ? 502
              : 503;

      return {
        success: false,
        error: errorMessage,
        errorCode,
        httpStatus,
        workflowRunId: run.id,
        details: {
          dispatchState: launch.dispatchState === "uncertain" ? "uncertain" : "failed",
          ...(errorCode !== launch.errorCode ? { rtxErrorCode: launch.errorCode } : {}),
          ...(launch.httpStatus !== undefined ? { rtxHttpStatus: launch.httpStatus } : {}),
          ...(threadLivenessFailure
            ? {
                previousDispatch: {
                  workflowRunId: threadLivenessFailure.previousRunId,
                  errorCode: threadLivenessFailure.previousErrorCode,
                  reason: threadLivenessFailure.reason,
                },
              }
            : {}),
        },
        ...(sourcePreparation?.eventReportCapability
          ? { eventReportCapability: sourcePreparation.eventReportCapability }
          : {}),
      };
    }
    dispatchAccepted = true;

    const resolvedWorkspace = launch.descriptor.linkage?.workspaceSlug ?? workspaceSlug;
    const resolvedThread = launch.descriptor.linkage?.threadSlug ?? threadSlug;

    recordWritingLaunchRun({
      config: mergedConfig,
      workflowRunId: run.id,
      startedAt: now,
      rtxThreadSlug: resolvedThread,
    });

    // The agent may have reported already. Then its tab is given back, and the run must not name it again.
    if (researchTarget) {
      runtimeConfig = { ...runtimeConfig, researchTarget: parseObject(getWorkflowRun(run.id)?.config).researchTarget };
    }
    const acceptedLifecycle = settleWorkflowTerminalDispatch(
      readWorkflowTerminalLifecycle(getWorkflowRun(run.id)?.config) ??
        dispatchLifecycle,
      { state: "accepted", descriptor: launch.descriptor },
    );
    const updatedRun = updateWorkflowRun(run.id, {
      config: writeWorkflowTerminalLifecycle(
        buildStoredRunConfig(template, runtimeConfig, {
          workspaceSlug: resolvedWorkspace,
          threadSlug: resolvedThread,
          runtimeSessionId: launch.descriptor.id,
        }),
        acceptedLifecycle,
      ),
    });

    createWorkflowStep({
      workflowRunId: run.id,
      stepIndex: nextStepIndex(run.id),
      stepType: "tool_call",
      status: "completed",
      tool: "rtx_terminal_agent",
      input: JSON.stringify({ templateId: template.id, threadSlug: resolvedThread }),
      output: JSON.stringify({
        runtimeSessionId: launch.descriptor.id,
        threadResolution,
        threadName: thread.threadName,
        renameAttempted: thread.renameAttempted,
        renamed: thread.renamed,
        ...(thread.renameError ? { renameError: thread.renameError } : {}),
      }),
      durationMs: 0,
    });

    updateTemplate(template.id, {
      totalRuns: countRuns() + 1,
      lastRunAt: now,
    });

    await openRtxRuntimeLauncher(
      {
        workspaceSlug: resolvedWorkspace,
        threadSlug: resolvedThread,
        reason: `Open agent workflow run ${run.id}`,
      },
      env,
      fetchImpl
    );

    return {
      success: true,
      workflowRunId: run.id,
      workspaceSlug: resolvedWorkspace,
      threadSlug: resolvedThread,
      threadPath: `/workspace/${resolvedWorkspace}/t/${resolvedThread}`,
      threadResolution,
      workflowRun: withoutWaitingStart(updatedRun ?? run),
      ...(runbookHandOff ? { contactRunbook: runbookHandOff.use } : {}),
      ...(reply ? { replyThread: reply.choice } : {}),
      ...(sourcePreparation?.eventReportCapability
        ? { eventReportCapability: sourcePreparation.eventReportCapability }
        : {}),
    };
  } catch (error) {
    // A run that has waited can go on waiting, as long as nothing was taken for it.
    if (waitedRecord && !hasThread && isNoAnswer(error)) {
      const held = putWaitingRunBack(run.id);
      if (held) return describeWaitingRun(held, waitedRecord.behindRunId);
    }
    let message = error instanceof Error ? error.message : "Launch failed";
    if (waitedRecord && mayHaveLeftThread(error)) {
      message = `RealTimeX didn't confirm the new conversation for this run, so Signals sent nothing. You can start the run again. (${message})`;
    }
    if (!dispatchAccepted) {
      try {
        await releaseLauncherOwnedResources();
      } catch (releaseError) {
        message += ` Resource cleanup failed: ${releaseError instanceof Error ? releaseError.message : "unknown error"}`;
      }
      message += revokeWritingScopeIfUnaccepted();
      message += revokeSnowballIdentityScopeIfUnaccepted();
    }
    updateWorkflowRun(run.id, {
      status: "failed",
      completedAt: now,
      errors: JSON.stringify([message]),
      errorItems: 1,
    });
    if (dispatchAccepted) {
      requestWorkflowTerminalCleanup(
        run.id,
        "workflow_launch_bookkeeping_failed_resumable",
        env,
        fetchImpl,
      );
    }
    createWorkflowStep({
      workflowRunId: run.id,
      stepIndex: nextStepIndex(run.id),
      stepType: "error",
      status: "failed",
      tool: "rtx_terminal_agent",
      error: message,
      durationMs: 0,
    });
    return {
      success: false,
      error: message,
      errorCode: "launch_failed",
      httpStatus: 502,
      workflowRunId: run.id,
      ...(sourcePreparation?.eventReportCapability
        ? { eventReportCapability: sourcePreparation.eventReportCapability }
        : {}),
    };
  }
}
