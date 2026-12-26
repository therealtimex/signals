import { vi } from "vitest";
import * as templateRunner from "@/lib/agents/run-template-via-rtx";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import * as provisioning from "@/lib/rtx/cli-provisioning";
import * as rtxEnv from "@/lib/rtx/env";
import * as orchestratorThread from "@/lib/rtx/orchestrator-thread";
import * as runtimeSessions from "@/lib/rtx/runtime-sessions";
import { PIPELINE_STEP_HANDLERS } from "@/lib/workflows/pipeline/handlers";

/**
 * The profile pipeline as a follow-on workflow with its real runner. Only RealTimeX and the lookup of
 * pictures are replaced; `reached` collects the contacts that the pipeline's step got. The runner for
 * terminal agents refuses, because it can't run a pipeline.
 */
export function withProfilePipeline(): { reached: string[] } {
  const reached: string[] = [];
  vi.spyOn(rtxEnv, "isRtxEmbedded").mockReturnValue(true);
  vi.spyOn(provisioning, "ensureRtxWorkspace").mockResolvedValue("signals");
  vi.spyOn(provisioning, "createRtxPublishThread").mockResolvedValue("pipeline-thread");
  vi.spyOn(runtimeSessions, "appendRtxThreadMessage").mockResolvedValue({ success: true });
  vi.spyOn(orchestratorThread, "getOrCreateOrchestratorThread").mockResolvedValue({
    workspaceSlug: "signals", threadSlug: "signals-orchestrator", threadName: "Signals Orchestrator", resolution: "reused",
  });
  vi.spyOn(templateRunner, "runTemplateViaRtx").mockResolvedValue({
    success: false, error: "The runner for terminal agents can't run a pipeline", errorCode: "wrong_runner", httpStatus: 500,
  });
  vi.spyOn(PIPELINE_STEP_HANDLERS, "enrich_contact_avatars").mockImplementation(async (contactIds) => {
    reached.push(...contactIds);
    return {
      stepId: "avatar",
      outcomes: contactIds.map((contactId) => ({ contactId, status: "skipped" as const, reason: "not_found" })),
      aborted: false,
    };
  });
  createTemplate({
    name: "Contact profile pipeline", templateType: "enrichment", status: "active",
    config: JSON.stringify({
      pipeline: {
        version: 2, planner: "contact_profile", batchSize: 20,
        steps: [{ id: "avatar", executor: "code", handler: "enrich_contact_avatars" }],
      },
    }),
  });
  return { reached };
}
