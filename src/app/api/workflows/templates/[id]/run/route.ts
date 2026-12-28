import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getTemplate } from "@/lib/db/queries/workflow-templates";
import { runTemplateViaRtx } from "@/lib/agents/run-template-via-rtx";
import { resolveSignalsBaseUrlFromRequest } from "@/lib/rtx/resolve-signals-base-url";
import { parseTemplateConfig } from "@/lib/workflows/template-config";
import { nurtureStartWarnings, warningsWithin } from "@/lib/workflows/dispatch-goal-tactic";
import { runPipelineTemplate } from "@/lib/workflows/pipeline/run-pipeline-template";
import {
  DEPLOY_ONLY_TEMPLATE_ERROR,
  DEPLOY_ONLY_TEMPLATE_ERROR_CODE,
  resolveTemplateRunRoute,
} from "@/lib/workflows/template-run-route";

/** How long the answer waits for the warnings once the run has started. */
const WARNINGS_GRACE_MS = 250;

const runSchema = z.object({
  config: z.record(z.unknown()).optional(),
  systemPrompt: z.string().optional(),
  /** Opt out of the template's dedicated thread for this run only. */
  freshThread: z.boolean().optional(),
});

/**
 * POST /api/workflows/templates/[id]/run
 * Agent templates launch via RTX; pipeline templates run in-process with thread attachment.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;

  try {
    const body = await req.json().catch(() => ({}));
    const data = runSchema.parse(body);

    const template = getTemplate(id);
    if (!template) {
      return NextResponse.json(
        { error: "Template not found", errorCode: "not_found" },
        { status: 404 },
      );
    }

    const route = resolveTemplateRunRoute(parseTemplateConfig(template.config));
    // Heartbeat-shell templates are provisioned via Deploy, not launched as a
    // terminal-agent run. Running one through RTX would do nothing useful.
    if (route === "deploy_only") {
      return NextResponse.json(
        { error: DEPLOY_ONLY_TEMPLATE_ERROR, errorCode: DEPLOY_ONLY_TEMPLATE_ERROR_CODE },
        { status: 400 },
      );
    }

    if (route === "pipeline") {
      const result = await runPipelineTemplate({
        templateId: id,
        input: data.config,
        trigger: "template",
        freshThread: data.freshThread,
      });

      if (!result.success) {
        return NextResponse.json(
          {
            error: result.error,
            errorCode: result.errorCode,
            details: result.details,
          },
          { status: result.httpStatus },
        );
      }

      return NextResponse.json(
        {
          workflowRunId: result.workflowRunId,
          workflowRun: result.workflowRun,
          plan: result.plan,
          threadPath: result.threadPath,
        },
        { status: 201 },
      );
    }

    // Beside the start, so that it isn't held up, and never a reason to refuse it (#516).
    const pendingWarnings = nurtureStartWarnings(parseTemplateConfig(template.config), data.config);
    const result = await runTemplateViaRtx({
      templateId: id,
      config: data.config,
      systemPrompt: data.systemPrompt,
      freshThread: data.freshThread,
      signalsBaseUrl: resolveSignalsBaseUrlFromRequest(req),
    });

    if (!result.success) {
      return NextResponse.json(
        {
          error: result.error,
          errorCode: result.errorCode,
          workflowRunId: result.workflowRunId,
          ...(result.details ? { details: result.details } : {}),
          eventReportCapability: result.eventReportCapability,
        },
        { status: result.httpStatus },
      );
    }

    const warnings = await warningsWithin(pendingWarnings, WARNINGS_GRACE_MS);
    return NextResponse.json(
      {
        workflowRunId: result.workflowRunId,
        workflowRun: result.workflowRun,
        ...(warnings.length > 0 ? { warnings } : {}),
        workspaceSlug: result.workspaceSlug,
        threadSlug: result.threadSlug,
        threadPath: result.threadPath,
        threadResolution: result.threadResolution,
        ...(result.waiting ? { waiting: result.waiting } : {}),
        eventReportCapability: result.eventReportCapability,
        // #581: RealTimeX could not confirm the handoff; poll the run, do not run it again.
        ...(result.dispatchState === "uncertain"
          ? { dispatchState: result.dispatchState, dispatchMessage: result.dispatchMessage }
          : {}),
      },
      { status: 201 },
    );
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: "Validation failed", errorCode: "VALIDATION_ERROR", details: error.flatten() },
        { status: 400 },
      );
    }
    const message = error instanceof Error ? error.message : "Internal server error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
