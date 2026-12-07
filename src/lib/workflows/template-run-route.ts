import { isHeartbeatShellTemplateConfig } from "@/lib/workflows/snowball-seed-scout";

/**
 * How a template is started. `POST /api/workflows/templates/{id}/run` and the `start_workflow`
 * agent tool both route through this, so the two cannot drift apart (#612):
 * - `deploy_only`: a heartbeat-shell template is provisioned with Deploy, never run directly;
 * - `pipeline`: a template whose config has `pipeline` runs in-process (`runPipelineTemplate`);
 * - `agent`: everything else launches as a RealTimeX terminal-agent run.
 */
export type TemplateRunRoute = "deploy_only" | "pipeline" | "agent";

export const DEPLOY_ONLY_TEMPLATE_ERROR_CODE = "deploy_only_template";

export const DEPLOY_ONLY_TEMPLATE_ERROR =
  "This template is deployed to the RealTimeX workspace heartbeat and cannot be run directly. Use Deploy instead.";

export function resolveTemplateRunRoute(templateConfig: Record<string, unknown>): TemplateRunRoute {
  if (isHeartbeatShellTemplateConfig(templateConfig)) return "deploy_only";
  if (templateConfig.pipeline) return "pipeline";
  return "agent";
}
