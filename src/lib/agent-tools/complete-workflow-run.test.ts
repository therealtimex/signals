import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetCoreTables } from "@/test/db";
import { createContact, updateContact } from "@/lib/db/queries/contacts";
import { createGoal, getGoal, linkWorkflowToGoal } from "@/lib/db/queries/goals";
import { createWorkflowStep, createWorkflowRun, getWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { createIdentity } from "@/lib/db/queries/identities";
import { handleCompleteWorkflowRun } from "@/lib/agent-tools/handlers";
import * as workflowEvents from "@/lib/webhooks/workflow-events";
import * as browserSessions from "@/lib/rtx/browser-sessions";
import * as resourceTeardown from "@/lib/rtx/resource-teardown";
import * as workflowCompletionThread from "@/lib/rtx/workflow-completion-thread";
import {
  ensureBrowserConnection,
  registerPlatformTarget,
} from "@/lib/db/queries/platform-targets";
import {
  acquireSessionLease,
  getSessionLeaseById,
} from "@/lib/leases/session-lease";
import { readRunSummary } from "@/lib/workflows/run-summary";
import { recordSnowballCandidateFailure } from "@/lib/workflows/snowball-candidates";
import { SNOWBALL_CHECKS_STOPPED_RESULT_KEY } from "@/lib/workflows/snowball-stop";
import { promoteSnowballCandidate } from "@/lib/workflows/snowball-candidate-promote";
import { readWorkflowTerminalLifecycle } from "@/lib/rtx/workflow-terminal-lifecycle";

const mockWorkflowCompletedEvent: workflowEvents.EmitWorkflowCompletedResult = {
  emitted: true,
  event: {
    event: "workflow.completed",
    runId: "run_test",
    templateId: "tpl_test",
    templateName: "Network Snowball",
    templateType: "search",
    status: "completed",
    createdContactIds: [],
    totalProcessed: 0,
    timestamp: 1,
  },
  routingRecommendation: { suggestedAction: "review", rationale: "test" },
};

function createResearchRun(platform: "linkedin" | "x", leaseId?: string) {
  const connection = ensureBrowserConnection({ sessionName: "signals-publish" });
  const target = registerPlatformTarget({
    connectionId: connection.id,
    platform,
    kind: platform === "x" ? "account" : "profile",
    name: platform === "x" ? "@current" : "/in/current",
    handle: platform === "x" ? "@current" : "/in/current",
    capabilities: ["browse", "publish"],
    source: "test",
  });
  const lease = leaseId
    ? { leaseId, expiresAt: Math.floor(Date.now() / 1000) + 600 }
    : acquireSessionLease(connection.id, {
        holder: "contact-web-research:run",
        targetId: target.id,
        intent: "browse",
        ttlSeconds: 600,
      });
  const run = createWorkflowRun({
    workflowType: "enrich",
    status: "running",
    trigger: "template",
    config: JSON.stringify({
      contactWebResearch: { version: 1 },
      researchTarget: {
        targetId: target.id,
        platform,
        source: "default",
        sessionName: "signals-publish",
        startUrl:
          platform === "x" ? "https://x.com/current" : "https://www.linkedin.com/in/current",
        expectedHandle: target.handle,
        verifiedHandle: target.handle,
        leaseId: lease.leaseId,
        leaseExpiresAt: lease.expiresAt,
        preparedAt: Math.floor(Date.now() / 1000),
      },
    }),
  });
  return { run, leaseId: lease.leaseId };
}

function createSnowballRunWithTarget() {
  const template = createTemplate({
    name: "Network Snowball",
    templateType: "prospecting",
    status: "active",
    config: JSON.stringify({ networkSnowball: { version: 1 } }),
  });
  const run = createWorkflowRun({
    templateId: template.id,
    workflowType: "search",
    status: "running",
    trigger: "template",
    config: JSON.stringify({ networkSnowball: { version: 1 } }),
  });
  const connection = ensureBrowserConnection({ sessionName: "snowball-bound-session" });
  const target = registerPlatformTarget({
    connectionId: connection.id,
    platform: "linkedin",
    kind: "profile",
    name: "/in/operator",
    handle: "/in/operator",
    capabilities: ["browse", "publish"],
    source: "test",
  });
  const lease = acquireSessionLease(connection.id, {
    holder: `network-snowball:${run.id}`,
    targetId: target.id,
    intent: "browse",
    ttlSeconds: 1_800,
  });
  updateWorkflowRun(run.id, {
    config: JSON.stringify({
      networkSnowball: { version: 1 },
      _snowballBrowserTarget: {
        targetId: target.id,
        platform: "linkedin",
        source: "session",
        sessionName: connection.sessionName,
        startUrl: "https://www.linkedin.com/in/operator",
        expectedHandle: "/in/operator",
        verifiedHandle: "/in/operator",
        leaseId: lease.leaseId,
        leaseExpiresAt: lease.expiresAt,
        preparedAt: Math.floor(Date.now() / 1_000),
      },
    }),
  });
  return { run: getWorkflowRun(run.id)!, leaseId: lease.leaseId };
}

describe("complete_workflow_run terminal teardown", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  beforeEach(() => {
    resetCoreTables();
    vi.restoreAllMocks();
  });

  it("stops Snowball thread research while keeping signals-publish running (#714)", async () => {
    vi.stubEnv("RTX_API_BASE_URL", "http://127.0.0.1:3001");
    const { run } = createSnowballRunWithTarget();
    const config = JSON.parse(run.config!);
    config.rtxWorkspaceSlug = "signals";
    config.rtxThreadSlug = "snowball-thread";
    config._snowballBrowserTarget.sessionName = "signals-publish";
    updateWorkflowRun(run.id, { config: JSON.stringify(config) });
    const sessions = [
      { sessionName: "signals-publish", running: true },
      { sessionName: "snowball-714-research", running: true,
        owner: { kind: "agent", workspaceSlug: "signals", threadSlug: "snowball-thread" } },
    ];
    const list = vi.spyOn(browserSessions, "listRtxBrowserSessions").mockResolvedValue(sessions);
    const stop = vi.spyOn(browserSessions, "stopRtxBrowserSession").mockImplementation(async (name) => {
      sessions.find((session) => session.sessionName === name)!.running = false;
      return { success: true };
    });
    vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue(mockWorkflowCompletedEvent);
    vi.spyOn(workflowCompletionThread, "postWorkflowCompletionThreadMessage").mockResolvedValue({ posted: true });
    const result = await handleCompleteWorkflowRun({ runId: run.id, status: "completed" });
    expect(result.success).toBe(true);
    expect(sessions[1].running).toBe(false);
    expect(sessions[0].running).toBe(true);
    expect(stop).toHaveBeenCalledExactlyOnceWith("snowball-714-research", expect.anything(), expect.anything());
    expect(list).toHaveBeenCalledOnce();
    vi.unstubAllEnvs();
  });

  it("keeps a template link informational when an enrichment run completes", async () => {
    const template = createTemplate({ name: "Research", templateType: "enrichment", status: "active" });
    const goal = createGoal({
      name: "Enrich contacts", goalType: "lead_generation", platform: "x",
      targetValue: 1, currentValue: 0, unit: "contacts", status: "active", deadline: null,
    });
    linkWorkflowToGoal(goal.id, template.id);
    const run = createWorkflowRun({ templateId: template.id, workflowType: "enrich", trigger: "template", status: "running" });
    createWorkflowStep({ workflowRunId: run.id, stepIndex: 0, stepType: "contact_merge", status: "completed" });
    vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue(mockWorkflowCompletedEvent);
    vi.spyOn(resourceTeardown, "stopRunningRtxBrowserSessions").mockResolvedValue({ stopped: [], failed: [] });

    const result = await handleCompleteWorkflowRun({ runId: run.id, status: "completed" });
    expect(result.success).toBe(true);
    expect(getWorkflowRun(run.id)?.status).toBe("completed");
    expect(getGoal(goal.id)).toMatchObject({ currentValue: 0, status: "active", latestProgress: null });
  });

  it("stops browsers and schedules workflow terminal release on completion", async () => {
    const template = createTemplate({
      name: "Network Snowball",
      templateType: "prospecting",
      status: "active",
    });

    const run = createWorkflowRun({
      templateId: template.id,
      workflowType: "search",
      status: "running",
      trigger: "template",
      config: JSON.stringify({
        rtxRuntimeSessionId: "cli-agent:session-abc",
        rtxWorkspaceSlug: "signals",
        rtxThreadSlug: "snowball-thread",
      }),
    });

    vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue(
      mockWorkflowCompletedEvent
    );
    vi.spyOn(workflowCompletionThread, "postWorkflowCompletionThreadMessage").mockResolvedValue({
      posted: true,
    });

    vi.stubEnv("RTX_API_BASE_URL", "http://127.0.0.1:3001");
    const browserSpy = vi.spyOn(resourceTeardown, "stopRunningRtxBrowserSessions").mockResolvedValue({
      stopped: ["network-snowball"],
      failed: [],
    });
    const result = await handleCompleteWorkflowRun({
      runId: run.id,
      status: "completed",
      summary: "Mapped investor cluster",
    });

    expect(result.success).toBe(true);
    if (!result.success) throw new Error(result.error);
    expect(browserSpy).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        ownedByThread: { workspaceSlug: "signals", threadSlug: "snowball-thread" },
      }),
      expect.anything(),
      expect.anything(),
    );
    expect(result.terminalSessionTeardown).toEqual({
      scheduled: true,
      sessionId: "cli-agent:session-abc",
    });
    expect(
      readWorkflowTerminalLifecycle(getWorkflowRun(run.id)?.config)?.cleanup,
    ).toMatchObject({ requested: true, state: "pending", attempt: 0 });
    expect(result.browserSessionTeardown).toEqual({
      stopped: ["network-snowball"],
      failed: [],
    });
    expect(result.message).toContain(
      "Terminal session release scheduled after the chat-linked turn finishes."
    );
    expect(workflowCompletionThread.postWorkflowCompletionThreadMessage).toHaveBeenCalled();
    expect(result.message).toContain("Browser sessions stopped: network-snowball.");
  });

  it("releases the Snowball lease and leaves the connected browser session open (#388)", async () => {
    const { run, leaseId } = createSnowballRunWithTarget();
    vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue(
      mockWorkflowCompletedEvent,
    );
    vi.spyOn(workflowCompletionThread, "postWorkflowCompletionThreadMessage").mockResolvedValue({
      posted: true,
    });
    const browserSpy = vi.spyOn(
      resourceTeardown,
      "stopRunningRtxBrowserSessions",
    ).mockResolvedValue({ stopped: [], failed: [] });
    vi.spyOn(resourceTeardown, "scheduleWorkflowTerminalSessionRelease").mockReturnValue({
      scheduled: true,
      sessionId: null,
    });

    const result = await handleCompleteWorkflowRun({
      runId: run.id,
      status: "completed",
      summary: "Mapped the verified cluster",
    });
    if (!result.success) throw new Error(result.error);

    expect(browserSpy).not.toHaveBeenCalled();
    expect(result.browserSessionTeardown).toEqual({ stopped: [], failed: [] });
    expect(result.leaseRelease).toEqual({
      leaseId,
      released: true,
      alreadyGone: false,
    });
    expect(getSessionLeaseById(leaseId)).toBeUndefined();
  });

  it("releases the Snowball lease without stopping a user-selected borrowed event session", async () => {
    const { run, leaseId } = createSnowballRunWithTarget();
    const config = JSON.parse(run.config ?? "{}") as Record<string, unknown>;
    updateWorkflowRun(run.id, {
      config: JSON.stringify({
        ...config,
        participantAccess: {
          enabled: true,
          browserSessionName: "snowball-bound-session",
        },
      }),
    });
    vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue(
      mockWorkflowCompletedEvent,
    );
    vi.spyOn(workflowCompletionThread, "postWorkflowCompletionThreadMessage").mockResolvedValue({
      posted: true,
    });
    const browserSpy = vi.spyOn(
      resourceTeardown,
      "stopRunningRtxBrowserSessions",
    ).mockResolvedValue({ stopped: [], failed: [] });
    vi.spyOn(resourceTeardown, "scheduleWorkflowTerminalSessionRelease").mockReturnValue({
      scheduled: true,
      sessionId: null,
    });

    const result = await handleCompleteWorkflowRun({
      runId: run.id,
      status: "completed",
    });
    if (!result.success) throw new Error(result.error);

    expect(browserSpy).not.toHaveBeenCalled();
    expect(result.browserSessionTeardown).toEqual({ stopped: [], failed: [] });
    expect(result.leaseRelease).toEqual({ leaseId, released: true, alreadyGone: false });
    expect(getSessionLeaseById(leaseId)).toBeUndefined();
  });

  it("keeps the line of numbers readable when a found person is in contacts already (#919)", async () => {
    const { run } = createSnowballRunWithTarget();
    const { id: contactId } = createContact({ name: "Known Person" });
    createIdentity({ contactId, platform: "linkedin", platformUserId: "known-person" });
    recordSnowballCandidateFailure({
      run,
      candidateName: "Known Person",
      profileUrl: "https://www.linkedin.com/in/known-person/",
      reason: "profile_name_mismatch",
      message: "Not verified",
    });
    vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue(mockWorkflowCompletedEvent);
    vi.spyOn(workflowCompletionThread, "postWorkflowCompletionThreadMessage").mockResolvedValue({ posted: true });
    vi.spyOn(resourceTeardown, "stopRunningRtxBrowserSessions").mockResolvedValue({ stopped: [], failed: [] });
    vi.spyOn(resourceTeardown, "scheduleWorkflowTerminalSessionRelease").mockReturnValue({ scheduled: true, sessionId: null });

    const result = await handleCompleteWorkflowRun({ runId: run.id, status: "completed" });
    if (!result.success) throw new Error(result.error);
    expect(result.snowballCandidates).toMatchObject({ discovered: 1, awaitingVerification: 0, known: 1 });
    expect(readRunSummary(getWorkflowRun(run.id)!)).toEqual({
      reported: null,
      counted: "1 discovered · 0 committed · 0 awaiting verification",
    });
  });

  it("reports committed and quarantined Snowball candidates separately", async () => {
    const { run } = createSnowballRunWithTarget();
    recordSnowballCandidateFailure({
      run,
      candidateName: "Jane Doe",
      candidateCompany: "Acme",
      candidateTitle: "Founder",
      profileUrl: "https://www.linkedin.com/in/jane-doe/",
      reason: "profile_corroboration_missing",
      message: "Company was not visible",
    });
    recordSnowballCandidateFailure({
      run,
      candidateName: "John Roe",
      candidateCompany: "Acme",
      profileUrl: "https://www.linkedin.com/in/john-roe/",
      reason: "profile_unavailable",
      message: "LinkedIn reported that the proposed profile is unavailable.",
    });
    vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue(
      mockWorkflowCompletedEvent,
    );
    vi.spyOn(workflowCompletionThread, "postWorkflowCompletionThreadMessage").mockResolvedValue({
      posted: true,
    });
    vi.spyOn(resourceTeardown, "stopRunningRtxBrowserSessions").mockResolvedValue({
      stopped: ["snowball-bound-session"],
      failed: [],
    });
    vi.spyOn(resourceTeardown, "scheduleWorkflowTerminalSessionRelease").mockReturnValue({
      scheduled: true,
      sessionId: null,
    });

    const result = await handleCompleteWorkflowRun({
      runId: run.id,
      status: "completed",
    });
    if (!result.success) throw new Error(result.error);

    expect(result.snowballCandidates).toEqual({
      discovered: 2,
      committed: 0,
      awaitingVerification: 2,
      checkUnfinished: 1,
      promotedFromQuarantine: 0,
      dismissed: 0,
      known: 0,
    });
    expect(JSON.parse(getWorkflowRun(run.id)?.result ?? "{}")).toMatchObject({
      partial: true,
      summary: "2 discovered · 0 committed · 1 awaiting verification · 1 not checked",
      snowballCandidates: result.snowballCandidates,
    });
  });

  it("still completes the workflow when no runtime session is stored", async () => {
    const template = createTemplate({
      name: "Network Snowball",
      templateType: "prospecting",
      status: "active",
    });

    const run = updateWorkflowRun(
      createWorkflowRun({
        templateId: template.id,
        workflowType: "search",
        status: "running",
        trigger: "template",
        config: JSON.stringify({}),
      }).id,
      {
        config: JSON.stringify({}),
      }
    )!;

    vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue(
      mockWorkflowCompletedEvent
    );
    vi.spyOn(resourceTeardown, "stopRunningRtxBrowserSessions").mockResolvedValue({
      stopped: [],
      failed: [],
    });
    const result = await handleCompleteWorkflowRun({
      runId: run.id,
      status: "completed",
      summary: "Done",
    });

    expect(result.success).toBe(true);
    if (!result.success) throw new Error(result.error);
    expect(result.terminalSessionTeardown).toEqual({ scheduled: false });
  });

  it("keeps a completed run completed when a later callback reports failed, and says so", async () => {
    const template = createTemplate({
      name: "Network Snowball",
      templateType: "prospecting",
      status: "active",
    });
    const run = createWorkflowRun({
      templateId: template.id,
      workflowType: "search",
      status: "completed",
      trigger: "template",
      config: JSON.stringify({}),
      completedAt: 1_800_000_000,
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue(
      mockWorkflowCompletedEvent
    );
    vi.spyOn(resourceTeardown, "stopRunningRtxBrowserSessions").mockResolvedValue({
      stopped: [],
      failed: [],
    });

    const result = await handleCompleteWorkflowRun({ runId: run.id, status: "failed" });

    expect(result.success).toBe(true);
    if (!result.success) throw new Error(result.error);
    expect(getWorkflowRun(run.id)!.status).toBe("completed");
    expect(result.status).toBe("completed");
    expect(result.message).toContain(`Workflow run ${run.id} marked as completed.`);
  });

  it("posts the status the run kept to its thread when a later callback reports failed", async () => {
    const run = createWorkflowRun({
      workflowType: "agent",
      status: "completed",
      trigger: "template",
      config: JSON.stringify({}),
      completedAt: 1_800_000_000,
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue(
      mockWorkflowCompletedEvent
    );
    vi.spyOn(resourceTeardown, "stopRunningRtxBrowserSessions").mockResolvedValue({
      stopped: [],
      failed: [],
    });
    const post = vi
      .spyOn(workflowCompletionThread, "postWorkflowCompletionThreadMessage")
      .mockResolvedValue({ posted: true });

    const result = await handleCompleteWorkflowRun({ runId: run.id, status: "failed" });

    expect(result.success).toBe(true);
    expect(getWorkflowRun(run.id)!.status).toBe("completed");
    expect(post).toHaveBeenCalledTimes(1);
    expect(getWorkflowRun(post.mock.calls[0]![0].id)!.status).toBe("completed");
  });

  it("posts the reported status to the thread when the write applies", async () => {
    const run = createWorkflowRun({
      workflowType: "agent",
      status: "running",
      trigger: "template",
      config: JSON.stringify({}),
    });
    vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue(
      mockWorkflowCompletedEvent
    );
    vi.spyOn(resourceTeardown, "stopRunningRtxBrowserSessions").mockResolvedValue({
      stopped: [],
      failed: [],
    });
    const post = vi
      .spyOn(workflowCompletionThread, "postWorkflowCompletionThreadMessage")
      .mockResolvedValue({ posted: true });

    await handleCompleteWorkflowRun({ runId: run.id, status: "failed" });

    expect(getWorkflowRun(run.id)!.status).toBe("failed");
    expect(getWorkflowRun(post.mock.calls[0]![0].id)!.status).toBe("failed");
  });

  it("unions explicit, stored, and birth cohorts while leaving config as fallback only", async () => {
    const template = createTemplate({
      name: "Network Snowball",
      templateType: "prospecting",
      status: "active",
    });
    const explicit = createContact({ name: "Explicit" });
    const stored = createContact({ name: "Stored" });
    const config = createContact({ name: "Config fallback" });
    const run = createWorkflowRun({
      templateId: template.id,
      workflowType: "search",
      status: "running",
      trigger: "template",
      result: JSON.stringify({ createdContactIds: [stored.id] }),
      config: JSON.stringify({ targetContactIds: [config.id] }),
    });
    const birth = createContact(
      { name: "Birth" },
      { tag: "agent:create_contact", workflowRunId: run.id, templateId: template.id },
    );

    const emitSpy = vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue(
      mockWorkflowCompletedEvent,
    );
    vi.spyOn(resourceTeardown, "stopRunningRtxBrowserSessions").mockResolvedValue({
      stopped: [],
      failed: [],
    });
    vi.spyOn(resourceTeardown, "scheduleWorkflowTerminalSessionRelease").mockReturnValue({
      scheduled: true,
      sessionId: null,
    });

    const result = await handleCompleteWorkflowRun({
      runId: run.id,
      status: "completed",
      createdContactIds: [explicit.id],
    });
    if (!result.success) throw new Error(result.error);

    expect(result.createdContactIds).toEqual([explicit.id, stored.id, birth.id]);
    expect(result.cohortSources).toEqual(["explicit", "stored", "birth"]);
    expect(result.processedItems).toBe(3);
    expect(getWorkflowRun(run.id)?.processedItems).toBe(3);
    expect(emitSpy).toHaveBeenCalledWith(run.id, {
      summary: undefined,
      createdContactIds: [explicit.id, stored.id, birth.id],
      reportedStatus: "completed",
    });
  });

  it("preserves an explicitly supplied processed-item count", async () => {
    const first = createContact({ name: "First" });
    const second = createContact({ name: "Second" });
    const run = createWorkflowRun({
      workflowType: "search",
      status: "running",
      trigger: "template",
      result: JSON.stringify({ createdContactIds: [first.id, second.id] }),
    });

    vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue(
      mockWorkflowCompletedEvent,
    );
    vi.spyOn(resourceTeardown, "stopRunningRtxBrowserSessions").mockResolvedValue({
      stopped: [],
      failed: [],
    });
    vi.spyOn(resourceTeardown, "scheduleWorkflowTerminalSessionRelease").mockReturnValue({
      scheduled: true,
      sessionId: null,
    });

    const result = await handleCompleteWorkflowRun({
      runId: run.id,
      status: "completed",
      processedItems: 1,
    });
    if (!result.success) throw new Error(result.error);

    expect(result.createdContactIds).toEqual([first.id, second.id]);
    expect(result.processedItems).toBe(1);
    expect(getWorkflowRun(run.id)?.processedItems).toBe(1);
  });

  it("persists structured workflow result fields", async () => {
    const run = createWorkflowRun({
      workflowType: "enrich",
      status: "running",
      trigger: "template",
    });
    vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue(
      mockWorkflowCompletedEvent,
    );
    vi.spyOn(workflowCompletionThread, "postWorkflowCompletionThreadMessage").mockResolvedValue({
      posted: true,
    });
    vi.spyOn(resourceTeardown, "stopRunningRtxBrowserSessions").mockResolvedValue({
      stopped: [],
      failed: [],
    });
    vi.spyOn(resourceTeardown, "scheduleWorkflowTerminalSessionRelease").mockReturnValue({
      scheduled: true,
      sessionId: null,
    });

    await handleCompleteWorkflowRun({
      runId: run.id,
      status: "completed",
      result: {
        fieldsUpdated: ["bio"],
        unresolvedFields: ["experience"],
        identityLinked: true,
        verifiedProfileUrls: ["https://www.linkedin.com/in/example"],
        profileSectionsInspected: ["linkedin_about", "linkedin_experience"],
        emailsObserved: 1,
        experiencesUpserted: 2,
        visitedUrls: ["https://www.linkedin.com/in/example"],
        ambiguous: false,
        partial: true,
      },
    });

    expect(JSON.parse(getWorkflowRun(run.id)?.result ?? "{}")).toMatchObject({
      fieldsUpdated: ["bio"],
      unresolvedFields: ["experience"],
      identityLinked: true,
      verifiedProfileUrls: ["https://www.linkedin.com/in/example"],
      profileSectionsInspected: ["linkedin_about", "linkedin_experience"],
      emailsObserved: 1,
      experiencesUpserted: 2,
      partial: true,
    });
  });

  it("preserves server-owned public event and generalized source results against callbacks", async () => {
    const serverEventResult = {
      version: 1,
      provider: "luma",
      canonicalSeedUrl: "https://luma.com/demo",
      events: [{ title: "Server Event" }],
    };
    const serverSourceResult = {
      resolvedSource: { provider: "generic", kind: "organization" },
      publicSource: { title: "Server Organization" },
    };
    const run = createWorkflowRun({
      workflowType: "search",
      status: "running",
      trigger: "template",
      result: JSON.stringify({
        eventSource: serverEventResult,
        source: serverSourceResult,
      }),
    });
    vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue(
      mockWorkflowCompletedEvent,
    );
    vi.spyOn(resourceTeardown, "stopRunningRtxBrowserSessions").mockResolvedValue({
      stopped: [],
      failed: [],
    });
    vi.spyOn(resourceTeardown, "scheduleWorkflowTerminalSessionRelease").mockReturnValue({
      scheduled: true,
      sessionId: null,
    });

    await handleCompleteWorkflowRun({
      runId: run.id,
      status: "completed",
      result: {
        eventSource: { events: [{ title: "Fabricated Event" }] },
        eventSourceRuntime: { requestsUsed: 0 },
        source: { resolvedSource: { provider: "luma", kind: "event" } },
        safe: true,
      },
    });

    expect(JSON.parse(getWorkflowRun(run.id)?.result ?? "{}")).toMatchObject({
      eventSource: serverEventResult,
      source: serverSourceResult,
      safe: true,
    });
    expect(JSON.parse(getWorkflowRun(run.id)?.result ?? "{}")).not.toHaveProperty("eventSourceRuntime");
  });

  it("fails a research run on target-platform auth loss and releases its lease", async () => {
    const { run, leaseId } = createResearchRun("linkedin");
    vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue(
      mockWorkflowCompletedEvent,
    );
    vi.spyOn(workflowCompletionThread, "postWorkflowCompletionThreadMessage").mockResolvedValue({
      posted: true,
    });
    vi.spyOn(resourceTeardown, "stopRunningRtxBrowserSessions").mockResolvedValue({
      stopped: ["signals-publish"],
      failed: [],
    });

    const result = await handleCompleteWorkflowRun({
      runId: run.id,
      status: "completed",
      result: {
        visitedUrls: ["https://www.linkedin.com/authwall?trk=foo"],
        identityLinked: false,
      },
    });
    if (!result.success) throw new Error(result.error);

    expect(result.status).toBe("failed");
    expect(result.leaseRelease).toEqual({
      leaseId,
      released: true,
      alreadyGone: false,
    });
    expect(getSessionLeaseById(leaseId)).toBeUndefined();
    const stored = getWorkflowRun(run.id)!;
    expect(JSON.parse(stored.result ?? "{}")).toMatchObject({
      partial: true,
      blockedUrls: ["https://www.linkedin.com/authwall?trk=foo"],
    });
    expect(JSON.parse(stored.errors ?? "[]")).toContain(
      "source_blocked:https://www.linkedin.com/authwall?trk=foo",
    );
  });

  it("keeps cross-source and explicit same-URL blocks partial and tolerates a gone lease", async () => {
    const { run, leaseId } = createResearchRun("x", "lease-already-gone");
    vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue(
      mockWorkflowCompletedEvent,
    );
    vi.spyOn(workflowCompletionThread, "postWorkflowCompletionThreadMessage").mockResolvedValue({
      posted: true,
    });
    vi.spyOn(resourceTeardown, "stopRunningRtxBrowserSessions").mockResolvedValue({
      stopped: [],
      failed: [],
    });

    const result = await handleCompleteWorkflowRun({
      runId: run.id,
      status: "completed",
      result: {
        visitedUrls: ["https://www.linkedin.com/authwall"],
        blockedUrls: ["https://www.google.com/search?q=same-url-captcha"],
      },
    });
    if (!result.success) throw new Error(result.error);

    expect(result.status).toBe("completed");
    expect(result.leaseRelease).toEqual({
      leaseId,
      released: false,
      alreadyGone: true,
    });
    expect(JSON.parse(getWorkflowRun(run.id)?.result ?? "{}")).toMatchObject({
      partial: true,
      blockedUrls: [
        "https://www.google.com/search?q=same-url-captcha",
        "https://www.linkedin.com/authwall",
      ],
    });
  });

  it.each([true, undefined])("leaves a stored stop of the LinkedIn checks as it is (%s)", async (stop) => {
    const { run } = createSnowballRunWithTarget();
    if (stop) {
      updateWorkflowRun(run.id, { result: JSON.stringify({ [SNOWBALL_CHECKS_STOPPED_RESULT_KEY]: stop }) });
    }
    vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue(
      mockWorkflowCompletedEvent,
    );
    vi.spyOn(workflowCompletionThread, "postWorkflowCompletionThreadMessage").mockResolvedValue({
      posted: true,
    });
    vi.spyOn(resourceTeardown, "stopRunningRtxBrowserSessions").mockResolvedValue({
      stopped: [],
      failed: [],
    });

    await handleCompleteWorkflowRun({
      runId: run.id,
      status: "completed",
      result: { note: "done", [SNOWBALL_CHECKS_STOPPED_RESULT_KEY]: "from the agent" },
    });
    const stored = JSON.parse(getWorkflowRun(run.id)?.result ?? "{}");
    expect(stored.note).toBe("done");
    expect(stored[SNOWBALL_CHECKS_STOPPED_RESULT_KEY]).toBe(stop);
  });

  it("completes when accepted evidence predates a legitimate employment graph update", async () => {
    const { run } = createSnowballRunWithTarget();
    const contact = createContact(
      { name: "Jane Doe", company: "Clean Coders", title: "Founder" },
      { tag: "agent:create_contact", workflowRunId: run.id, templateId: run.templateId },
    );
    const identity = createIdentity({
      contactId: contact.id,
      platform: "linkedin",
      platformUserId: "jane-doe",
      platformHandle: "jane-doe",
      platformUrl: "https://www.linkedin.com/in/jane-doe/",
    });
    updateWorkflowRun(run.id, {
      result: JSON.stringify({
        _snowballIdentityEvidence: [{
          id: "evidence-jane",
          tokenHash: "server-token-hash",
          workflowRunId: run.id,
          templateId: run.templateId,
          candidateName: "Jane Doe",
          candidateNameKey: "jane doe",
          candidateCompany: "Clean Coders",
          candidateTitle: "Founder",
          platform: "linkedin",
          platformUserId: "jane-doe",
          platformHandle: "jane-doe",
          platformUrl: "https://www.linkedin.com/in/jane-doe/",
          displayName: "Jane Doe",
          headline: "Founder at Clean Coders",
          matchedSignals: ["company:Clean Coders", "title:Founder"],
          browserSessionName: "signals-publish-test",
          pageDigest: "server-page-digest",
          observedAt: Math.floor(Date.now() / 1_000) - 10,
          expiresAt: Math.floor(Date.now() / 1_000) + 890,
          consumedAt: Math.floor(Date.now() / 1_000),
          contactId: contact.id,
          identityId: identity.id,
        }],
      }),
    });
    updateContact(contact.id, {
      company: "Uncle Bob Consulting LLC",
      title: "Founder",
    }, "test:graph-link");

    vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue(
      mockWorkflowCompletedEvent,
    );
    vi.spyOn(workflowCompletionThread, "postWorkflowCompletionThreadMessage").mockResolvedValue({
      posted: true,
    });
    vi.spyOn(resourceTeardown, "stopRunningRtxBrowserSessions").mockResolvedValue({
      stopped: [],
      failed: [],
    });

    const result = await handleCompleteWorkflowRun({
      runId: run.id,
      status: "completed",
      successItems: 1,
      createdContactIds: [contact.id],
    });
    if (!result.success) throw new Error(result.error);

    expect(result.status).toBe("completed");
    expect(JSON.parse(getWorkflowRun(run.id)?.result ?? "{}")).toMatchObject({
      identityEvidenceAudit: {
        passed: true,
        violationCount: 0,
        violations: [],
        auditedIdentityIds: [identity.id],
      },
      snowballCandidates: { committed: 1 },
    });
  });

  it("fails Snowball completion when a run-created LinkedIn identity lacks server evidence", async () => {
    const template = createTemplate({
      name: "Network Snowball",
      templateType: "prospecting",
      status: "active",
      config: JSON.stringify({ networkSnowball: { version: 1 } }),
    });
    const run = createWorkflowRun({
      templateId: template.id,
      workflowType: "search",
      status: "running",
      trigger: "template",
      config: JSON.stringify({ networkSnowball: { version: 1 } }),
    });
    const contact = createContact(
      { name: "Invented Identity" },
      { tag: "agent:create_contact", workflowRunId: run.id, templateId: template.id },
    );
    const identity = createIdentity({
      contactId: contact.id,
      platform: "linkedin",
      platformUserId: "invented-identity",
      platformHandle: "invented-identity",
      platformUrl: "https://www.linkedin.com/in/invented-identity/",
    });

    vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue(
      mockWorkflowCompletedEvent,
    );
    vi.spyOn(workflowCompletionThread, "postWorkflowCompletionThreadMessage").mockResolvedValue({
      posted: true,
    });
    vi.spyOn(resourceTeardown, "stopRunningRtxBrowserSessions").mockResolvedValue({
      stopped: [],
      failed: [],
    });
    vi.spyOn(resourceTeardown, "scheduleWorkflowTerminalSessionRelease").mockReturnValue({
      scheduled: true,
      sessionId: null,
    });

    const result = await handleCompleteWorkflowRun({
      runId: run.id,
      status: "completed",
      successItems: 1,
      createdContactIds: [contact.id],
    });
    if (!result.success) throw new Error(result.error);

    expect(result.status).toBe("failed");
    const stored = getWorkflowRun(run.id)!;
    expect(stored.status).toBe("failed");
    expect(JSON.parse(stored.errors ?? "[]")).toContain(
      `snowball_linkedin_identity_evidence_missing:${identity.id}`,
    );
    expect(JSON.parse(stored.result ?? "{}")).toMatchObject({
      partial: true,
      identityEvidenceAudit: {
        passed: false,
        violationCount: 1,
        violations: [`snowball_linkedin_identity_evidence_missing:${identity.id}`],
        auditedIdentityIds: [identity.id],
      },
      snowballCandidates: { committed: 1 },
    });
  });

  it("fails LinkedIn Snowball completion instead of passing an empty audit for bare contacts", async () => {
    const { run } = createSnowballRunWithTarget();
    const contact = createContact(
      { name: "Bare LinkedIn Candidate", company: "Acme Inc.", title: "Investor" },
      { tag: "agent:create_contact", workflowRunId: run.id, templateId: run.templateId },
    );

    vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue(
      mockWorkflowCompletedEvent,
    );
    vi.spyOn(workflowCompletionThread, "postWorkflowCompletionThreadMessage").mockResolvedValue({
      posted: true,
    });
    vi.spyOn(resourceTeardown, "stopRunningRtxBrowserSessions").mockResolvedValue({
      stopped: [],
      failed: [],
    });
    vi.spyOn(resourceTeardown, "scheduleWorkflowTerminalSessionRelease").mockReturnValue({
      scheduled: true,
      sessionId: null,
    });

    const result = await handleCompleteWorkflowRun({
      runId: run.id,
      status: "completed",
      createdContactIds: [contact.id],
    });
    if (!result.success) throw new Error(result.error);

    expect(result.status).toBe("failed");
    const stored = getWorkflowRun(run.id)!;
    expect(JSON.parse(stored.errors ?? "[]")).toContain(
      `snowball_linkedin_identity_missing:${contact.id}`,
    );
    expect(JSON.parse(stored.result ?? "{}")).toMatchObject({
      partial: true,
      identityEvidenceAudit: {
        passed: false,
        auditedIdentityIds: [],
      },
    });
  });

  it("completes LinkedIn Snowball when the cohort contact was human-promoted from quarantine", async () => {
    const { run } = createSnowballRunWithTarget();
    const candidate = recordSnowballCandidateFailure({
      run,
      candidateName: "Jane Doe",
      candidateCompany: "Acme",
      candidateTitle: "Founder",
      profileUrl: "https://www.linkedin.com/in/jane-doe/",
      reason: "profile_name_missing",
      message: "No visible profile name",
    })!;
    const promoted = promoteSnowballCandidate(candidate.id, { confirmed: true });

    vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue(
      mockWorkflowCompletedEvent,
    );
    vi.spyOn(workflowCompletionThread, "postWorkflowCompletionThreadMessage").mockResolvedValue({
      posted: true,
    });
    vi.spyOn(resourceTeardown, "stopRunningRtxBrowserSessions").mockResolvedValue({
      stopped: [],
      failed: [],
    });
    vi.spyOn(resourceTeardown, "scheduleWorkflowTerminalSessionRelease").mockReturnValue({
      scheduled: true,
      sessionId: null,
    });

    const result = await handleCompleteWorkflowRun({
      runId: run.id,
      status: "completed",
      createdContactIds: [promoted.promotedContactId!],
    });
    if (!result.success) throw new Error(result.error);

    expect(result.status).toBe("completed");
    expect(JSON.parse(getWorkflowRun(run.id)!.result ?? "{}")).toMatchObject({
      identityEvidenceAudit: {
        passed: true,
        auditedIdentityIds: [promoted.promotedIdentityId],
      },
    });
  });

  it("releases the research lease even when browser teardown throws", async () => {
    const { run, leaseId } = createResearchRun("linkedin");
    vi.stubEnv("RTX_API_BASE_URL", "http://127.0.0.1:3001");
    updateWorkflowRun(run.id, {
      config: JSON.stringify({
        ...JSON.parse(run.config!),
        rtxWorkspaceSlug: "signals",
        rtxThreadSlug: "research-thread",
      }),
    });
    vi.spyOn(resourceTeardown, "stopRunningRtxBrowserSessions").mockRejectedValue(
      new Error("teardown exploded"),
    );

    await expect(
      handleCompleteWorkflowRun({ runId: run.id, status: "failed" }),
    ).rejects.toThrow("teardown exploded");
    vi.unstubAllEnvs();
    expect(getSessionLeaseById(leaseId)).toBeUndefined();
  });
});


describe("Snowball browser ownership boundaries (#714)", () => {
  const thread = { workspaceSlug: "signals", threadSlug: "snowball-thread" };
  let sessions: browserSessions.RtxBrowserSessionEntry[];
  let requests: string[];

  beforeEach(() => {
    resetCoreTables();
    vi.restoreAllMocks();
    vi.stubEnv("RTX_API_BASE_URL", "http://127.0.0.1:3001");
    vi.stubEnv("RTX_APP_ID", "synthetic-signals");
    vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent").mockResolvedValue(mockWorkflowCompletedEvent);
    vi.spyOn(workflowCompletionThread, "postWorkflowCompletionThreadMessage").mockResolvedValue({ posted: true });
    vi.spyOn(resourceTeardown, "scheduleWorkflowTerminalSessionRelease").mockReturnValue({ scheduled: true, sessionId: null });
    sessions = [
      { sessionName: "snowball-714-research", running: true, owner: { kind: "agent", ...thread } },
      { sessionName: "signals-publish", running: true, owner: { kind: "agent", ...thread } },
      { sessionName: "event-session", running: true, owner: { kind: "agent", ...thread } },
      { sessionName: "another-thread", running: true, owner: { kind: "agent", ...thread, threadSlug: "other" } },
      { sessionName: "no-owner", running: true },
      { sessionName: "unknown-owner", running: true, owner: { kind: "unknown", ...thread } },
      { sessionName: "another-workspace", running: true, owner: { kind: "agent", ...thread, workspaceSlug: "other" } },
    ];
    requests = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname;
      requests.push(String(url));
      if (path === "/cli/list-browser-sessions") return Response.json({ success: true, sessions });
      if (path.startsWith("/cli/stop-browser-session/")) {
        const name = decodeURIComponent(path.split("/").at(-1)!);
        const session = sessions.find((entry) => entry.sessionName === name);
        if (!session) throw new Error(`Unexpected stop: ${name}`);
        session.running = false;
        return Response.json({ success: true });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  function setupRun(options: { noTarget?: boolean; target?: string; lifecycle?: boolean } = {}) {
    const { run } = createSnowballRunWithTarget();
    const config = JSON.parse(run.config!);
    Object.assign(config, { rtxWorkspaceSlug: thread.workspaceSlug, rtxThreadSlug: thread.threadSlug,
      participantAccess: { enabled: true, browserSessionName: "event-session" } });
    if (options.noTarget) delete config._snowballBrowserTarget;
    else config._snowballBrowserTarget.sessionName = options.target ?? "signals-publish";
    if (options.lifecycle) {
      config.rtxWorkspaceSlug = "legacy-workspace";
      config.rtxThreadSlug = "legacy-thread";
      config.rtxTerminalLifecycle = {
        version: 1,
        dispatch: { generation: 1, attempt: 1, state: "accepted", startedAt: 1,
          routing: { ...thread, runId: run.id, briefPath: "synthetic", message: "synthetic" } },
        cleanup: { requested: false, state: "not_requested", reason: "synthetic", attempt: 0 },
      };
    }
    updateWorkflowRun(run.id, { config: JSON.stringify(config) });
    return run;
  }

  it.each(["completed", "failed"] as const)("stops only owned research on %s, once, keeping borrowed and unrelated sessions", async (status) => {
    const run = setupRun({ lifecycle: true });
    const result = await handleCompleteWorkflowRun({ runId: run.id, status });
    expect(result.success).toBe(true);
    if (!result.success) throw new Error(result.error);
    expect(result.browserSessionTeardown).toEqual({ stopped: ["snowball-714-research"], failed: [] });
    expect(sessions.filter((session) => !session.running).map((session) => session.sessionName)).toEqual(["snowball-714-research"]);
    expect(requests.filter((url) => url.includes("list-browser-sessions"))).toHaveLength(1);
  });

  it("keeps a borrowed target owned by the same thread while stopping research", async () => {
    const run = setupRun({ target: "event-session" });
    const result = await handleCompleteWorkflowRun({ runId: run.id, status: "completed" });
    if (!result.success) throw new Error(result.error);
    expect(result.browserSessionTeardown).toEqual({ stopped: ["snowball-714-research"], failed: [] });
    expect(sessions[2].running).toBe(true);
    expect(requests.filter((url) => url.includes("list-browser-sessions"))).toHaveLength(1);
  });

  it("stops owned research without a browser target", async () => {
    const run = setupRun({ noTarget: true });
    const result = await handleCompleteWorkflowRun({ runId: run.id, status: "completed" });
    if (!result.success) throw new Error(result.error);
    expect(result.browserSessionTeardown).toEqual({ stopped: ["snowball-714-research"], failed: [] });
    expect(requests.filter((url) => url.includes("list-browser-sessions"))).toHaveLength(1);
  });

  it.each([true, false])("makes no browser session requests off loopback (no target: %s)", async (noTarget) => {
    vi.stubEnv("RTX_API_BASE_URL", "https://rtx.example.test");
    const run = setupRun({ noTarget, target: "named-target" });
    sessions.push({ sessionName: "named-target", running: true });
    const result = await handleCompleteWorkflowRun({ runId: run.id, status: "completed" });
    if (!result.success) throw new Error(result.error);
    expect(result.browserSessionTeardown).toEqual({ stopped: [], failed: [] });
    expect(requests).toHaveLength(0);
    expect(sessions[0].running).toBe(true);
  });

  it.each(["pending", "running", "paused"] as const)("stops nothing while another %s run shares the thread", async (status) => {
    const run = setupRun({ target: "named-target" });
    createWorkflowRun({ workflowType: "search", status, trigger: "template",
      config: JSON.stringify({ rtxWorkspaceSlug: `\t${thread.workspaceSlug}\n`, rtxThreadSlug: `\u00a0${thread.threadSlug}\u2003` }) });
    sessions.push({ sessionName: "named-target", running: true });
    const result = await handleCompleteWorkflowRun({ runId: run.id, status: "completed" });
    if (!result.success) throw new Error(result.error);
    expect(result.browserSessionTeardown).toEqual({ stopped: [], failed: [] });
    expect(sessions.every((session) => session.running)).toBe(true);
    expect(requests).toHaveLength(0);
  });
});
