import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  embedded: true,
  runTemplateViaRtx: vi.fn(),
}));

vi.mock("@/lib/rtx/env", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/rtx/env")>(),
  isRtxEmbedded: () => mocks.embedded,
}));

vi.mock("@/lib/agents/run-template-via-rtx", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/agents/run-template-via-rtx")>(),
  runTemplateViaRtx: mocks.runTemplateViaRtx,
}));

import { NextRequest } from "next/server";
import { POST as runTemplateRoute } from "@/app/api/workflows/templates/[id]/run/route";
import { handleStartWorkflow } from "@/lib/agent-tools/handlers";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { AgentToolError } from "@/lib/agent-tools/types";
import { createContact } from "@/lib/db/queries/contacts";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { createWorkflowRun, getWorkflowRun, listWorkflowRuns } from "@/lib/db/queries/workflows";
import { shapeProblems, startWorkflowInRealTimeXAnswer } from "@/test/agent-tool-answers";
import { resetCoreTables } from "@/test/db";

describe("start_workflow handler", () => {
  beforeEach(() => {
    resetCoreTables();
    mocks.embedded = true;
    mocks.runTemplateViaRtx.mockReset();
  });

  it("forwards only the public RTX launch options, with targetContactIds as run scope", async () => {
    const template = createTemplate({
      name: "Forwarded workflow",
      templateType: "prospecting",
      status: "active",
      config: "{}",
    });
    const contact = createContact({ name: "Forwarded contact", platform: "x", platformUserId: "fwd-1" });
    mocks.runTemplateViaRtx.mockResolvedValue({
      success: true,
      workflowRunId: "run-forwarded",
      workspaceSlug: "signals",
      threadSlug: "thread-forwarded",
      threadPath: "Signals/Forwarded",
      threadResolution: { created: true },
      workflowRun: { workflowType: "search" },
    });

    const answer = await handleStartWorkflow({
      templateId: template.id,
      workflowType: "search",
      config: { seedValue: "https://example.com/post", maxContacts: 12 },
      systemPrompt: "Use the supplied run constraints.",
      freshThread: true,
      targetContactIds: [contact.id],
    });
    expect(shapeProblems(startWorkflowInRealTimeXAnswer, answer)).toEqual([]);
    expect(answer).toMatchObject({
      runId: "run-forwarded",
      status: "running",
      threadSlug: "thread-forwarded",
    });

    expect(mocks.runTemplateViaRtx).toHaveBeenCalledWith({
      templateId: template.id,
      config: { seedValue: "https://example.com/post", maxContacts: 12, targetContactIds: [contact.id] },
      systemPrompt: "Use the supplied run constraints.",
      freshThread: true,
    });
  });

  // #611: a RealTimeX refusal used to be dropped and replaced by a second, failed run whose
  // message said in-process orchestration was removed. Each kind below is a real refusal shape
  // from runTemplateViaRtx; the tool must return it as the run route does and record nothing more.
  const REFUSALS: Array<{
    kind: string;
    code: string;
    /** Whether runTemplateViaRtx itself recorded a failed run before refusing. */
    recordsOwnRun: boolean;
    result: Record<string, unknown>;
  }> = [
    {
      kind: "a locked approval gate",
      code: "APPROVAL_REQUIRED",
      recordsOwnRun: false,
      result: {
        success: false,
        error:
          "Approval is locked on because every selected nurture surface is assist-only and requires explicit operator review.",
        errorCode: "approval_gate_locked",
        httpStatus: 422,
        details: { reason: "assist_only_surfaces", approvalGate: { mode: "locked_explicit" } },
      },
    },
    {
      kind: "an invalid account objective",
      code: "VALIDATION_ERROR",
      recordsOwnRun: false,
      result: {
        success: false,
        error: "The account objective's saved brief was not found.",
        errorCode: "invalid_account_objective",
        httpStatus: 422,
        details: { reason: "brief_not_found", briefId: "brief-missing" },
      },
    },
    {
      kind: "an unavailable research target",
      code: "CONFLICT",
      recordsOwnRun: true,
      result: {
        success: false,
        error: "The research browser connection is in use by another run.",
        errorCode: "research_target_unavailable",
        httpStatus: 409,
        details: {
          reason: "target_busy",
          settingsPath: "/dashboard/settings",
          settingsTab: "Platform connections",
        },
      },
    },
    {
      kind: "Signals not running",
      code: "WORKSPACE_UNAVAILABLE",
      recordsOwnRun: true,
      result: {
        success: false,
        error: "Signals is not reachable at http://127.0.0.1:3010 (fetch failed).",
        errorCode: "signals_not_running",
        httpStatus: 503,
      },
    },
    {
      kind: "a failed launch",
      code: "EXECUTION_ERROR",
      recordsOwnRun: true,
      result: {
        success: false,
        error: "RealTimeX refused the terminal dispatch: session limit reached",
        errorCode: "launch_failed",
        httpStatus: 502,
        details: { dispatchState: "failed", rtxErrorCode: "rtx_unavailable", rtxHttpStatus: 500 },
        eventReportCapability: { token: "cap-1", expiresAt: 1 },
      },
    },
  ];

  /** Mock runTemplateViaRtx with `result`, recording its own failed run first when it would. */
  function mockRefusal(templateId: string, refusal: (typeof REFUSALS)[number]) {
    mocks.runTemplateViaRtx.mockImplementation(async () => {
      if (!refusal.recordsOwnRun) return refusal.result;
      const own = createWorkflowRun({
        workflowType: "search",
        templateId,
        status: "failed",
        trigger: "template",
        config: "{}",
      });
      return { ...refusal.result, workflowRunId: own.id };
    });
  }

  for (const refusal of REFUSALS) {
    it(`returns ${refusal.kind} as the refusal and records no second run`, async () => {
      const template = createTemplate({
        name: `Refused workflow (${refusal.result.errorCode})`,
        templateType: "prospecting",
        status: "active",
        config: "{}",
      });
      mockRefusal(template.id, refusal);

      const error = await handleStartWorkflow({
        templateId: template.id,
        workflowType: "search",
        config: { seedValue: "https://example.com/refused", maxContacts: 5 },
      }).then(
        () => null,
        (err: unknown) => err,
      );

      expect(error).toBeInstanceOf(AgentToolError);
      const toolError = error as AgentToolError;
      const runs = listWorkflowRuns({ templateId: template.id }).data;
      expect(toolError.code).toBe(refusal.code);
      expect(toolError.message).toBe(refusal.result.error);
      expect(toolError.details).toEqual({
        reason: "rtx_launch_refused",
        errorCode: refusal.result.errorCode,
        httpStatus: refusal.result.httpStatus,
        ...(refusal.recordsOwnRun ? { workflowRunId: runs[0]?.id } : {}),
        ...(refusal.result.details ? { details: refusal.result.details } : {}),
      });
      // The owner-bound event-report capability stays out, as on a successful start.
      expect(JSON.stringify(toolError.details)).not.toContain("cap-1");
      // Only the run RealTimeX's launcher recorded, if any; never the "orchestration removed" one.
      expect(runs).toHaveLength(refusal.recordsOwnRun ? 1 : 0);
      for (const run of runs) {
        expect(run.errors ?? "").not.toContain("AGENT_ORCHESTRATION_UNAVAILABLE");
      }
      expect(mocks.runTemplateViaRtx).toHaveBeenCalledOnce();
    });

    it(`answers ${refusal.kind} with the run route's error, errorCode and details`, async () => {
      const template = createTemplate({
        name: `Route parity (${refusal.result.errorCode})`,
        templateType: "prospecting",
        status: "active",
        config: "{}",
      });
      mockRefusal(template.id, refusal);
      const response = await runTemplateRoute(
        new NextRequest(`http://127.0.0.1:3000/api/workflows/templates/${template.id}/run`, {
          method: "POST",
          body: JSON.stringify({ config: { seedValue: "https://example.com/refused" } }),
        }),
        { params: Promise.resolve({ id: template.id }) },
      );
      const body = await response.json() as Record<string, unknown>;

      mockRefusal(template.id, refusal);
      const toolError = await handleStartWorkflow({
        templateId: template.id,
        config: { seedValue: "https://example.com/refused" },
      }).then(
        () => null,
        (err: unknown) => err as AgentToolError,
      );

      expect(response.status).toBe(refusal.result.httpStatus);
      expect(toolError).toBeInstanceOf(AgentToolError);
      const details = toolError?.details as Record<string, unknown>;
      expect(toolError?.message).toBe(body.error);
      expect(details.errorCode).toBe(body.errorCode);
      expect(details.httpStatus).toBe(response.status);
      expect(details.details).toEqual(body.details);
      // Each call's launcher recorded its own run; both carry a workflowRunId when one exists.
      expect(details.workflowRunId === undefined).toBe(body.workflowRunId === undefined);
    });
  }

  it("lets a thrown launch error through without recording a run", async () => {
    const template = createTemplate({
      name: "Thrown workflow",
      templateType: "prospecting",
      status: "active",
      config: "{}",
    });
    mocks.runTemplateViaRtx.mockRejectedValue(new Error("RealTimeX socket hang up"));

    await expect(handleStartWorkflow({
      templateId: template.id,
      config: { seedValue: "https://example.com/thrown" },
    })).rejects.toThrow("RealTimeX socket hang up");
    await expect(invokeAgentTool("start_workflow", { templateId: template.id })).rejects.toMatchObject({
      code: "EXECUTION_ERROR",
      message: "RealTimeX socket hang up",
    });
    expect(listWorkflowRuns({ templateId: template.id }).total).toBe(0);
  });

  it("preserves config in the standalone failed-run fallback", async () => {
    mocks.embedded = false;
    const template = createTemplate({
      name: "Fallback workflow",
      templateType: "prospecting",
      status: "active",
      config: "{}",
    });

    const result = await handleStartWorkflow({
      templateId: template.id,
      workflowType: "search",
      config: { seedValue: "https://example.com/post", maxContacts: 7 },
    });

    expect(result.status).toBe("failed");
    expect(JSON.parse(getWorkflowRun(result.runId)?.config ?? "{}")).toMatchObject({
      seedValue: "https://example.com/post",
      maxContacts: 7,
    });
    expect(mocks.runTemplateViaRtx).not.toHaveBeenCalled();
  });
});
