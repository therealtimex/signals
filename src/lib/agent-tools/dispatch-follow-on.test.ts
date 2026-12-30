import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetCoreTables } from "@/test/db";
import { withProfilePipeline } from "@/test/follow-on-pipeline";
import { db } from "@/lib/db/client";
import { createContact } from "@/lib/db/queries/contacts";
import { createWorkflowRun, getWorkflowRun } from "@/lib/db/queries/workflows";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { workflowRuns } from "@/lib/db/schema";
import { handleDispatchFollowOnWorkflow } from "@/lib/agent-tools/handlers";
import { AGENT_TOOLS } from "@/lib/agent-tools/registry";
import * as templateRunner from "@/lib/agents/run-template-via-rtx";
import * as rtxEnv from "@/lib/rtx/env";
import * as orchestratorDone from "@/lib/rtx/orchestrator-completion-thread";
import * as orchestratorThread from "@/lib/rtx/orchestrator-thread";

describe("dispatch_follow_on_workflow Agent Tool", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  it("is registered in AGENT_TOOLS manifest", () => {
    expect(AGENT_TOOLS.dispatch_follow_on_workflow).toBeDefined();
    expect(AGENT_TOOLS.dispatch_follow_on_workflow.category).toBe("workflows");
  });

  it("triggers follow-on workflow cascade via agent tool", async () => {
    const template = createTemplate({
      name: "Contact profile pipeline",
      templateType: "enrichment",
      status: "active",
    });

    const parentRun = createWorkflowRun({
      templateId: template.id,
      workflowType: "search",
      status: "completed",
      trigger: "template",
    });

    const result = await handleDispatchFollowOnWorkflow({
      parentWorkflowRunId: parentRun.id,
      followOnAction: "profile_pipeline",
      contactIds: ["c_401", "c_402"],
    });

    expect(result.success).toBe(true);
    expect(result.childRunId).toBeDefined();
    expect(result.targetTemplateName).toBe("Contact profile pipeline");
  });

  it("starts nothing for a cancelled run, and says so (#850)", async () => {
    createTemplate({ name: "Social Intent Patrol", templateType: "engagement", status: "active" });
    const parent = createWorkflowRun({ workflowType: "search", status: "cancelled" });
    const result = await handleDispatchFollowOnWorkflow({
      parentWorkflowRunId: parent.id, followOnAction: "social_patrol", contactIds: ["c_401"],
    });
    expect(result).toMatchObject({
      success: true, reason: "The run was cancelled, so no follow-on run was started.",
      message: expect.stringContaining("doesn't close your terminal and browser"),
    });
    expect(result.childRunId).toBeUndefined();
    expect(db.select().from(workflowRuns).all().map(({ id }) => id)).toEqual([parent.id]);
  });

  describe("the start of the run (#812)", () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });
    const parentRun = () => createWorkflowRun({ workflowType: "search", status: "completed" });

    it("runs the profile pipeline with the runner for pipelines", async () => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
      const { reached } = withProfilePipeline();
      const ada = createContact({ name: "Ada Probe" }).id;
      const result = await handleDispatchFollowOnWorkflow({
        parentWorkflowRunId: parentRun().id, followOnAction: "profile_pipeline", contactIds: [ada],
      });
      expect(result.success).toBe(true);
      await vi.waitFor(() => expect(getWorkflowRun(result.childRunId!)!.status).toBe("completed"));
      expect(reached).toEqual([ada]);
      expect(templateRunner.runTemplateViaRtx).not.toHaveBeenCalled();
    });

    it.each([51, 60])("starts the profile pipeline with 50 of %i contacts and names the rest", async (count) => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
      const { reached } = withProfilePipeline();
      const done = vi.spyOn(orchestratorDone, "postOrchestratorDispatchThreadMessage");
      const everybody = Array.from({ length: count }, (_, index) => createContact({ name: `Probe ${index}` }).id);
      const parentWorkflowRunId = parentRun().id;
      const dispatch = (contactIds: string[]) => handleDispatchFollowOnWorkflow({
        parentWorkflowRunId, followOnAction: "profile_pipeline", contactIds,
      });
      const first = await dispatch(everybody);
      const contactIds = everybody.slice(50);
      expect(first).toMatchObject({
        success: true,
        contactsNotPassedOn: [{ followOnAction: "profile_pipeline", childRunId: first.childRunId, contactIds }],
        message: expect.stringMatching(/Call dispatch_follow_on_workflow again.*This answer doesn't close your terminal and browser\./),
      });
      await vi.waitFor(() => expect(reached).toEqual(everybody.slice(0, 50)));
      // The orchestrator still has a call to make, so its terminal and its browser stay.
      expect(first.terminalSessionTeardown).toBeUndefined();
      expect(done).not.toHaveBeenCalled();

      const second = await dispatch(contactIds);
      expect(second.contactsNotPassedOn).toBeUndefined();
      expect(second.terminalSessionTeardown).toBeDefined();
      await vi.waitFor(() => expect(reached).toEqual(everybody));
    });

    it("passes every contact to a workflow that has no such limit", async () => {
      createTemplate({ name: "Social Intent Patrol", templateType: "engagement", status: "active" });
      const contactIds = Array.from({ length: 60 }, (_, index) => `c_${index}`);
      const result = await handleDispatchFollowOnWorkflow({
        parentWorkflowRunId: parentRun().id, followOnAction: "social_patrol", contactIds,
      });
      expect(result.contactsNotPassedOn).toBeUndefined();
      expect(JSON.parse(getWorkflowRun(result.childRunId!)!.config!).targetContactIds).toEqual(contactIds);
    });

    it("names everybody when the run fails at its start", async () => {
      withProfilePipeline();
      const contactIds = Array.from({ length: 59 }, (_, index) => createContact({ name: `Probe ${index}` }).id);
      const withDeleted = ["deleted-contact", ...contactIds];
      const result = await handleDispatchFollowOnWorkflow({
        parentWorkflowRunId: parentRun().id, followOnAction: "profile_pipeline", contactIds: withDeleted,
      });
      expect(result).toMatchObject({ success: false, childRunStatus: "failed", reason: expect.stringContaining("deleted-contact") });
      expect(result.contactsNotPassedOn).toEqual([
        { followOnAction: "profile_pipeline", childRunId: result.childRunId, contactIds: withDeleted },
      ]);
    });

    it("names each contact once, also one that an earlier run has", async () => {
      const { reached } = withProfilePipeline();
      const ada = createContact({ name: "Ada Probe" }).id;
      const parentWorkflowRunId = parentRun().id;
      const dispatch = (contactIds: string[]) => handleDispatchFollowOnWorkflow({
        parentWorkflowRunId, followOnAction: "profile_pipeline", contactIds,
      });
      await dispatch([ada]);
      await vi.waitFor(() => expect(reached).toEqual([ada]));

      const result = await dispatch(["deleted-contact", ada, ada]);
      expect(result.success).toBe(false);
      expect(result.contactsNotPassedOn).toEqual([
        { followOnAction: "profile_pipeline", childRunId: result.childRunId, contactIds: ["deleted-contact", ada] },
      ]);
    });

    it("says so when the run fails, and leaves the orchestrator at work", async () => {
      vi.spyOn(rtxEnv, "isRtxEmbedded").mockReturnValue(true);
      const thread = vi.spyOn(orchestratorThread, "getOrCreateOrchestratorThread");
      const done = vi.spyOn(orchestratorDone, "postOrchestratorDispatchThreadMessage");
      vi.spyOn(templateRunner, "runTemplateViaRtx").mockResolvedValue({
        success: false, error: "No terminal agent took this job.", errorCode: "terminal_dispatch_required", httpStatus: 409,
      });
      createTemplate({ name: "Social Intent Patrol", templateType: "engagement", status: "active" });
      const result = await handleDispatchFollowOnWorkflow({
        parentWorkflowRunId: parentRun().id, followOnAction: "social_patrol", contactIds: [createContact({ name: "Ada Probe" }).id],
      });
      expect(result).toMatchObject({
        success: false, childRunStatus: "failed", reason: expect.stringContaining("No terminal agent took this job."),
      });
      expect(getWorkflowRun(result.childRunId!)!.status).toBe("failed");
      expect(thread).not.toHaveBeenCalled();
      expect(done).not.toHaveBeenCalled();
    });
  });
});
