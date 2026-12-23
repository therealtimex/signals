import { NextResponse } from "next/server";
import {
  countProfilePipelineBacklog,
  resolveProfilePipelineFilters,
} from "@/lib/db/queries/profile-pipeline-backlog";
import { getPlatformAccountByPlatform } from "@/lib/db/queries/platform-accounts";
import { getTemplate } from "@/lib/db/queries/workflow-templates";
import { getValidatedPipelineFromTemplate } from "@/lib/workflows/pipeline/validate-pipeline-config";
import {
  PROFILE_PIPELINE_DEFAULT_BATCH,
  PROFILE_PIPELINE_MAX_BATCH,
} from "@/lib/workflows/pipeline/types";

/**
 * GET /api/workflows/templates/[id]/backlog
 * Backlog preview for pipeline templates (§8.1). `platform` and `maxEnrichmentScore` in the query
 * narrow it like the same filters of a run.
 */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const template = getTemplate(id);
  if (!template) {
    return NextResponse.json(
      { error: "Template not found", errorCode: "not_found" },
      { status: 404 },
    );
  }

  const pipelineValidation = getValidatedPipelineFromTemplate(template.config);
  if (!pipelineValidation.success) {
    return NextResponse.json(
      { error: "Template is not a pipeline", errorCode: "NOT_A_PIPELINE" },
      { status: 404 },
    );
  }

  const pipeline = pipelineValidation.pipeline;
  const query = new URL(req.url).searchParams;
  const platform = query.get("platform");
  const maxScore = query.get("maxEnrichmentScore");
  const hasMaxScore = !!maxScore?.trim() && Number.isFinite(Number(maxScore));
  const filters = resolveProfilePipelineFilters({
    ...pipeline.filters,
    ...(platform ? { platform } : {}),
    ...(hasMaxScore ? { maxEnrichmentScore: Number(maxScore) } : {}),
  });

  return NextResponse.json({
    backlogTotal: countProfilePipelineBacklog(filters),
    batchSize: pipeline.batchSize ?? PROFILE_PIPELINE_DEFAULT_BATCH,
    maxBatchSize: PROFILE_PIPELINE_MAX_BATCH,
    filters,
    // Without one, a run reads the public X pages one by one.
    hasXAccount: !!getPlatformAccountByPlatform("x")?.credentialsEncrypted,
  });
}
