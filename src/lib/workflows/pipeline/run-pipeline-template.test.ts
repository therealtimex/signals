import { beforeEach, describe, expect, it, vi } from "vitest";
import { nanoid } from "nanoid";
import { createContact } from "@/lib/db/queries/contacts";
import { createIdentity } from "@/lib/db/queries/identities";
import { upsertPersona } from "@/lib/db/queries/personas";
import {
  countProfilePipelineBacklog,
  planProfilePipelineRun,
} from "@/lib/db/queries/profile-pipeline-backlog";
import { createTemplate, getTemplate } from "@/lib/db/queries/workflow-templates";
import { createWorkflowRun, getWorkflowRun, listWorkflowSteps, updateWorkflowRun } from "@/lib/db/queries/workflows";
import { getRtxRefsFromRunConfig } from "@/lib/agents/run-template-via-rtx";
import { seedCachedAvatar } from "@/test/profile-pipeline-fixture";
import { db } from "@/lib/db/client";
import { contentItems, contentPosts, platformAccounts } from "@/lib/db/schema";
import { X_ANON_DEFERRED_REASON } from "@/lib/platforms/x/anon-web-constants";
import { PIPELINE_STEP_HANDLERS } from "@/lib/workflows/pipeline/handlers";
import {
  executePipelineRun,
  runPipelineTemplate,
} from "@/lib/workflows/pipeline/run-pipeline-template";
import { validatePipelineConfig } from "@/lib/workflows/pipeline/validate-pipeline-config";
import { resetCoreTables } from "@/test/db";

import type { PipelineConfig } from "@/lib/workflows/pipeline/types";

function seedPlatformAccount() {
  const id = nanoid();
  db.insert(platformAccounts)
    .values({ id, platform: "x", displayName: "@brand", authType: "oauth" })
    .run();
  return id;
}

function seedPersonaOnlyBacklogContact(name: string) {
  const contact = createContact({
    name,
    platform: "x",
    platformUserId: nanoid(),
  });
  createIdentity({
    contactId: contact.id,
    platform: "x",
    platformUserId: nanoid(),
    platformHandle: `handle-${nanoid(6)}`,
    isActive: 1,
    avatarUrl: "https://example.com/avatar.jpg",
  });
  // Persona-only means avatar work is complete, which now means cached locally (#431).
  seedCachedAvatar(contact.id);
  const now = Math.floor(Date.now() / 1000);
  const itemId = nanoid();
  db.insert(contentItems)
    .values({
      id: itemId,
      contactId: contact.id,
      contentType: "post",
      title: "Post",
      body: "Public content",
      status: "published",
    })
    .run();
  db.insert(contentPosts)
    .values({
      id: nanoid(),
      contentItemId: itemId,
      platformAccountId: seedPlatformAccount(),
      publishedAt: now,
      status: "published",
    })
    .run();
  return contact;
}

const pipelineConfig: PipelineConfig = {
  version: 2,
  planner: "contact_profile",
  batchSize: 20,
  filters: { needsAvatar: true, needsPersona: true, personaStale: false },
  steps: [
    { id: "hydrate", executor: "code", handler: "hydrate_x_profiles" },
    { id: "avatar", executor: "code", handler: "enrich_contact_avatars" },
    { id: "persona", executor: "llm", handler: "generate_persona" },
  ],
};

function createPipelineTemplate() {
  return createTemplate({
    name: "Contact profile pipeline",
    description: "Test pipeline",
    templateType: "enrichment",
    status: "active",
    config: JSON.stringify({ pipeline: pipelineConfig }),
    systemPrompt: "",
  });
}

describe("validatePipelineConfig", () => {
  it("rejects agent executor steps", () => {
    const result = validatePipelineConfig({
      ...pipelineConfig,
      steps: [{ id: "discover", executor: "agent", handler: "enrich_contact_avatars" }],
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorCode).toBe("PIPELINE_STEP_UNSUPPORTED");
    }
  });
});

describe("runPipelineTemplate", () => {
  beforeEach(() => {
    resetCoreTables();
    db.delete(platformAccounts).run();
    vi.restoreAllMocks();
  });

  it("returns 201-shaped success with plan and stores RTX refs", async () => {
    vi.spyOn(await import("@/lib/rtx/env"), "isRtxEmbedded").mockReturnValue(true);
    vi.spyOn(await import("@/lib/rtx/cli-provisioning"), "ensureRtxWorkspace").mockResolvedValue(
      "signals",
    );
    vi.spyOn(await import("@/lib/rtx/cli-provisioning"), "createRtxPublishThread").mockResolvedValue(
      "pipeline-thread",
    );

    const template = createPipelineTemplate();
    const contact = createContact({ name: "Pipeline Subject", platform: "x", platformUserId: "u1" });

    const result = await runPipelineTemplate({
      templateId: template.id,
      input: { contactIds: [contact.id] },
      env: { RTX_APP_ID: "app-1", RTX_API_BASE_URL: "http://127.0.0.1:3001" },
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ success: true }), { status: 200 })) as typeof fetch,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;

    expect(result.plan.explicit).toBe(true);
    expect(result.threadPath).toBe("/workspace/signals/t/pipeline-thread");

    const refs = getRtxRefsFromRunConfig(result.workflowRun.config);
    expect(refs).toEqual({
      workspaceSlug: "signals",
      threadSlug: "pipeline-thread",
    });

    await executePipelineRun({
      workflowRunId: result.workflowRunId,
      templateId: template.id,
      pipeline: pipelineConfig,
      plan: result.plan,
      forcePersona: false,
      scheduleDrain: false,
      trigger: "template",
      workspaceSlug: "signals",
      threadSlug: "pipeline-thread",
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ success: true }), { status: 200 })) as typeof fetch,
      env: { RTX_APP_ID: "app-1", RTX_API_BASE_URL: "http://127.0.0.1:3001" },
    });

    const completed = getWorkflowRun(result.workflowRunId);
    expect(completed?.status).toBe("completed");
    expect(completed?.steps.some((s) => s.tool === "profile_pipeline_summary")).toBe(true);
  });

  it("completes the run and records the error when RealTimeX refuses a status note (#646)", async () => {
    vi.spyOn(await import("@/lib/rtx/env"), "isRtxEmbedded").mockReturnValue(true);
    vi.spyOn(await import("@/lib/rtx/cli-provisioning"), "ensureRtxWorkspace").mockResolvedValue(
      "signals",
    );
    vi.spyOn(await import("@/lib/rtx/cli-provisioning"), "createRtxPublishThread").mockResolvedValue(
      "pipeline-thread",
    );
    const refusal =
      "externalSource is adapter-owned provenance and cannot be supplied by CLI callers.";
    const env = { RTX_APP_ID: "app-1", RTX_API_BASE_URL: "http://127.0.0.1:3001" };
    const refusingFetch = vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes("/cli/send-message/")
        ? new Response(JSON.stringify({ success: false, error: refusal }), { status: 400 })
        : new Response(JSON.stringify({ success: true }), { status: 200 }),
    ) as typeof fetch;

    const template = createPipelineTemplate();
    const contact = createContact({ name: "Pipeline Subject", platform: "x", platformUserId: "u1" });
    const result = await runPipelineTemplate({
      templateId: template.id,
      input: { contactIds: [contact.id] },
      waitForCompletion: true,
      env,
      fetchImpl: refusingFetch,
    });
    expect(result.success).toBe(true);
    if (!result.success) return;

    const completed = getWorkflowRun(result.workflowRunId);
    expect(completed?.status).toBe("completed");
    expect(completed?.completedAt).toBeTypeOf("number");
    expect(completed?.steps.some((step) => step.tool === "profile_pipeline_summary")).toBe(true);
    const refusedPosts = vi.mocked(refusingFetch).mock.calls.filter(([url]) =>
      String(url).includes("/cli/send-message/"),
    );
    expect(refusedPosts).toHaveLength(2 + pipelineConfig.steps.length);
    // The end is stored before its report goes out, so that one is a failed step instead.
    expect(JSON.parse(completed?.errors ?? "[]")).toEqual(
      refusedPosts.slice(1).map(() => refusal),
    );
    expect(completed?.steps.find((step) => step.tool === "completion_card")).toMatchObject({ status: "failed", error: refusal });
  });

  it("reuses the template's dedicated thread across runs", async () => {
    vi.spyOn(await import("@/lib/rtx/env"), "isRtxEmbedded").mockReturnValue(true);
    vi.spyOn(await import("@/lib/rtx/cli-provisioning"), "ensureRtxWorkspace").mockResolvedValue(
      "signals",
    );
    const createThread = vi
      .spyOn(await import("@/lib/rtx/cli-provisioning"), "createRtxPublishThread")
      .mockResolvedValue("pipeline-thread");
    vi.spyOn(await import("@/lib/rtx/cli-provisioning"), "getRtxThreadPresence").mockResolvedValue(
      "exists",
    );

    const template = createPipelineTemplate();
    const contact = createContact({ name: "Pipeline Subject", platform: "x", platformUserId: "u1" });
    const runOptions = {
      templateId: template.id,
      input: { contactIds: [contact.id] },
      env: { RTX_APP_ID: "app-1", RTX_API_BASE_URL: "http://127.0.0.1:3001" },
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ success: true }), { status: 200 })) as typeof fetch,
    };

    const first = await runPipelineTemplate(runOptions);
    const second = await runPipelineTemplate(runOptions);

    expect(first.success && second.success).toBe(true);
    expect(createThread).toHaveBeenCalledTimes(1);
    expect(getTemplate(template.id)?.rtxThreadSlug).toBe("pipeline-thread");
    if (!first.success || !second.success) return;
    expect(second.threadPath).toBe(first.threadPath);
  });

  it("labels each run's thread messages with its ordinal", async () => {
    vi.spyOn(await import("@/lib/rtx/env"), "isRtxEmbedded").mockReturnValue(true);
    vi.spyOn(await import("@/lib/rtx/cli-provisioning"), "ensureRtxWorkspace").mockResolvedValue(
      "signals",
    );
    vi.spyOn(await import("@/lib/rtx/cli-provisioning"), "createRtxPublishThread").mockResolvedValue(
      "pipeline-thread",
    );
    vi.spyOn(await import("@/lib/rtx/cli-provisioning"), "getRtxThreadPresence").mockResolvedValue(
      "exists",
    );
    const appended: string[] = [];
    vi.spyOn(await import("@/lib/rtx/runtime-sessions"), "appendRtxThreadMessage").mockImplementation(
      async ({ message }) => {
        appended.push(message);
        return { success: true };
      },
    );

    const template = createPipelineTemplate();
    const contact = createContact({ name: "Pipeline Subject", platform: "x", platformUserId: "u1" });
    const runOptions = {
      templateId: template.id,
      input: { contactIds: [contact.id] },
      waitForCompletion: true,
      env: { RTX_APP_ID: "app-1", RTX_API_BASE_URL: "http://127.0.0.1:3001" },
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ success: true }), { status: 200 })) as typeof fetch,
    };

    await runPipelineTemplate(runOptions);
    await runPipelineTemplate(runOptions);

    const kickoffs = appended.filter((message) =>
      message.includes("backlog **"),
    );
    expect(kickoffs).toHaveLength(2);
    expect(kickoffs[0]).toMatch(/^Run #1 — /);
    expect(kickoffs[1]).toMatch(/^Run #2 — /);
    expect(kickoffs[0]).not.toBe(kickoffs[1]);
    // Step summaries are labelled too, so interleaved runs stay separable. The report at the end names
    // the run by its id, as the kickoff does.
    const reports = appended.filter((message) => message.includes("This is a report from Signals."));
    expect(reports).toHaveLength(2);
    reports.forEach((report, index) => expect(kickoffs[index]).toContain(/^Run (`.+?`): Completed\.$/m.exec(report)![1]));
    expect(appended.filter((message) => !reports.includes(message)).every((message) => /^Run #[12] — /.test(message))).toBe(true);
  });

  it("opens a throwaway thread when freshThread is set, leaving the pointer intact", async () => {
    vi.spyOn(await import("@/lib/rtx/env"), "isRtxEmbedded").mockReturnValue(true);
    vi.spyOn(await import("@/lib/rtx/cli-provisioning"), "ensureRtxWorkspace").mockResolvedValue(
      "signals",
    );
    const createThread = vi
      .spyOn(await import("@/lib/rtx/cli-provisioning"), "createRtxPublishThread")
      .mockResolvedValueOnce("pipeline-thread")
      .mockResolvedValueOnce("one-off-thread");
    vi.spyOn(await import("@/lib/rtx/cli-provisioning"), "getRtxThreadPresence").mockResolvedValue(
      "exists",
    );

    const template = createPipelineTemplate();
    const contact = createContact({ name: "Pipeline Subject", platform: "x", platformUserId: "u1" });
    const runOptions = {
      templateId: template.id,
      input: { contactIds: [contact.id] },
      env: { RTX_APP_ID: "app-1", RTX_API_BASE_URL: "http://127.0.0.1:3001" },
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ success: true }), { status: 200 })) as typeof fetch,
    };

    await runPipelineTemplate(runOptions);
    const isolated = await runPipelineTemplate({ ...runOptions, freshThread: true });

    expect(createThread).toHaveBeenCalledTimes(2);
    // The name says when it began, and counts no contacts, because later batches land there too.
    expect(createThread.mock.calls[1][1]).toMatch(
      new RegExp(`^${createThread.mock.calls[0][1]}: \\d{1,2} \\w+ \\d{2}:\\d{2}$`),
    );
    expect(isolated.success && isolated.threadPath).toBe("/workspace/signals/t/one-off-thread");
    expect(getTemplate(template.id)?.rtxThreadSlug).toBe("pipeline-thread");
  });

  it("uses run input batchSize override instead of template default", async () => {
    for (let i = 0; i < 6; i += 1) {
      seedPersonaOnlyBacklogContact(`Backlog ${i}`);
    }

    const template = createPipelineTemplate();
    const result = await runPipelineTemplate({
      templateId: template.id,
      input: { batchSize: 5 },
    });

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.plan.batchSize).toBe(5);
    expect(result.plan.selectedContactIds).toHaveLength(5);
  });

  it("refuses concurrent non-explicit runs with PIPELINE_RUN_ACTIVE", async () => {
    const template = createPipelineTemplate();

    createWorkflowRun({ templateId: template.id, workflowType: "enrich", status: "running" });

    const second = await runPipelineTemplate({ templateId: template.id });
    expect(second).toEqual({
      success: false,
      error: "A pipeline run is already active for this template",
      errorCode: "PIPELINE_RUN_ACTIVE",
      httpStatus: 409,
    });
  });

  it("allows explicit runs while a background run is active", async () => {
    const template = createPipelineTemplate();
    const contact = createContact({ name: "Explicit Run", platform: "x", platformUserId: "u2" });

    const background = await runPipelineTemplate({ templateId: template.id });
    expect(background.success).toBe(true);

    const explicit = await runPipelineTemplate({
      templateId: template.id,
      input: { contactIds: [contact.id] },
    });
    expect(explicit.success).toBe(true);
  });

  it("sends exactly 3+N aggregate thread messages", async () => {
    const messages: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/cli/send-message/")) {
        const body = JSON.parse(String(init?.body)) as { message?: string };
        if (body.message) messages.push(body.message);
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    });

    const template = createPipelineTemplate();
    const contact = createContact({ name: "Secret Name", email: "secret@example.com" });

    const started = await runPipelineTemplate({
      templateId: template.id,
      input: { contactIds: [contact.id] },
      env: { RTX_APP_ID: "app-1", RTX_API_BASE_URL: "http://127.0.0.1:3001" },
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(started.success).toBe(true);
    if (!started.success) return;
    updateWorkflowRun(started.workflowRunId, {
      config: JSON.stringify({ templateName: template.name, rtxWorkspaceSlug: "signals", rtxThreadSlug: "thread-1" }),
    });

    await executePipelineRun({
      workflowRunId: started.workflowRunId,
      templateId: template.id,
      pipeline: pipelineConfig,
      plan: started.plan,
      forcePersona: false,
      scheduleDrain: false,
      trigger: "template",
      workspaceSlug: "signals",
      threadSlug: "thread-1",
      fetchImpl: fetchImpl as typeof fetch,
      env: { RTX_APP_ID: "app-1", RTX_API_BASE_URL: "http://127.0.0.1:3001" },
    });

    expect(messages).toHaveLength(2 + pipelineConfig.steps.length);
    const combined = messages.join("\n");
    expect(combined).not.toContain("Secret Name");
    expect(combined).not.toContain("secret@example.com");
    expect(combined).toContain("Contact profile pipeline");
    expect(combined).toContain("no_x_identity 1");
    expect(combined).not.toContain("Connect X to enable profile hydration");
    expect(combined).toContain(started.workflowRunId);
  });

  it("keeps hydration updates separate from avatar and persona totals", async () => {
    const contact = createContact({ name: "X user 123" });
    createIdentity({
      contactId: contact.id,
      platform: "x",
      platformUserId: "123",
      avatarUrl: "https://example.com/avatar.jpg",
      isActive: 1,
    });
    const plan = planProfilePipelineRun({ contactIds: [contact.id] });

    vi.spyOn(PIPELINE_STEP_HANDLERS, "hydrate_x_profiles").mockImplementation(
      async (ids, stepCtx) => ({
        stepId: stepCtx.stepId,
        outcomes: ids.map((contactId) => ({ contactId, status: "updated" as const })),
        aborted: false,
      }),
    );
    vi.spyOn(PIPELINE_STEP_HANDLERS, "enrich_contact_avatars").mockImplementation(
      async (ids, stepCtx) => ({
        stepId: stepCtx.stepId,
        outcomes: ids.map((contactId) => ({
          contactId,
          status: "skipped" as const,
          reason: "avatar_present",
        })),
        aborted: false,
      }),
    );
    vi.spyOn(PIPELINE_STEP_HANDLERS, "generate_persona").mockImplementation(
      async (ids, stepCtx) => {
        for (const contactId of ids) {
          upsertPersona({
            contactId,
            archetype: "Builder",
            tone: "Direct",
            summary: "Generated",
            scope: "shared",
          });
        }
        return {
          stepId: stepCtx.stepId,
          outcomes: ids.map((contactId) => ({ contactId, status: "generated" as const })),
          aborted: false,
        };
      },
    );

    const template = createPipelineTemplate();
    const run = createWorkflowRun({
      templateId: template.id,
      workflowType: "enrich",
      status: "running",
      trigger: "template",
      config: "{}",
      startedAt: Math.floor(Date.now() / 1000),
      totalItems: 1,
    });

    await executePipelineRun({
      workflowRunId: run.id,
      templateId: template.id,
      pipeline: pipelineConfig,
      plan,
      forcePersona: false,
      scheduleDrain: false,
      trigger: "template",
      workspaceSlug: null,
      threadSlug: null,
      fetchImpl: fetch,
      env: process.env,
    });

    const result = JSON.parse(getWorkflowRun(run.id)?.result ?? "{}") as Record<string, unknown>;
    expect(result).toMatchObject({
      profilesHydrated: 1,
      avatarsUpdated: 0,
      personasGenerated: 1,
      hydrationOutcomes: { updated: 1, notFound: 0 },
      avatarOutcomes: { updated: 0, gravatarVerified: 0 },
    });
  });

  it("remainingBacklog re-queries and counts contacts entering backlog mid-run", async () => {
    seedPersonaOnlyBacklogContact("Original A");
    seedPersonaOnlyBacklogContact("Original B");

    const plan = planProfilePipelineRun({ batchSize: 1 });
    expect(plan.backlogTotal).toBe(2);
    expect(plan.selectedContactIds).toHaveLength(1);

    vi.spyOn(PIPELINE_STEP_HANDLERS, "enrich_contact_avatars").mockImplementation(
      async (ids, ctx) => ({
        stepId: ctx.stepId,
        outcomes: ids.map((contactId) => ({
          contactId,
          status: "skipped" as const,
          reason: "avatar_present",
        })),
        aborted: false,
      }),
    );

    vi.spyOn(PIPELINE_STEP_HANDLERS, "generate_persona").mockImplementation(
      async (ids, ctx) => {
        seedPersonaOnlyBacklogContact("Mid-run newcomer");
        for (const contactId of ids) {
          upsertPersona({
            contactId,
            archetype: "Founder",
            tone: "Direct",
            summary: "Generated in test",
            scope: "shared",
          });
        }
        return {
          stepId: ctx.stepId,
          outcomes: ids.map((contactId) => ({
            contactId,
            status: "generated" as const,
            detail: { personaWorkflowRunId: "child-mid-run" },
          })),
          aborted: false,
        };
      },
    );

    const template = createPipelineTemplate();
    const run = createWorkflowRun({
      templateId: template.id,
      workflowType: "enrich",
      status: "running",
      trigger: "template",
      config: JSON.stringify({ backlogTotal: plan.backlogTotal }),
      startedAt: Math.floor(Date.now() / 1000),
      totalItems: plan.selectedContactIds.length,
    });

    await executePipelineRun({
      workflowRunId: run.id,
      templateId: template.id,
      pipeline: pipelineConfig,
      plan,
      forcePersona: false,
      scheduleDrain: false,
      trigger: "template",
      workspaceSlug: null,
      threadSlug: null,
      fetchImpl: fetch,
      env: process.env,
    });

    const completed = getWorkflowRun(run.id);
    const result = JSON.parse(completed?.result ?? "{}") as { remainingBacklog?: number };

    expect(result.remainingBacklog).toBe(2);
    expect(result.remainingBacklog).toBe(countProfilePipelineBacklog());
    expect(result.remainingBacklog).not.toBe(plan.backlogTotal - plan.selectedContactIds.length);
  });

  it("records pipeline contact steps with spread timestamps and durations", async () => {
    const contactA = createContact({ name: "Contact A" });
    const contactB = createContact({ name: "Contact B" });
    const plan = planProfilePipelineRun({ contactIds: [contactA.id, contactB.id] });

    const template = createPipelineTemplate();
    const startedAt = Math.floor(Date.now() / 1000);
    const baseMs = startedAt * 1000;
    const run = createWorkflowRun({
      templateId: template.id,
      workflowType: "enrich",
      status: "running",
      trigger: "template",
      config: "{}",
      startedAt,
      totalItems: 2,
    });

    vi.spyOn(PIPELINE_STEP_HANDLERS, "hydrate_x_profiles").mockImplementation(
      async (ids, ctx) => {
        const outcomes = ids.map((contactId) => ({
          contactId,
          status: "skipped" as const,
          reason: "x_not_connected",
        }));
        for (const [index, outcome] of outcomes.entries()) {
          ctx.recordContactOutcome?.(outcome, {
            durationMs: 0,
            completedAtMs: baseMs + 1_000 + index * 500,
          });
        }
        return { stepId: ctx.stepId, outcomes, aborted: false };
      },
    );
    vi.spyOn(PIPELINE_STEP_HANDLERS, "enrich_contact_avatars").mockImplementation(
      async (ids, ctx) => {
        const outcomes = [];
        for (const [index, contactId] of ids.entries()) {
          const outcome = {
            contactId,
            status: "skipped" as const,
            reason: "avatar_present",
          };
          outcomes.push(outcome);
          ctx.recordContactOutcome?.(outcome, {
            durationMs: 30,
            completedAtMs: baseMs + 5_000 + index * 500,
          });
        }
        return { stepId: ctx.stepId, outcomes, aborted: false };
      },
    );
    vi.spyOn(PIPELINE_STEP_HANDLERS, "generate_persona").mockImplementation(
      async (ids, ctx) => {
        const outcomes = ids.map((contactId) => ({
          contactId,
          status: "skipped" as const,
          reason: "not_eligible",
        }));
        for (const [index, outcome] of outcomes.entries()) {
          ctx.recordContactOutcome?.(outcome, {
            durationMs: 120,
            completedAtMs: baseMs + 10_000 + index * 500,
          });
        }
        return { stepId: ctx.stepId, outcomes, aborted: false };
      },
    );

    await executePipelineRun({
      workflowRunId: run.id,
      templateId: template.id,
      pipeline: pipelineConfig,
      plan,
      forcePersona: false,
      scheduleDrain: false,
      trigger: "template",
      workspaceSlug: null,
      threadSlug: null,
      fetchImpl: fetch,
      env: process.env,
    });

    const toolSteps = listWorkflowSteps(run.id).filter((step) => step.stepType === "tool_call");
    const summarySteps = listWorkflowSteps(run.id).filter(
      (step) => step.tool === "profile_pipeline_step_summary",
    );

    expect(toolSteps).toHaveLength(6);
    expect(new Set(toolSteps.map((step) => step.createdAt)).size).toBeGreaterThan(1);
    expect(toolSteps.every((step) => (step.durationMs ?? 0) >= 0)).toBe(true);
    expect(toolSteps.some((step) => (step.durationMs ?? 0) > 0)).toBe(true);
    expect(toolSteps[toolSteps.length - 1]?.createdAt ?? 0).toBeGreaterThan(
      toolSteps[0]?.createdAt ?? 0,
    );
    expect(summarySteps.every((step) => (step.durationMs ?? 0) >= 0)).toBe(true);
  });

  it("executes configured steps contact-by-contact with same-contact handoff", async () => {
    const contactA = createContact({ name: "Contact-major A" });
    const contactB = createContact({ name: "Contact-major B" });
    const contactIds = [contactA.id, contactB.id];
    const plan = planProfilePipelineRun({ contactIds });
    const order: string[] = [];
    const hydrated = new Set<string>();

    vi.spyOn(PIPELINE_STEP_HANDLERS, "hydrate_x_profiles").mockImplementation(
      async (ids, ctx) => {
        expect(ids).toHaveLength(1);
        const contactId = ids[0]!;
        order.push(`hydrate:${contactId}`);
        hydrated.add(contactId);
        return {
          stepId: ctx.stepId,
          outcomes: [{ contactId, status: "updated" }],
          aborted: false,
        };
      },
    );
    vi.spyOn(PIPELINE_STEP_HANDLERS, "enrich_contact_avatars").mockImplementation(
      async (ids, ctx) => {
        const contactId = ids[0]!;
        expect(hydrated.has(contactId)).toBe(true);
        order.push(`avatar:${contactId}`);
        return {
          stepId: ctx.stepId,
          outcomes: [{ contactId, status: "skipped", reason: "avatar_present" }],
          aborted: false,
        };
      },
    );
    vi.spyOn(PIPELINE_STEP_HANDLERS, "generate_persona").mockImplementation(
      async (ids, ctx) => {
        const contactId = ids[0]!;
        expect(hydrated.has(contactId)).toBe(true);
        order.push(`persona:${contactId}`);
        return {
          stepId: ctx.stepId,
          outcomes: [{ contactId, status: "skipped", reason: "not_eligible" }],
          aborted: false,
        };
      },
    );

    const template = createPipelineTemplate();
    const run = createWorkflowRun({
      templateId: template.id,
      workflowType: "enrich",
      status: "running",
      trigger: "template",
      config: "{}",
      startedAt: Math.floor(Date.now() / 1000),
      totalItems: contactIds.length,
    });

    await executePipelineRun({
      workflowRunId: run.id,
      templateId: template.id,
      pipeline: pipelineConfig,
      plan,
      forcePersona: false,
      scheduleDrain: false,
      trigger: "template",
      workspaceSlug: null,
      threadSlug: null,
      fetchImpl: fetch,
      env: process.env,
    });

    expect(order).toEqual([
      `hydrate:${contactA.id}`,
      `avatar:${contactA.id}`,
      `persona:${contactA.id}`,
      `hydrate:${contactB.id}`,
      `avatar:${contactB.id}`,
      `persona:${contactB.id}`,
    ]);
    expect(
      listWorkflowSteps(run.id)
        .filter((step) => step.stepType === "tool_call")
        .map((step) => `${step.tool}:${step.contactId}`),
    ).toEqual([
      `x_profile_hydrate:${contactA.id}`,
      `avatar_enrich:${contactA.id}`,
      `generate_persona:${contactA.id}`,
      `x_profile_hydrate:${contactB.id}`,
      `avatar_enrich:${contactB.id}`,
      `generate_persona:${contactB.id}`,
    ]);
  });

  it("keeps cooldown-deferred contacts in backlog without running downstream steps", async () => {
    const contact = createContact({ name: "X user 193" });
    createIdentity({
      contactId: contact.id,
      platform: "x",
      platformUserId: "193",
      isActive: 1,
    });
    const plan = planProfilePipelineRun({ contactIds: [contact.id] });

    vi.spyOn(PIPELINE_STEP_HANDLERS, "hydrate_x_profiles").mockImplementation(
      async (ids, ctx) => ({
        stepId: ctx.stepId,
        outcomes: ids.map((contactId) => ({
          contactId,
          status: "skipped" as const,
          reason: X_ANON_DEFERRED_REASON,
        })),
        aborted: false,
      }),
    );
    const avatar = vi.spyOn(PIPELINE_STEP_HANDLERS, "enrich_contact_avatars");
    const persona = vi.spyOn(PIPELINE_STEP_HANDLERS, "generate_persona");

    const template = createPipelineTemplate();
    const run = createWorkflowRun({
      templateId: template.id,
      workflowType: "enrich",
      status: "running",
      trigger: "template",
      config: "{}",
      startedAt: Math.floor(Date.now() / 1000),
      totalItems: 1,
    });

    await executePipelineRun({
      workflowRunId: run.id,
      templateId: template.id,
      pipeline: pipelineConfig,
      plan,
      forcePersona: false,
      scheduleDrain: false,
      trigger: "template",
      workspaceSlug: null,
      threadSlug: null,
      fetchImpl: fetch,
      env: process.env,
    });

    // A deferred hydration must not withhold unrelated work: the avatar and persona steps do not
    // depend on X hydration, and hydration is not a backlog criterion (#436).
    expect(avatar).toHaveBeenCalled();
    expect(persona).toHaveBeenCalled();
    expect(
      listWorkflowSteps(run.id)
        .filter((step) => step.stepType === "tool_call")
        .map((step) => `${step.tool}:${step.contactId}`),
    ).toContain(`x_profile_hydrate:${contact.id}`);
    expect(JSON.parse(getWorkflowRun(run.id)?.result ?? "{}")).toMatchObject({
      processed: 1,
      skipped: { x_web_deferred: 1 },
      // The stalled breaker now explains itself in the run record.
      hydrationOutcomes: { deferred: 1 },
    });
  });

  it("counts deferred contacts as processed before a global handler abort", async () => {
    const contacts = ["Abort A", "Abort B", "Abort C"].map((name) => createContact({ name }));
    const contactIds = contacts.map((contact) => contact.id);
    const plan = planProfilePipelineRun({ contactIds });
    const visited: string[] = [];

    vi.spyOn(PIPELINE_STEP_HANDLERS, "hydrate_x_profiles").mockImplementation(
      async (ids, ctx) => ({
        stepId: ctx.stepId,
        outcomes: ids.map((contactId) => contactId === contactIds[0]
          ? {
              contactId,
              status: "skipped" as const,
              reason: X_ANON_DEFERRED_REASON,
            }
          : { contactId, status: "updated" as const }),
        aborted: false,
      }),
    );
    vi.spyOn(PIPELINE_STEP_HANDLERS, "enrich_contact_avatars").mockImplementation(
      async (ids, ctx) => ({
        stepId: ctx.stepId,
        outcomes: ids.map((contactId) => ({
          contactId,
          status: "skipped" as const,
          reason: "avatar_present",
        })),
        aborted: false,
      }),
    );
    vi.spyOn(PIPELINE_STEP_HANDLERS, "generate_persona").mockImplementation(
      async (ids, ctx) => {
        const contactId = ids[0]!;
        visited.push(contactId);
        const aborted = contactId === contactIds[1];
        return {
          stepId: ctx.stepId,
          outcomes: [{
            contactId,
            status: aborted ? "failed" : "skipped",
            reason: aborted ? "LLM provider unavailable" : "not_eligible",
          }],
          aborted,
          ...(aborted ? { abortReason: "LLM provider unavailable" } : {}),
        };
      },
    );

    const template = createPipelineTemplate();
    const run = createWorkflowRun({
      templateId: template.id,
      workflowType: "enrich",
      status: "running",
      trigger: "template",
      config: "{}",
      startedAt: Math.floor(Date.now() / 1000),
      totalItems: contactIds.length,
    });

    await executePipelineRun({
      workflowRunId: run.id,
      templateId: template.id,
      pipeline: pipelineConfig,
      plan,
      forcePersona: false,
      scheduleDrain: false,
      trigger: "template",
      workspaceSlug: null,
      threadSlug: null,
      fetchImpl: fetch,
      env: process.env,
    });

    // The deferred contact now reaches persona too — deferral no longer ends its work (#436) —
    // and the abort on the second contact still leaves the third untouched.
    expect(visited).toEqual([contactIds[0], contactIds[1]]);
    const completed = getWorkflowRun(run.id);
    expect(completed?.processedItems).toBe(2);
    expect(JSON.parse(completed?.result ?? "{}")).toMatchObject({
      selected: 3,
      processed: 2,
      aborted: 1,
      failed: 1,
    });
  });

  it("runs deferred cleanup when contact-major execution throws", async () => {
    const contact = createContact({ name: "Cleanup contact" });
    const plan = planProfilePipelineRun({ contactIds: [contact.id] });
    const cleanup = vi.fn(async () => undefined);

    vi.spyOn(PIPELINE_STEP_HANDLERS, "hydrate_x_profiles").mockImplementation(
      async (ids, ctx) => {
        ctx.runScope?.deferCleanup(cleanup);
        return {
          stepId: ctx.stepId,
          outcomes: [{ contactId: ids[0]!, status: "skipped", reason: "no_x_identity" }],
          aborted: false,
        };
      },
    );
    vi.spyOn(PIPELINE_STEP_HANDLERS, "enrich_contact_avatars").mockRejectedValue(
      new Error("avatar handler failed"),
    );

    const template = createPipelineTemplate();
    const run = createWorkflowRun({
      templateId: template.id,
      workflowType: "enrich",
      status: "running",
      trigger: "template",
      config: "{}",
      startedAt: Math.floor(Date.now() / 1000),
      totalItems: 1,
    });

    await expect(executePipelineRun({
      workflowRunId: run.id,
      templateId: template.id,
      pipeline: pipelineConfig,
      plan,
      forcePersona: false,
      scheduleDrain: false,
      trigger: "template",
      workspaceSlug: null,
      threadSlug: null,
      fetchImpl: fetch,
      env: process.env,
    })).rejects.toThrow("avatar handler failed");
    expect(cleanup).toHaveBeenCalledOnce();
  });
});
