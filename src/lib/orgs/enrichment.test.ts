import { beforeEach, describe, expect, it } from "vitest";
import {
  COMPANY_PROFILE_ENRICHMENT_TEMPLATE_NAME,
  seedTemplates,
} from "@/lib/db/seed-templates";
import { getSystemTemplateByName } from "@/lib/db/queries/workflow-templates";
import { createWorkflowRun, updateWorkflowRun } from "@/lib/db/queries/workflows";
import { handleCompleteWorkflowRun } from "@/lib/agent-tools/handlers";
import { getOrgEnrichmentState } from "@/lib/orgs/enrichment";
import { WAITING_RUN_CONFIG_KEY } from "@/lib/rtx/waiting-run-record";
import { resetCoreTables } from "@/test/db";

describe("company profile enrichment", () => {
  beforeEach(() => resetCoreTables());

  it("seeds the agent template and derives pending and partial states", () => {
    seedTemplates();
    const template = getSystemTemplateByName(COMPANY_PROFILE_ENRICHMENT_TEMPLATE_NAME);
    expect(template).toMatchObject({ templateType: "enrichment", isSystem: 1 });
    expect(JSON.parse(template!.config ?? "{}")).toMatchObject({
      companyEnrichment: { version: 1 },
      acceptsOrgId: true,
    });

    const run = createWorkflowRun({
      templateId: template!.id,
      workflowType: "enrich",
      status: "running",
      config: JSON.stringify({ orgId: "org-1" }),
      trigger: "template",
    });
    expect(getOrgEnrichmentState("org-1")).toMatchObject({
      status: "pending",
      workflowRunId: run.id,
    });

    updateWorkflowRun(run.id, {
      status: "completed",
      result: JSON.stringify({
        fieldsUpdated: ["description"],
        unresolvedFields: ["website"],
      }),
    });
    expect(getOrgEnrichmentState("org-1")).toMatchObject({
      status: "partial",
      fieldsUpdated: ["description"],
      unresolvedFields: ["website"],
    });
  });

  const createCompanyRun = (more: Partial<Parameters<typeof createWorkflowRun>[0]> = {}) => {
    seedTemplates();
    return createWorkflowRun({
      templateId: getSystemTemplateByName(COMPANY_PROFILE_ENRICHMENT_TEMPLATE_NAME)!.id,
      workflowType: "enrich",
      status: "running",
      config: JSON.stringify({ orgId: "org-1" }),
      trigger: "template",
      ...more,
    });
  };

  it.each<[string, { errors?: string[]; result?: Record<string, unknown> }, string]>([
    ["sends no list of errors", {}, "succeeded"],
    ["sends an empty list of errors", { errors: [] }, "succeeded"],
    ["reports an error", { errors: ["The website did not load"] }, "partial"],
    ["leaves a field open", { result: { unresolvedFields: ["website"] } }, "partial"],
    ["calls its work partial", { result: { partial: true } }, "partial"],
  ])("reads a completed run whose agent %s (#845)", async (_case, { errors, result }, status) => {
    const run = createCompanyRun();
    await handleCompleteWorkflowRun({
      runId: run.id,
      status: "completed",
      ...(errors ? { errors } : {}),
      result: { fieldsUpdated: ["description"], ...result },
    });
    expect(getOrgEnrichmentState("org-1")).toMatchObject({ status, workflowRunId: run.id });
  });

  it.each([
    ["an empty list", "[]", "succeeded"],
    ["nothing", null, "succeeded"],
    ["an error", '["The website did not load"]', "partial"],
    ["a list that can't be read", "The website did not load", "partial"],
    ["something else than a list", "{}", "partial"],
  ])("reads a stored run with %s in its errors (#845)", (_case, errors, status) => {
    createCompanyRun({ status: "completed", errors, result: JSON.stringify({ fieldsUpdated: ["description"] }) });
    expect(getOrgEnrichmentState("org-1").status).toBe(status);
  });

  it("tells a run that waits for its turn from one at work", () => {
    seedTemplates();
    const template = getSystemTemplateByName(COMPANY_PROFILE_ENRICHMENT_TEMPLATE_NAME)!;
    const run = createWorkflowRun({
      templateId: template.id,
      workflowType: "enrich",
      status: "pending",
      config: JSON.stringify({
        orgId: "org-1",
        [WAITING_RUN_CONFIG_KEY]: { since: Date.now(), behindRunId: null, start: {} },
      }),
      trigger: "template",
    });
    expect(getOrgEnrichmentState("org-1")).toMatchObject({
      status: "pending",
      waiting: true,
      workflowRunId: run.id,
    });

    updateWorkflowRun(run.id, { status: "running" });
    const atWork = getOrgEnrichmentState("org-1");
    expect(atWork.status).toBe("pending");
    expect(atWork.waiting).toBeUndefined();
  });
});
