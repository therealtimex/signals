import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

const mocks = vi.hoisted(() => ({ runTemplateViaRtx: vi.fn() }));

vi.mock("@/lib/rtx/env", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/rtx/env")>(),
  isRtxEmbedded: () => true,
}));

vi.mock("@/lib/agents/run-template-via-rtx", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/agents/run-template-via-rtx")>(),
  runTemplateViaRtx: mocks.runTemplateViaRtx,
}));

import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { AgentToolError } from "@/lib/agent-tools/types";
import { db } from "@/lib/db/client";
import { workflowRuns, workflowTemplates } from "@/lib/db/schema";
import { cloneTemplate, getSystemTemplateByName } from "@/lib/db/queries/workflow-templates";
import { CONTACT_WEB_RESEARCH_TEMPLATE_NAME, seedTemplates } from "@/lib/db/seed-templates";
import { CONTACT_RELATIONSHIP_NURTURE_TEMPLATE_NAME } from "@/lib/workflows/contact-relationship-nurture";
import { SNOWBALL_SEED_SCOUT_TEMPLATE_NAME } from "@/lib/workflows/snowball-seed-scout";
import { resetCoreTables } from "@/test/db";

async function startError(templateId: string): Promise<AgentToolError> {
  try {
    await invokeAgentTool("start_workflow", { templateId });
  } catch (error) {
    if (error instanceof AgentToolError) return error;
    throw error;
  }
  throw new Error("start_workflow did not throw");
}

function runCount() {
  return db.select({ id: workflowRuns.id }).from(workflowRuns).all().length;
}

describe("start_workflow with the retired Contact Relationship Nurture template (#593)", () => {
  beforeEach(() => {
    resetCoreTables();
    mocks.runTemplateViaRtx.mockReset();
    seedTemplates();
  });

  it("answers an error pointing to dispatch_goal_tactic and creates no run", async () => {
    const nurture = getSystemTemplateByName(CONTACT_RELATIONSHIP_NURTURE_TEMPLATE_NAME)!;

    const error = await startError(nurture.id);

    expect(error.code).toBe("VALIDATION_ERROR");
    expect(error.message).toContain("dispatch_goal_tactic");
    expect(error.details).toMatchObject({
      reason: "template_retired_from_start_workflow",
      templateId: nurture.id,
      use: "dispatch_goal_tactic",
    });
    expect(mocks.runTemplateViaRtx).not.toHaveBeenCalled();
    expect(runCount()).toBe(0);
  });

  it("treats a copy of the template the same way", async () => {
    const nurture = getSystemTemplateByName(CONTACT_RELATIONSHIP_NURTURE_TEMPLATE_NAME)!;
    const copy = cloneTemplate(nurture.id)!;

    const error = await startError(copy.id);

    expect(error.details).toMatchObject({ reason: "template_retired_from_start_workflow", templateId: copy.id });
    expect(runCount()).toBe(0);
  });

  it("hides it from list_workflow_templates and keeps the others", async () => {
    const result = await invokeAgentTool("list_workflow_templates", {}) as {
      total: number;
      templates: Array<{ id: string; name: string }>;
    };

    const names = result.templates.map((template) => template.name);
    expect(names).not.toContain(CONTACT_RELATIONSHIP_NURTURE_TEMPLATE_NAME);
    expect(names.length).toBeGreaterThan(0);
    expect(result.total).toBe(result.templates.length);
  });

  it("still starts any other template", async () => {
    // Reproduce a seed loop crossing a second boundary: the deploy-only scout
    // sorts first, but must not be the template this startability test chooses.
    const scout = getSystemTemplateByName(SNOWBALL_SEED_SCOUT_TEMPLATE_NAME)!;
    db.update(workflowTemplates).set({ createdAt: 4_000_000_000 })
      .where(eq(workflowTemplates.id, scout.id)).run();
    mocks.runTemplateViaRtx.mockResolvedValue({
      success: true,
      workflowRunId: "run-other",
      threadSlug: "thread-other",
      threadPath: "Signals/Other",
      workflowRun: { workflowType: "agent" },
    });
    const listed = await invokeAgentTool("list_workflow_templates", {}) as { templates: Array<{ id: string; name: string }> };
    expect(listed.templates[0]!.id).toBe(scout.id);
    const startable = listed.templates.find((template) => template.name === CONTACT_WEB_RESEARCH_TEMPLATE_NAME)!;
    expect(startable).toBeDefined();

    const result = await invokeAgentTool("start_workflow", { templateId: startable.id }) as { runId: string };

    expect(result.runId).toBe("run-other");
    expect(mocks.runTemplateViaRtx).toHaveBeenCalledTimes(1);
  });
});
