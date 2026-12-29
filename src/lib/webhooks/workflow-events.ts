import crypto from "crypto";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { workflowRuns, workflowTemplates, contacts, contactIdentities } from "@/lib/db/schema";
import {
  dispatchWorkflowCascade,
  listStoredRunEndFollowOns,
  nameContactsNotPassedOn,
  readWorkflowCascadeConfig,
  withFailedStart,
  type DispatchCascadeResult,
  type WorkflowCascadeConfig,
} from "@/lib/workflows/chaining";
import {
  DEFAULT_ORCHESTRATOR_THREAD_SLUG,
  SIGNALS_ORCHESTRATOR_THREAD_NAME,
  getOrCreateOrchestratorThread,
} from "@/lib/rtx/orchestrator-thread";
import {
  buildOrchestratorBriefMarkdown,
  writeOrchestratorBriefFile,
} from "@/lib/rtx/orchestrator-brief";
import {
  buildOrchestratorBriefRoutingMessage,
  orchestratorEventBriefRelativePath,
} from "@/lib/rtx/workspace-brief-files";
import { getSignalsRtxWorkspaceSlug } from "@/lib/rtx/cli-provisioning";
import { dispatchTerminalAgentViaSendMessage, isConnectionRefused } from "@/lib/rtx/runtime-sessions";
import {
  beginWorkflowTerminalDispatch,
  readWorkflowTerminalLifecycle,
  RTX_ORCHESTRATOR_TERMINAL_LIFECYCLE_CONFIG_KEY,
  settleWorkflowTerminalDispatch,
  UNCERTAIN_DISPATCH_CLEANUP_REASON,
  writeWorkflowTerminalLifecycle,
} from "@/lib/rtx/workflow-terminal-lifecycle";
import { requestWorkflowOrchestratorTerminalCleanup } from "@/lib/rtx/workflow-terminal-reconciler";
import { runTemplateViaRtx, getRtxRefsFromRunConfig } from "@/lib/agents/run-template-via-rtx";
import { isRtxEmbedded } from "@/lib/rtx/env";
import { isWaitingRun, readRunAhead } from "@/lib/rtx/waiting-run-record";
import { getWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import { resolveOutboundWorkflowWebhookUrl } from "@/lib/webhooks/rtx-webhook-url";
import { resolveRunCohort } from "@/lib/workflows/run-cohort";
import { readSkippedContactIds } from "@/lib/workflows/snowball-x-only";
import { resolveContactWebResearchCascadeTarget } from "@/lib/workflows/contact-web-research";
import { buildNurtureCompletionCard, isNurtureRun } from "@/lib/workflows/nurture-completion-card";
import { runPipelineTemplate } from "@/lib/workflows/pipeline/run-pipeline-template";
import { parseTemplateConfig } from "@/lib/workflows/template-config";
import {
  claimRunEndNotice,
  hasRunEnded,
  runEndEventId,
  settleRunEndNotice,
  type CorrectedRunEnd,
  type RunEndChannel,
  type RunEndNotice,
} from "@/lib/workflows/run-end-notice";
import type { WorkflowRun } from "@/lib/db/types";

export interface WorkflowCompletedEventPayload {
  event: "workflow.completed";
  runId: string;
  templateId?: string;
  templateName?: string;
  templateType?: string;
  status: "completed" | "failed";
  createdContactIds?: string[];
  totalProcessed?: number;
  summary?: string;
  timestamp: number;
  /**
   * The same in every message about one end of a run (#812). A corrected end has another one, and a
   * run that is still at work has none.
   */
  eventId?: string;
  /** Only when a message about a failed end was recorded and not refused by then. This one replaces it. */
  corrects?: CorrectedRunEnd;
  /**
   * Which try to send this message it is, from 1. RealTimeX drops a body that it has just seen, also
   * when it refused it, and two tries within one second would have the same one.
   */
  attempt?: number;
  cascadeConfig?: WorkflowCascadeConfig;
  targetThread?: {
    name: string;
    slug?: string;
  };
}

export interface EmitWorkflowCompletedResult {
  emitted: boolean;
  event: WorkflowCompletedEventPayload;
  cascadeResult?: DispatchCascadeResult;
  routingRecommendation?: {
    suggestedAction: "nurture" | "patrol" | "profile_pipeline" | "review";
    rationale: string;
  };
  outboundDelivered?: boolean;
  /** Why no message goes out about this run, whatever is reported. */
  noMessageReason?: string;
}

export interface OutboundWebhookHeaders {
  [header: string]: string;
}

function parseJsonObject(value: string | null): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value ?? "{}");
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * The launches at work in this process, by child run. On `globalThis`, because the built server
 * holds this module more than once.
 */
const LAUNCHES_KEY = Symbol.for("signals.followOnLaunches");
const launches = ((globalThis as { [LAUNCHES_KEY]?: Map<string, Promise<unknown>> })[LAUNCHES_KEY] ??=
  new Map<string, Promise<unknown>>());

/**
 * Start a follow-on run at most once (#812), with the runner for its kind. A launch that fails is recorded in
 * the run, and nothing is thrown. Reports that arrive together share one launch. A run that is
 * still `pending` afterwards waits for its turn (#556) or was never handed over: Signals stopped before
 * its launch, or ran without RealTimeX. The answer says whether it was this call that launched the run,
 * also when the run then waits.
 */
export async function launchFollowOnOnce(childRunId: string): Promise<boolean> {
  const atWork = launches.get(childRunId);
  if (atWork) {
    await atWork;
    return false;
  }
  const child = getWorkflowRun(childRunId);
  // One that waits for its turn is sent by `sendWaitingRuns`, and by nothing else.
  if (child?.status !== "pending" || isWaitingRun(child)) return false;
  const launch = launchImmediateCascadeChild(childRunId).finally(() => launches.delete(childRunId));
  launches.set(childRunId, launch);
  await launch;
  return true;
}

/** Start the follow-on runs that a stop of Signals left behind. The maintenance pass doesn't wait for them. */
export function startStoredFollowOns(): string[] {
  if (!isRtxEmbedded()) return [];
  const stored = listStoredRunEndFollowOns();
  for (const childRunId of stored) {
    launchFollowOnOnce(childRunId).catch((error) =>
      console.warn(`[workflow-events] could not start the stored follow-on run ${childRunId}:`, error));
  }
  return stored;
}

async function launchImmediateCascadeChild(childRunId: string): Promise<void> {
  try {
    const childRun = getWorkflowRun(childRunId);
    if (!childRun?.templateId) return;

    const childConfig = parseJsonObject(childRun.config);
    const childTemplate = db
      .select()
      .from(workflowTemplates)
      .where(eq(workflowTemplates.id, childRun.templateId))
      .get();
    const childTemplateConfig = parseTemplateConfig(childTemplate?.config);
    if (childTemplateConfig.pipeline) {
      const targetContactIds = Array.isArray(childConfig.targetContactIds)
        ? childConfig.targetContactIds.filter(
            (contactId): contactId is string =>
              typeof contactId === "string" && contactId.trim().length > 0,
          )
        : [];
      if (targetContactIds.length === 0) {
        throw new Error("Pipeline cascade has no target contacts");
      }
      const pipelineResult = await runPipelineTemplate({
        templateId: childRun.templateId,
        input: { contactIds: targetContactIds },
        existingRunId: childRun.id,
      });
      if (!pipelineResult.success) {
        throw new Error(pipelineResult.error);
      }
      return;
    }

    const agentResult = await runTemplateViaRtx({
      templateId: childRun.templateId,
      config: childConfig,
      existingRunId: childRun.id,
    });
    if (!agentResult.success) {
      throw new Error(agentResult.error);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const config = getWorkflowRun(childRunId)?.config ?? null;
    // Without a clear refusal, an agent may be at work with the contacts.
    const handOver = readWorkflowTerminalLifecycle(config)?.dispatch.state ?? "failed";
    updateWorkflowRun(childRunId, {
      status: "failed",
      ...(handOver === "failed" ? { config: withFailedStart(config) } : {}),
      completedAt: Math.floor(Date.now() / 1000),
      errors: JSON.stringify([message]),
      errorItems: 1,
    });
    console.warn(
      `[emitWorkflowCompletedEvent] Failed to launch RTX child workflow ${childRunId}:`,
      err,
    );
  }
}

/**
 * Builds standard signed webhook headers conforming to the RealTimeX Local Apps contract.
 */
export function buildSignedWebhookHeaders(
  rawBody: string,
  options?: {
    secret?: string;
    eventType?: string;
    source?: string;
    deliveryId?: string;
    timestamp?: string;
  }
): OutboundWebhookHeaders {
  const secret =
    options?.secret ??
    process.env.REALTIMEX_WEBHOOK_SECRET ??
    process.env.SIGNALS_WEBHOOK_SECRET;

  const signaturePrefix =
    process.env.REALTIMEX_WEBHOOK_SIGNATURE_PREFIX || "sha256=";
  const timestamp = options?.timestamp || Math.floor(Date.now() / 1000).toString();
  const deliveryId = options?.deliveryId || crypto.randomUUID();
  const eventType = options?.eventType || process.env.REALTIMEX_WEBHOOK_EVENT_TYPE || "workflow.completed";
  const source = options?.source || process.env.REALTIMEX_WEBHOOK_SOURCE || "com.realtimex.signals";

  const headers: OutboundWebhookHeaders = {
    "Content-Type": "application/json",
    // Standard Generic HMAC Ingress Headers
    "X-Webhook-Timestamp": timestamp,
    "X-Webhook-Id": deliveryId,
    "X-Webhook-Event": eventType,
    "X-Webhook-Source": source,
    // RealTimeX namespace headers
    "x-realtimex-timestamp": timestamp,
    "x-realtimex-delivery-id": deliveryId,
    "x-realtimex-event-type": eventType,
    "x-realtimex-source": source,
  };

  if (secret) {
    const hmacHex = crypto
      .createHmac("sha256", secret)
      .update(rawBody)
      .digest("hex");
    const signature = `${signaturePrefix}${hmacHex}`;
    headers["X-Webhook-Signature-256"] = signature;
    headers["x-realtimex-signature"] = signature;
  }

  return headers;
}

/**
 * Verifies an incoming HMAC signature against the raw body string.
 */
export function verifyHmacSignature(
  rawBody: string,
  providedSignature: string | null | undefined,
  secret: string
): boolean {
  if (!providedSignature || !secret) return false;
  const hmacHex = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  const prefix = process.env.REALTIMEX_WEBHOOK_SIGNATURE_PREFIX || "sha256=";
  const expectedWithPrefix = `${prefix}${hmacHex}`;

  try {
    const candidateA = Buffer.from(hmacHex);
    const candidateB = Buffer.from(expectedWithPrefix);
    const provided = Buffer.from(providedSignature.trim());

    if (provided.length === candidateA.length && crypto.timingSafeEqual(candidateA, provided)) {
      return true;
    }
    if (provided.length === candidateB.length && crypto.timingSafeEqual(candidateB, provided)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Generates an agentic routing recommendation by analyzing the cohort output.
 */
export function evaluateAgenticRouting(createdContactIds: string[]): {
  suggestedAction: "nurture" | "patrol" | "profile_pipeline" | "review";
  rationale: string;
} {
  if (createdContactIds.length === 0) {
    return {
      suggestedAction: "review",
      rationale: "No contacts were created or discovered in this run.",
    };
  }

  const contactIdSet = new Set(createdContactIds);
  const rows = db
    .select()
    .from(contacts)
    .all()
    .filter((c) => contactIdSet.has(c.id));

  const identities = createdContactIds.length > 0
    ? db.select().from(contactIdentities).all().filter((ci) => contactIdSet.has(ci.contactId))
    : [];

  let investorCount = 0;
  let missingAvatarOrPersona = 0;

  for (const contact of rows) {
    const contactIdentityList = identities.filter((ci) => ci.contactId === contact.id);
    const combinedText = [
      contact.name,
      ...contactIdentityList.map((i) => `${i.headline || ""} ${i.bio || ""}`),
    ]
      .join(" ")
      .toLowerCase();

    const isInvestor =
      combinedText.includes("investor") ||
      combinedText.includes("partner") ||
      combinedText.includes("angel") ||
      combinedText.includes("venture") ||
      combinedText.includes("capital");

    if (isInvestor) {
      investorCount++;
    }

    const hasAvatar = contactIdentityList.some((i) => Boolean(i.avatarUrl));
    if (!hasAvatar) {
      missingAvatarOrPersona++;
    }
  }

  const total = rows.length;
  const investorRatio = total > 0 ? investorCount / total : 0;
  const unhydratedRatio = total > 0 ? missingAvatarOrPersona / total : 0;

  if (investorRatio >= 0.3) {
    return {
      suggestedAction: "nurture",
      rationale: `Detected ${investorCount} high-value investor node(s) (${Math.round(investorRatio * 100)}% of cohort). Prioritize warm follow + engagement sequence.`,
    };
  }

  if (unhydratedRatio >= 0.5) {
    return {
      suggestedAction: "profile_pipeline",
      rationale: `${missingAvatarOrPersona} contact(s) lack complete avatar or profile data. Run Contact Profile Pipeline first to enrich bios and synthesize AI personas.`,
    };
  }

  return {
    suggestedAction: "patrol",
    rationale: `Discovered active founder/operator cohort. Deploy Social Intent Patrol to monitor launch chatter and product activity.`,
  };
}

/** What a run is set up to start when it ends, and the contacts for it. */
function planRunEnd(run: WorkflowRun, reportedContactIds?: string[]) {
  const rawConfig = parseJsonObject(run.config);
  const storedResult = parseJsonObject(run.result);
  const configuredCascade = readWorkflowCascadeConfig(rawConfig);
  const contactWebResearchTarget = run.status === "completed"
    ? resolveContactWebResearchCascadeTarget(rawConfig, storedResult)
    : null;
  const cascadeConfig: WorkflowCascadeConfig = contactWebResearchTarget
    ? {
        ...configuredCascade,
        followOnActions: [
          ...new Set([...configuredCascade.followOnActions, "profile_pipeline" as const]),
        ],
        cascadePolicy: "immediate",
        targetContactIds: [contactWebResearchTarget],
      }
    : configuredCascade;

  // A known contact that the run found with only an X account isn't passed on (#756).
  const skipped = new Set(readSkippedContactIds(storedResult));
  const createdContactIds = resolveRunCohort(run, reportedContactIds).contactIds.filter((id) => !skipped.has(id));
  return {
    cascadeConfig,
    createdContactIds,
    cascadeContactIds: contactWebResearchTarget ? [contactWebResearchTarget] : createdContactIds,
  };
}

/**
 * Create the follow-on runs that a run is set up to start when it ends, and that aren't there yet
 * (#812). It starts none of them, so the caller can store the end of the run in the same
 * transaction. Undefined for a run that starts none by itself.
 */
export function createRunEndFollowOns(
  runId: string,
  reportedContactIds?: string[],
): DispatchCascadeResult | undefined {
  const run = db.select().from(workflowRuns).where(eq(workflowRuns.id, runId)).get();
  if (!run) return undefined;
  const { cascadeConfig, cascadeContactIds } = planRunEnd(run, reportedContactIds);
  const { followOnActions, cascadePolicy } = cascadeConfig;
  if (
    followOnActions.length === 0 ||
    followOnActions.includes("agentic_router") ||
    cascadePolicy !== "immediate"
  ) {
    return undefined;
  }
  // Its agent may report late. Whoever cancelled the run didn't ask for what comes after it.
  if (run.status === "cancelled") {
    return {
      triggered: false,
      followOnActions,
      reason: "The run was cancelled, so no follow-on run was started.",
    };
  }
  // A run that failed with nothing leaves its follow-ons for the report that says it completed.
  if (run.status === "failed" && cascadeContactIds.length === 0) {
    return {
      triggered: false,
      followOnActions,
      reason: "The run failed without contacts, so no follow-on run was started.",
    };
  }
  return dispatchWorkflowCascade({
    parentRunId: runId,
    createdContactIds: cascadeContactIds,
    overrideActions: followOnActions,
    // A call for a run that is still at work must not use up what the end of the run starts.
    atRunEnd: hasRunEnded(run),
  });
}

/**
 * Core event emitter for workflow completion. Dispatches deterministic cascade or agentic routing.
 * It may run again for the same end of a run (#812): each follow-on run starts at most once,
 * and the orchestrator's brief and the webhook go out at most once for each end, or again after a
 * refusal. For a run that is still at work, each call sends and starts anew.
 */
export async function emitWorkflowCompletedEvent(
  runId: string,
  options?: {
    summary?: string;
    createdContactIds?: string[];
    webhookUrl?: string;
    secret?: string;
    fetchImpl?: typeof fetch;
    /** From `createRunEndFollowOns`, when the caller made them together with the end of the run. */
    followOns?: DispatchCascadeResult;
    /**
     * The status that the caller reported and tried to store. When the run has another one, a later
     * report overtook this one or the write was refused: the text here isn't about the run's end, so
     * no message goes out.
     */
    reportedStatus?: WorkflowRun["status"];
  }
): Promise<EmitWorkflowCompletedResult> {
  const run = db.select().from(workflowRuns).where(eq(workflowRuns.id, runId)).get();
  if (!run) {
    throw new Error(`Workflow run ${runId} not found`);
  }

  const template = run.templateId
    ? db.select().from(workflowTemplates).where(eq(workflowTemplates.id, run.templateId)).get()
    : null;

  const { cascadeConfig, createdContactIds, cascadeContactIds } =
    planRunEnd(run, options?.createdContactIds);

  const hasEnded = hasRunEnded(run);
  // The message knows only "completed" and "failed", and a cancelled run is neither.
  const isSilent = run.status === "cancelled" ||
    (options?.reportedStatus !== undefined && options.reportedStatus !== run.status);
  const claimNotice = (channel: RunEndChannel): { send: boolean; record?: RunEndNotice } => {
    if (isSilent) return { send: false };
    return hasEnded ? claimRunEndNotice(run, channel) : { send: true };
  };

  const eventPayload: WorkflowCompletedEventPayload = {
    event: "workflow.completed",
    runId,
    templateId: template?.id,
    templateName: template?.name ?? "Unknown Workflow",
    templateType: run.workflowType,
    status: run.status === "failed" ? "failed" : "completed",
    createdContactIds,
    totalProcessed: run.processedItems ?? createdContactIds.length,
    // A nurture run's own summary is free text about people. The brief and the webhook reach more
    // readers than the run page, so they get the fixed report of the run (#553).
    summary: isNurtureRun(run) ? buildNurtureCompletionCard(run) : options?.summary ?? `Completed workflow run ${runId}`,
    timestamp: Math.floor(Date.now() / 1000),
    ...(hasEnded ? { eventId: runEndEventId(runId, run.status) } : {}),
    cascadeConfig,
    targetThread: {
      name: SIGNALS_ORCHESTRATOR_THREAD_NAME,
      slug: process.env.SIGNALS_ORCHESTRATOR_THREAD_SLUG || DEFAULT_ORCHESTRATOR_THREAD_SLUG,
    },
  };

  let cascadeResult: DispatchCascadeResult | undefined;
  let routingRecommendation: { suggestedAction: "nurture" | "patrol" | "profile_pipeline" | "review"; rationale: string } | undefined;

  if (cascadeConfig.followOnActions.includes("agentic_router")) {
    routingRecommendation = evaluateAgenticRouting(cascadeContactIds);
    cascadeResult = {
      triggered: true,
      followOnActions: cascadeConfig.followOnActions,
      followOnAction: "agentic_router",
      reason: routingRecommendation.rationale,
    };
  } else {
    cascadeResult = options?.followOns ?? createRunEndFollowOns(runId, options?.createdContactIds);
    if (cascadeResult?.childRunIds) {
      const mayLaunch = isRtxEmbedded();
      const started = await Promise.all(
        cascadeResult.childRunIds.map((id) => mayLaunch && launchFollowOnOnce(id)),
      );
      cascadeResult = {
        ...nameContactsNotPassedOn(cascadeResult, cascadeContactIds),
        childRuns: cascadeResult.childRunIds.map((id, index) => {
          const child = getWorkflowRun(id);
          const waiting = readRunAhead(child);
          return {
            runId: id,
            status: child?.status ?? "unknown",
            startedNow: started[index]! && !waiting,
            ...(waiting ? { waiting } : {}),
          };
        }),
      };
    }
  }

  const isAgenticRouter = cascadeConfig.followOnActions.includes("agentic_router");
  const briefClaim = isAgenticRouter ? claimNotice("orchestrator") : null;

  // 1. Generate and write the structured Markdown brief file (@orchestrator-events/<runId>/brief.md).
  // Not again once an orchestrator was told to read it, and not when the run was already cancelled
  // or the report already overtaken as this call began.
  const rtxRefs = getRtxRefsFromRunConfig(run.config);
  const workspaceSlug = rtxRefs.workspaceSlug || getSignalsRtxWorkspaceSlug();
  const corrects = briefClaim?.record?.corrects;
  const briefWriteResult = isSilent || briefClaim?.send === false
    ? null
    : await writeOrchestratorBriefFile(
        workspaceSlug,
        runId,
        buildOrchestratorBriefMarkdown({
          eventPayload: corrects ? { ...eventPayload, corrects } : eventPayload,
          routingRecommendation,
        }),
      );
  const absolutePath = briefWriteResult?.success ? briefWriteResult.absolutePath : undefined;

  // 2. If agentic_router is active, dispatch the file-based brief message to the Signals Orchestrator thread
  if (briefClaim?.send) {
    // Until the message is handed to RealTimeX, nobody can have got it.
    let noticeState: "sent" | "refused" | "unknown" = "refused";
    try {
      const orchestratorThread = await getOrCreateOrchestratorThread(
        { workspaceSlug },
        process.env,
        options?.fetchImpl ?? fetch
      );
      const routingMessage = buildOrchestratorBriefRoutingMessage({
        runId,
        templateName: eventPayload.templateName,
        eventType: eventPayload.event,
        suggestedAction: routingRecommendation?.suggestedAction,
        absolutePath,
        correctsStatus: corrects?.status,
      });

      const lifecycleConfig = getWorkflowRun(runId)?.config;
      const dispatchLifecycle = beginWorkflowTerminalDispatch(
        lifecycleConfig,
        {
          runId,
          workspaceSlug: orchestratorThread.workspaceSlug,
          threadSlug: orchestratorThread.threadSlug,
          briefPath: absolutePath ?? orchestratorEventBriefRelativePath(runId),
          message: routingMessage,
        },
        Date.now(),
        {
          key: RTX_ORCHESTRATOR_TERMINAL_LIFECYCLE_CONFIG_KEY,
          cleanupRequested: false,
        },
      );
      const preparedRun = updateWorkflowRun(runId, {
        config: writeWorkflowTerminalLifecycle(
          lifecycleConfig,
          dispatchLifecycle,
          RTX_ORCHESTRATOR_TERMINAL_LIFECYCLE_CONFIG_KEY,
        ),
      });
      if (!preparedRun) {
        throw new Error("Could not persist orchestrator terminal lifecycle");
      }

      noticeState = "unknown";
      const launch = await dispatchTerminalAgentViaSendMessage(
        {
          workspaceSlug: orchestratorThread.workspaceSlug,
          threadSlug: orchestratorThread.threadSlug,
          message: routingMessage,
          reason: `Orchestrator handoff for run ${runId}`,
        },
        process.env,
        options?.fetchImpl ?? fetch
      );
      if (launch.success) noticeState = "sent";
      else if (launch.dispatchState !== "uncertain") noticeState = "refused";
      const currentConfig = getWorkflowRun(runId)?.config;
      const currentLifecycle =
        readWorkflowTerminalLifecycle(
          currentConfig,
          RTX_ORCHESTRATOR_TERMINAL_LIFECYCLE_CONFIG_KEY,
        ) ?? dispatchLifecycle;
      const settledLifecycle = settleWorkflowTerminalDispatch(
        currentLifecycle,
        launch.success
          ? { state: "accepted", descriptor: launch.descriptor }
          : {
              state: launch.dispatchState === "uncertain" ? "uncertain" : "failed",
              error: launch.error,
            },
      );
      updateWorkflowRun(runId, {
        config: writeWorkflowTerminalLifecycle(
          currentConfig,
          settledLifecycle,
          RTX_ORCHESTRATOR_TERMINAL_LIFECYCLE_CONFIG_KEY,
        ),
      });
      if (!launch.success && launch.dispatchState === "uncertain") {
        requestWorkflowOrchestratorTerminalCleanup(
          runId,
          UNCERTAIN_DISPATCH_CLEANUP_REASON,
          process.env,
          options?.fetchImpl ?? fetch,
        );
      }
    } catch {
      // Non-blocking thread dispatch
    } finally {
      if (briefClaim.record) {
        settleRunEndNotice(
          run,
          "orchestrator",
          briefClaim.record,
          noticeState,
          noticeState === "refused" ? "The orchestrator didn't get its brief." : undefined,
        );
      }
    }
  }

  // Outbound Webhook dispatch (RealTimeX Webhook Ingress, n8n, Zapier, custom URL)
  // Default loopback webhook is ONLY fired when Smart Agentic Routing is requested.
  // Resolve from the active RTX server origin (REALTIMEX_BASE_URL / SERVER_URL), not a hardcoded port.
  const targetWebhookUrl =
    options?.webhookUrl ??
    resolveOutboundWorkflowWebhookUrl(process.env, { agenticRouter: isAgenticRouter });

  let outboundDelivered = false;
  const webhookClaim = targetWebhookUrl ? claimNotice("webhook") : null;
  if (targetWebhookUrl && webhookClaim?.send) {
    const { record } = webhookClaim;
    let noticeState: "sent" | "refused" | "unknown" = "refused";
    let noticeError: string | undefined;
    try {
      const fetcher = options?.fetchImpl ?? fetch;
      const rawBody = JSON.stringify({
        ...eventPayload,
        ...(record ? { attempt: record.attempt } : {}),
        ...(record?.corrects ? { corrects: record.corrects } : {}),
        routingRecommendation,
      });

      // The delivery id is new for each try: RealTimeX drops one it has seen, also when it refused it.
      const headers = buildSignedWebhookHeaders(rawBody, {
        secret: options?.secret,
        eventType: "workflow.completed",
        source: "com.realtimex.signals",
      });

      noticeState = "unknown";
      const response = await fetcher(targetWebhookUrl, {
        method: "POST",
        headers,
        body: rawBody,
      });
      outboundDelivered = response.ok;
      noticeState = response.ok ? "sent" : "refused";
      if (!response.ok) noticeError = `The receiver of the webhook answered with HTTP ${response.status}.`;
    } catch (error) {
      // Non-blocking outbound delivery
      if (isConnectionRefused(error)) {
        noticeState = "refused";
        noticeError = "The receiver of the webhook refused the connection.";
      }
    } finally {
      if (record) settleRunEndNotice(run, "webhook", record, noticeState, noticeError);
    }
  }

  return {
    emitted: true,
    event: eventPayload,
    cascadeResult,
    routingRecommendation,
    outboundDelivered,
    ...(run.status === "cancelled"
      ? { noMessageReason: "The run was cancelled, so neither the webhook nor the orchestrator gets a message." }
      : {}),
  };
}
