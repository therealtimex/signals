import { beforeEach, describe, expect, it, vi } from "vitest";

// #612: start_workflow must route a template as the run route does (deploy-only refused, pipeline
// in-process, everything else through RealTimeX) and must honour or refuse targetContactIds and
// parentWorkflowId instead of dropping them.

const mocks = vi.hoisted(() => ({
  embedded: false,
  runTemplateViaRtx: vi.fn(),
  ensureRtxWorkspace: vi.fn(),
  getOrCreateTemplateThread: vi.fn(),
  appendRtxThreadMessage: vi.fn(),
  getRtxThread: vi.fn(),
}));

vi.mock("@/lib/rtx/env", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/rtx/env")>(),
  isRtxEmbedded: () => mocks.embedded,
}));

vi.mock("@/lib/agents/run-template-via-rtx", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/agents/run-template-via-rtx")>(),
  runTemplateViaRtx: mocks.runTemplateViaRtx,
}));

vi.mock("@/lib/rtx/cli-provisioning", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/rtx/cli-provisioning")>(),
  ensureRtxWorkspace: mocks.ensureRtxWorkspace,
  getRtxThread: mocks.getRtxThread,
}));

vi.mock("@/lib/rtx/template-thread", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/rtx/template-thread")>(),
  getOrCreateTemplateThread: mocks.getOrCreateTemplateThread,
}));

vi.mock("@/lib/rtx/runtime-sessions", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/rtx/runtime-sessions")>(),
  appendRtxThreadMessage: mocks.appendRtxThreadMessage,
}));

import { NextRequest } from "next/server";
import { POST as runTemplateRoute } from "@/app/api/workflows/templates/[id]/run/route";
import { handleStartWorkflow } from "@/lib/agent-tools/handlers";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { AgentToolError } from "@/lib/agent-tools/types";
import { getPendingProfilePipelineDrainJobId } from "@/lib/db/profile-pipeline-drain";
import { seedActiveIdentity, seedCachedAvatar, seedSharedPersona } from "@/test/profile-pipeline-fixture";
import { createContact } from "@/lib/db/queries/contacts";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { createWorkflowRun, getWorkflowRun, listWorkflowRuns } from "@/lib/db/queries/workflows";
import { PIPELINE_STEP_HANDLERS } from "@/lib/workflows/pipeline/handlers";
import type { PipelineConfig } from "@/lib/workflows/pipeline/types";
import {
  SNOWBALL_SEED_SCOUT_CONFIG_KEY,
  SNOWBALL_SEED_SCOUT_EXECUTION_KIND,
} from "@/lib/workflows/snowball-seed-scout";
import { buildAgentWorkflowBrief } from "@/lib/workflows/template-brief";
import { resetCoreTables } from "@/test/db";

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

function createPipelineTemplate(pipeline = pipelineConfig) {
  return createTemplate({
    name: "Contact profile pipeline",
    description: "Test pipeline",
    templateType: "enrichment",
    status: "active",
    config: JSON.stringify({ pipeline }),
    systemPrompt: "",
  });
}

function createDeployOnlyTemplate() {
  return createTemplate({
    name: "Snowball seed scout",
    templateType: "prospecting",
    status: "active",
    config: JSON.stringify({
      [SNOWBALL_SEED_SCOUT_CONFIG_KEY]: { executionKind: SNOWBALL_SEED_SCOUT_EXECUTION_KIND },
    }),
  });
}

function createAgentTemplate() {
  return createTemplate({
    name: "Agent workflow",
    templateType: "prospecting",
    status: "active",
    config: "{}",
  });
}

/** Stub every pipeline step so no step reaches the network; record the ids each one is given. */
function stubPipelineSteps(): Record<string, string[][]> {
  const calls: Record<string, string[][]> = {};
  for (const handler of Object.keys(PIPELINE_STEP_HANDLERS)) {
    calls[handler] = [];
    vi.spyOn(PIPELINE_STEP_HANDLERS, handler).mockImplementation(async (ids, ctx) => {
      calls[handler].push([...ids]);
      return {
        stepId: ctx.stepId,
        outcomes: ids.map((contactId) => ({ contactId, status: "skipped" as const, reason: "stub" })),
        aborted: false,
      };
    });
  }
  return calls;
}

async function rejectionOf(promise: Promise<unknown>): Promise<AgentToolError> {
  const error = await promise.then(() => null, (err: unknown) => err);
  expect(error).toBeInstanceOf(AgentToolError);
  return error as AgentToolError;
}

async function waitForRunToSettle(runId: string) {
  await vi.waitFor(() => {
    expect(getWorkflowRun(runId)?.status).not.toBe("running");
  });
}

describe("start_workflow routing (#612)", () => {
  beforeEach(() => {
    resetCoreTables();
    vi.restoreAllMocks();
    mocks.embedded = false;
    mocks.runTemplateViaRtx.mockReset();
    mocks.ensureRtxWorkspace.mockReset().mockResolvedValue("signals");
    mocks.getOrCreateTemplateThread.mockReset().mockResolvedValue({ threadSlug: "pipeline-thread" });
    mocks.appendRtxThreadMessage.mockReset().mockResolvedValue({ success: true });
  });

  for (const embedded of [true, false]) {
    const where = embedded ? "embedded in RealTimeX" : "standalone";

    it(`refuses a deploy-only template with the run route's deploy_only_template (${where})`, async () => {
      mocks.embedded = embedded;
      const template = createDeployOnlyTemplate();

      const response = await runTemplateRoute(
        new NextRequest(`http://127.0.0.1:3000/api/workflows/templates/${template.id}/run`, {
          method: "POST",
          body: JSON.stringify({}),
        }),
        { params: Promise.resolve({ id: template.id }) },
      );
      const body = await response.json() as Record<string, unknown>;
      const error = await rejectionOf(handleStartWorkflow({ templateId: template.id }));

      expect(response.status).toBe(400);
      expect(body.errorCode).toBe("deploy_only_template");
      expect(error.code).toBe("VALIDATION_ERROR");
      expect(error.message).toBe(body.error);
      expect(error.details).toEqual({
        reason: "deploy_only_template",
        errorCode: "deploy_only_template",
        httpStatus: 400,
        templateId: template.id,
      });
      expect(mocks.runTemplateViaRtx).not.toHaveBeenCalled();
      expect(listWorkflowRuns({ templateId: template.id }).total).toBe(0);
    });

    it(`runs a pipeline template in-process and returns its run id and status (${where})`, async () => {
      mocks.embedded = embedded;
      const template = createPipelineTemplate();
      const contact = createContact({ name: "Pipeline contact", platform: "x", platformUserId: "pc-1" });
      const steps = stubPipelineSteps();

      const result = await handleStartWorkflow({
        templateId: template.id,
        config: { contactIds: [contact.id] },
      }) as Record<string, unknown>;

      expect(mocks.runTemplateViaRtx).not.toHaveBeenCalled();
      expect(result.status).toBe("running");
      const runId = result.runId as string;
      const run = getWorkflowRun(runId);
      expect(run?.templateId).toBe(template.id);
      expect(JSON.parse(run?.config ?? "{}")).toMatchObject({
        pipeline: { planner: "contact_profile" },
        selectedContactIds: [contact.id],
      });
      expect(result.pipeline).toEqual({
        backlogTotal: 1,
        batchSize: 1,
        selectedContactIds: [contact.id],
      });
      if (embedded) {
        expect(result.threadPath).toBe("/workspace/signals/t/pipeline-thread");
      } else {
        expect(result.threadPath).toBeUndefined();
      }
      await waitForRunToSettle(runId);
      expect(steps.hydrate_x_profiles).toEqual([[contact.id]]);
      expect(listWorkflowRuns({ templateId: template.id }).total).toBe(1);
    });
  }

  it("runs one batch without scheduling a drain when the template enables it", async () => {
    const template = createPipelineTemplate({ ...pipelineConfig, batchSize: 1, scheduleDrain: true });
    for (const name of ["First", "Second"]) {
      const contact = createContact({ name, platform: "x", platformUserId: name });
      seedActiveIdentity(contact.id);
      seedSharedPersona(contact.id);
    }
    stubPipelineSteps();
    vi.spyOn(PIPELINE_STEP_HANDLERS, "enrich_contact_avatars").mockImplementation(async (ids, ctx) => {
      ids.forEach(seedCachedAvatar);
      return {
        stepId: ctx.stepId,
        outcomes: ids.map((contactId) => ({ contactId, status: "updated" as const })),
        aborted: false,
      };
    });

    const { runId } = await handleStartWorkflow({ templateId: template.id });
    await waitForRunToSettle(runId);
    expect(JSON.parse(getWorkflowRun(runId)?.result ?? "{}")).toMatchObject({
      cleared: 1,
      remainingBacklog: 1,
    });
    expect(getPendingProfilePipelineDrainJobId(template.id)).toBeNull();
  });

  it.each([["ends", "Completed."], ["breaks off", "Failed. The reason is on the run page."]])(
    "a pipeline run that %s reports once to its conversation and to the caller's (#556)", async (how, state) => {
      mocks.embedded = true;
      mocks.getRtxThread.mockResolvedValue({ presence: "exists" });
      const template = createPipelineTemplate();
      const contact = createContact({ name: "Lee Probe", platform: "x", platformUserId: "lee" });
      stubPipelineSteps();
      if (how === "breaks off") {
        vi.spyOn(PIPELINE_STEP_HANDLERS, "generate_persona").mockRejectedValue(new Error("Lee Probe can't be read"));
      }
      const statusWhenSent: Array<string | undefined> = [];
      mocks.appendRtxThreadMessage.mockImplementation(async ({ message }: { message: string }) => {
        const id = /^Run `(.+?)`: /m.exec(message)?.[1];
        if (id) statusWhenSent.push(getWorkflowRun(id)?.status);
        return { success: true };
      });
      const answer = await handleStartWorkflow({
        templateId: template.id, targetContactIds: [contact.id], replyThread: { threadSlug: "caller" },
      });
      expect(answer).toMatchObject({ replyThread: { reportGoesTo: "reply_thread" } });
      await vi.waitFor(() => expect(statusWhenSent).toHaveLength(2));

      const sent = mocks.appendRtxThreadMessage.mock.calls.map(([input]) => input as { threadSlug: string; message: string });
      const reports = sent.filter(({ message }) => message.includes("This is a report from Signals."));
      expect(reports.map(({ threadSlug }) => threadSlug)).toEqual(["pipeline-thread", "caller"]);
      for (const { message } of reports) expect(message).toContain(`Run \`${answer.runId}\`: ${state}\n`);
      expect(statusWhenSent).toEqual(Array(2).fill(how === "ends" ? "completed" : "failed"));
      expect(sent.filter(({ threadSlug }) => threadSlug === "caller")).toHaveLength(1);
      expect(JSON.stringify(sent)).not.toContain("Lee Probe");
    });

  it.each([
    ["outside RealTimeX", false],
    ["when the run can't set up its own conversation", true],
  ])("a pipeline run starts without `replyThread` in the answer and without a report %s (#556)", async (_, embedded) => {
    mocks.embedded = embedded;
    mocks.ensureRtxWorkspace.mockRejectedValue(new Error("RealTimeX doesn't answer"));
    const template = createPipelineTemplate();
    const contact = createContact({ name: "Lee Probe", platform: "x", platformUserId: "lee" });
    stubPipelineSteps();
    const answer = await handleStartWorkflow({
      templateId: template.id, targetContactIds: [contact.id], replyThread: { threadSlug: "caller" },
    });
    expect(answer).toMatchObject({ runId: expect.any(String), status: "running" });
    expect(answer).not.toHaveProperty("replyThread");
    expect(answer).not.toHaveProperty("threadPath");
    await vi.waitFor(() => expect(getWorkflowRun(answer.runId as string)?.status).toBe("completed"));
    expect(mocks.getRtxThread).not.toHaveBeenCalled();
    expect(mocks.appendRtxThreadMessage).not.toHaveBeenCalled();
    expect(mocks.ensureRtxWorkspace).toHaveBeenCalledTimes(embedded ? 1 : 0);
  });

  it("refuses explicit scheduleDrain before recording a pipeline run", async () => {
    const template = createPipelineTemplate();
    stubPipelineSteps();
    const error = await rejectionOf(handleStartWorkflow({
      templateId: template.id,
      config: { scheduleDrain: true },
    }));
    expect(error.code).toBe("VALIDATION_ERROR");
    expect(error.message).toContain("scheduleDrain");
    expect(listWorkflowRuns({ templateId: template.id }).total).toBe(0);
    expect(getPendingProfilePipelineDrainJobId(template.id)).toBeNull();
  });

  it("returns a pipeline refusal as the run route does", async () => {
    const template = createPipelineTemplate();
    stubPipelineSteps();

    const response = await runTemplateRoute(
      new NextRequest(`http://127.0.0.1:3000/api/workflows/templates/${template.id}/run`, {
        method: "POST",
        body: JSON.stringify({ config: { contactIds: ["missing-contact"] } }),
      }),
      { params: Promise.resolve({ id: template.id }) },
    );
    const body = await response.json() as Record<string, unknown>;
    const error = await rejectionOf(handleStartWorkflow({
      templateId: template.id,
      config: { contactIds: ["missing-contact"] },
    }));

    expect(response.status).toBe(400);
    expect(error.code).toBe("VALIDATION_ERROR");
    expect(error.message).toBe(body.error);
    expect(error.details).toEqual({
      reason: "pipeline_run_refused",
      errorCode: body.errorCode,
      httpStatus: 400,
      details: body.details,
    });
    expect(listWorkflowRuns({ templateId: template.id }).total).toBe(0);
  });

  it("scopes a pipeline run to targetContactIds only", async () => {
    const template = createPipelineTemplate();
    const chosen = createContact({ name: "Chosen", platform: "x", platformUserId: "chosen-1" });
    const other = createContact({ name: "Other", platform: "x", platformUserId: "other-1" });
    const steps = stubPipelineSteps();

    const result = await handleStartWorkflow({
      templateId: template.id,
      targetContactIds: [chosen.id],
    }) as Record<string, unknown>;

    const runId = result.runId as string;
    expect(JSON.parse(getWorkflowRun(runId)?.config ?? "{}")).toMatchObject({
      explicit: true,
      selectedContactIds: [chosen.id],
    });
    await waitForRunToSettle(runId);
    for (const handler of Object.keys(steps)) {
      for (const ids of steps[handler]) {
        expect(ids).toEqual([chosen.id]);
        expect(ids).not.toContain(other.id);
      }
    }
    expect(steps.hydrate_x_profiles).toHaveLength(1);
  });

  it("refuses targetContactIds that disagree with a pipeline's config.contactIds", async () => {
    const template = createPipelineTemplate();
    const first = createContact({ name: "First", platform: "x", platformUserId: "first-1" });
    const second = createContact({ name: "Second", platform: "x", platformUserId: "second-1" });
    stubPipelineSteps();

    const error = await rejectionOf(handleStartWorkflow({
      templateId: template.id,
      config: { contactIds: [first.id] },
      targetContactIds: [second.id],
    }));

    expect(error.code).toBe("VALIDATION_ERROR");
    expect(error.message).toContain("targetContactIds");
    expect(listWorkflowRuns({ templateId: template.id }).total).toBe(0);
  });

  it("refuses more targetContactIds than one pipeline run takes, instead of dropping some", async () => {
    const template = createPipelineTemplate();
    stubPipelineSteps();
    const ids = Array.from({ length: 51 }, (_, index) =>
      createContact({ name: `Many ${index}`, platform: "x", platformUserId: `many-${index}` }).id);

    const error = await rejectionOf(handleStartWorkflow({ templateId: template.id, targetContactIds: ids }));

    expect(error.code).toBe("VALIDATION_ERROR");
    expect(error.details).toMatchObject({
      reason: "too_many_target_contact_ids",
      parameter: "targetContactIds",
      max: 50,
    });
    expect(listWorkflowRuns({ templateId: template.id }).total).toBe(0);
  });

  it("scopes an agent template's run config and brief to targetContactIds", async () => {
    mocks.embedded = true;
    const template = createAgentTemplate();
    const chosen = createContact({ name: "Chosen", platform: "x", platformUserId: "chosen-2" });
    const other = createContact({ name: "Other", platform: "x", platformUserId: "other-2" });
    mocks.runTemplateViaRtx.mockResolvedValue({
      success: true,
      workflowRunId: "run-scoped",
      workspaceSlug: "signals",
      threadSlug: "thread-scoped",
      threadPath: "/workspace/signals/t/thread-scoped",
      threadResolution: { created: true },
      workflowRun: { workflowType: "search" },
    });

    await handleStartWorkflow({
      templateId: template.id,
      config: { maxContacts: 3 },
      targetContactIds: [chosen.id, chosen.id],
    });

    expect(mocks.runTemplateViaRtx).toHaveBeenCalledOnce();
    const launched = mocks.runTemplateViaRtx.mock.calls[0][0] as { config: Record<string, unknown> };
    expect(launched.config).toEqual({ maxContacts: 3, targetContactIds: [chosen.id] });
    const brief = buildAgentWorkflowBrief({
      template: { ...template, systemPrompt: null, targetPersona: null },
      workflowRunId: "run-scoped",
      config: launched.config,
      signalsBaseUrl: "http://127.0.0.1:3000",
    });
    expect(brief).toContain(chosen.id);
    expect(brief).not.toContain(other.id);
  });

  it("refuses unknown targetContactIds before anything is recorded", async () => {
    mocks.embedded = true;
    const template = createAgentTemplate();

    const error = await rejectionOf(handleStartWorkflow({
      templateId: template.id,
      targetContactIds: ["no-such-contact"],
    }));

    expect(error.code).toBe("VALIDATION_ERROR");
    expect(error.message).toBe("targetContactIds names contacts that do not exist: no-such-contact");
    expect(error.details).toEqual({
      reason: "invalid_target_contact_ids",
      parameter: "targetContactIds",
      contactIds: ["no-such-contact"],
      unknownCount: 1,
      truncated: false,
    });
    expect(mocks.runTemplateViaRtx).not.toHaveBeenCalled();
    expect(listWorkflowRuns({ templateId: template.id }).total).toBe(0);
  });

  // #660: a large cohort with few known contacts used to echo every unknown id twice (about 1 MB
  // for 40,000 ids). 20 ids of up to 36 characters (a UUID), listed in the message and in details,
  // are about 1.6 KB, plus fixed text; 4 KB bounds that with room and stays independent of the
  // cohort's size.
  const REFUSAL_BYTE_LIMIT = 4_096;

  function refusalBytes(error: AgentToolError): number {
    return Buffer.byteLength(JSON.stringify({ message: error.message, details: error.details }), "utf8");
  }

  it("bounds a refusal for three 100,000-character targetContactIds in both message and details", async () => {
    mocks.embedded = true;
    const template = createAgentTemplate();
    const ids = ["a", "b", "c"].map((character) => character.repeat(100_000));
    const error = await rejectionOf(invokeAgentTool("start_workflow", {
      templateId: template.id,
      targetContactIds: ids,
    }));

    expect(error.code).toBe("VALIDATION_ERROR");
    expect(refusalBytes(error)).toBeLessThanOrEqual(REFUSAL_BYTE_LIMIT);
    const echoes = ["a", "b", "c"].map((character) => `${character.repeat(59)}…`);
    expect(error.message).toBe(`targetContactIds names contacts that do not exist: ${echoes.join(", ")}`);
    expect(error.details).toEqual({
      reason: "invalid_target_contact_ids",
      parameter: "targetContactIds",
      contactIds: echoes,
      unknownCount: 3,
      truncated: false,
    });
    expect(mocks.runTemplateViaRtx).not.toHaveBeenCalled();
    expect(listWorkflowRuns({ templateId: template.id }).total).toBe(0);
  });

  it("bounds huge config.contactIds in the pipeline tool refusal and template run response", async () => {
    const template = createPipelineTemplate();
    stubPipelineSteps();
    const ids = ["a", "b", "c"].map((character) => character.repeat(100_000));
    const error = await rejectionOf(invokeAgentTool("start_workflow", {
      templateId: template.id,
      config: { contactIds: ids },
    }));
    const response = await runTemplateRoute(
      new NextRequest(`http://127.0.0.1:3000/api/workflows/templates/${template.id}/run`, {
        method: "POST",
        body: JSON.stringify({ config: { contactIds: ids } }),
      }),
      { params: Promise.resolve({ id: template.id }) },
    );
    const body = await response.json() as Record<string, unknown>;

    expect(error.code).toBe("VALIDATION_ERROR");
    expect(refusalBytes(error)).toBeLessThanOrEqual(REFUSAL_BYTE_LIMIT);
    expect(Buffer.byteLength(JSON.stringify(body), "utf8")).toBeLessThanOrEqual(REFUSAL_BYTE_LIMIT);
    const echoes = ["a", "b", "c"].map((character) => `${character.repeat(59)}…`);
    expect(error.message).toBe(`Invalid contact ids: ${echoes.join(", ")}`);
    expect(error.details).toEqual({
      reason: "pipeline_run_refused",
      errorCode: "VALIDATION_ERROR",
      httpStatus: 400,
      details: { contactIds: echoes, invalidCount: 3, truncated: false },
    });
    expect(response.status).toBe(400);
    expect(body.error).toBe(error.message);
    expect(body.details).toEqual({ contactIds: echoes, invalidCount: 3, truncated: false });
    expect(listWorkflowRuns({ templateId: template.id }).total).toBe(0);
  });

  it("bounds the refusal for 5,000 unknown targetContactIds to the count and the first 20 ids", async () => {
    mocks.embedded = true;
    const template = createAgentTemplate();
    const ids = Array.from({ length: 5_000 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`);

    const error = await rejectionOf(invokeAgentTool("start_workflow", {
      templateId: template.id,
      targetContactIds: ids,
    }));

    expect(error.code).toBe("VALIDATION_ERROR");
    expect(refusalBytes(error)).toBeLessThanOrEqual(REFUSAL_BYTE_LIMIT);
    expect(error.details).toEqual({
      reason: "invalid_target_contact_ids",
      parameter: "targetContactIds",
      contactIds: ids.slice(0, 20),
      unknownCount: 5_000,
      truncated: true,
    });
    expect(error.message).toContain("5000");
    expect(error.message).toContain(ids[19]);
    expect(error.message).not.toContain(ids[20]);
    expect(mocks.runTemplateViaRtx).not.toHaveBeenCalled();
    expect(listWorkflowRuns({ templateId: template.id }).total).toBe(0);
  });

  it("bounds a pipeline refusal for 5,000 unknown config.contactIds, from the tool and the run route", async () => {
    const template = createPipelineTemplate();
    stubPipelineSteps();
    const ids = Array.from({ length: 5_000 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`);

    const response = await runTemplateRoute(
      new NextRequest(`http://127.0.0.1:3000/api/workflows/templates/${template.id}/run`, {
        method: "POST",
        body: JSON.stringify({ config: { contactIds: ids } }),
      }),
      { params: Promise.resolve({ id: template.id }) },
    );
    const body = await response.json() as Record<string, unknown>;
    const error = await rejectionOf(handleStartWorkflow({
      templateId: template.id,
      config: { contactIds: ids },
    }));

    expect(response.status).toBe(400);
    expect(body.details).toEqual({ contactIds: ids.slice(0, 20), invalidCount: 5_000, truncated: true });
    expect(error.code).toBe("VALIDATION_ERROR");
    expect(refusalBytes(error)).toBeLessThanOrEqual(REFUSAL_BYTE_LIMIT);
    expect(error.message).toBe(body.error);
    expect(error.message).toContain("5000");
    expect(error.message).toContain(ids[19]);
    expect(error.message).not.toContain(ids[20]);
    expect(error.details).toEqual({
      reason: "pipeline_run_refused",
      errorCode: "VALIDATION_ERROR",
      httpStatus: 400,
      details: { contactIds: ids.slice(0, 20), invalidCount: 5_000, truncated: true },
    });
    expect(listWorkflowRuns({ templateId: template.id }).total).toBe(0);
  });

  it("lists a small pipeline refusal's invalid ids in full, with the count", async () => {
    const template = createPipelineTemplate();
    stubPipelineSteps();

    const error = await rejectionOf(handleStartWorkflow({
      templateId: template.id,
      config: { contactIds: ["missing-contact"] },
    }));

    expect(error.message).toBe("Invalid contact ids: missing-contact");
    expect(error.details).toMatchObject({
      reason: "pipeline_run_refused",
      details: { contactIds: ["missing-contact"], invalidCount: 1, truncated: false },
    });
    expect(listWorkflowRuns({ templateId: template.id }).total).toBe(0);
  });

  for (const mode of ["pipeline", "embedded agent", "standalone agent"] as const) {
    it(`returns a validation error for 40,000 targetContactIds on a ${mode} run`, async () => {
      mocks.embedded = mode === "embedded agent";
      const template = mode === "pipeline" ? createPipelineTemplate() : createAgentTemplate();
      stubPipelineSteps();
      const known = createContact({ name: "Known target", platform: "x", platformUserId: "known-large" });
      const ids = Array.from({ length: 39_999 }, (_, index) => `missing-${index}`);
      ids.push(known.id);

      const error = await rejectionOf(invokeAgentTool("start_workflow", {
        templateId: template.id,
        targetContactIds: ids,
      }));

      expect(error.code).toBe("VALIDATION_ERROR");
      expect(error.details).toMatchObject({
        reason: "invalid_target_contact_ids",
        parameter: "targetContactIds",
      });
      const { contactIds: unknown, unknownCount, truncated } = error.details as {
        contactIds: string[];
        unknownCount: number;
        truncated: boolean;
      };
      expect(unknown).toEqual(ids.slice(0, 20));
      expect(unknownCount).toBe(39_999);
      expect(truncated).toBe(true);
      expect(unknown).not.toContain(known.id);
      expect(refusalBytes(error)).toBeLessThanOrEqual(REFUSAL_BYTE_LIMIT);
      expect(mocks.runTemplateViaRtx).not.toHaveBeenCalled();
      expect(listWorkflowRuns({ templateId: template.id }).total).toBe(0);
    });
  }

  it("keeps a valid agent cohort larger than one contact lookup batch", async () => {
    mocks.embedded = true;
    const template = createAgentTemplate();
    const ids = Array.from({ length: 1_001 }, (_, index) =>
      createContact({ name: `Cohort ${index}`, platform: "x", platformUserId: `cohort-${index}` }).id);
    mocks.runTemplateViaRtx.mockResolvedValue({
      success: true,
      workflowRunId: "run-large-cohort",
      workspaceSlug: "signals",
      threadSlug: "thread-large-cohort",
      workflowRun: { workflowType: "search" },
    });

    await expect(invokeAgentTool("start_workflow", {
      templateId: template.id,
      targetContactIds: ids,
    })).resolves.toMatchObject({ runId: "run-large-cohort", status: "running" });

    expect(mocks.runTemplateViaRtx).toHaveBeenCalledWith(expect.objectContaining({
      config: { targetContactIds: ids },
    }));
  });

  it("refuses parentWorkflowId and points to dispatch_follow_on_workflow", async () => {
    mocks.embedded = true;
    const template = createAgentTemplate();
    const parent = createWorkflowRun({
      workflowType: "search",
      templateId: template.id,
      status: "completed",
      trigger: "template",
      config: "{}",
    });

    const error = await rejectionOf(handleStartWorkflow({
      templateId: template.id,
      parentWorkflowId: parent.id,
    }));

    expect(error.code).toBe("VALIDATION_ERROR");
    expect(error.message).toContain("parentWorkflowId");
    expect(error.details).toMatchObject({
      reason: "parameter_not_supported",
      parameter: "parentWorkflowId",
      use: "dispatch_follow_on_workflow",
    });
    expect(mocks.runTemplateViaRtx).not.toHaveBeenCalled();
    expect(listWorkflowRuns({ templateId: template.id }).total).toBe(1);
  });
});
