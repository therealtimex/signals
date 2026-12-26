import { ORCHESTRATOR_TERMINAL_TEARDOWN_AFTER_DISPATCH } from "@/lib/rtx/teardown";
import type { WorkflowCompletedEventPayload } from "@/lib/webhooks/workflow-events";
import { resolveSignalsBaseUrlFromEnv } from "@/lib/rtx/resolve-signals-base-url";
import { writeRtxWorkspaceBriefFile, orchestratorEventBriefRelativePath } from "@/lib/rtx/workspace-brief-files";
import type { EnvLike } from "@/lib/rtx/env";
import { signalsCliCommand } from "@/lib/signals-pp-cli/command";
import type { FollowOnActionType } from "@/lib/workflows/cascade-types";
import { PROFILE_PIPELINE_MAX_BATCH } from "@/lib/workflows/pipeline/types";

export interface BuildOrchestratorBriefOptions {
  eventPayload: WorkflowCompletedEventPayload;
  routingRecommendation?: {
    suggestedAction: "nurture" | "patrol" | "profile_pipeline" | "review";
    rationale: string;
  };
  signalsBaseUrl?: string;
}

const FOLLOW_ON_ACTIONS = {
  nurture: "contact_nurture",
  patrol: "social_patrol",
  profile_pipeline: "profile_pipeline",
  review: "profile_pipeline",
} as const satisfies Record<string, FollowOnActionType>;

/**
 * Builds a structured Markdown brief for the Signals Orchestrator agent.
 */
export function buildOrchestratorBriefMarkdown(options: BuildOrchestratorBriefOptions): string {
  const { eventPayload, routingRecommendation } = options;
  const baseUrl = options.signalsBaseUrl || resolveSignalsBaseUrlFromEnv() || "http://localhost:3010";

  const suggestedAction = routingRecommendation?.suggestedAction || "review";
  const rationale =
    routingRecommendation?.rationale ||
    "Review the cohort metrics and determine appropriate follow-on nurture or research actions.";

  const contactList = eventPayload.createdContactIds && eventPayload.createdContactIds.length > 0
    ? eventPayload.createdContactIds.map((id) => `- \`${id}\``).join("\n")
    : "- (No direct contact IDs attached)";

  const followOnActions = eventPayload.cascadeConfig?.followOnActions ?? [];
  const followOnList = followOnActions.length > 0
    ? followOnActions.map((a) => `- \`${a}\``).join("\n")
    : "- `agentic_router`";

  const targetThreadName = eventPayload.targetThread?.name ?? "Signals Orchestrator";
  const targetThreadSlug = eventPayload.targetThread?.slug ?? "signals-orchestrator";
  const cascadePolicy = eventPayload.cascadeConfig?.cascadePolicy ?? "immediate";
  const cohortSize = eventPayload.createdContactIds ? eventPayload.createdContactIds.length : 0;

  const followOnAction = FOLLOW_ON_ACTIONS[suggestedAction];
  // Written to be copied, so it has the contacts, and no more of them than one run takes.
  const exampleCall = JSON.stringify({
    tool: "dispatch_follow_on_workflow",
    input: {
      parentWorkflowRunId: eventPayload.runId,
      followOnAction,
      contactIds: (eventPayload.createdContactIds ?? [])
        .slice(0, followOnAction === "profile_pipeline" ? PROFILE_PIPELINE_MAX_BATCH : undefined),
    },
  });

  const lines = [
    `# Signals Orchestrator Handoff Brief`,
    "",
    `You are the Signals GTM Orchestrator terminal agent handling a \`${eventPayload.event}\` workflow event.`,
    "",
    "## Event Metadata",
    `- **Event:** \`${eventPayload.event}\``,
    `- **Run ID:** \`${eventPayload.runId}\``,
    `- **Source Template:** ${eventPayload.templateName} (\`${eventPayload.templateId || "system"}\`)`,
    `- **Category:** \`${eventPayload.templateType}\``,
    `- **Status:** \`${eventPayload.status}\``,
    ...(eventPayload.corrects
      ? [`- **Correction:** You got a brief before that said \`${eventPayload.corrects.status}\` for this run. This one replaces it. Check which follow-on runs you started for it, and don't start them again.`]
      : []),
    `- **Total Processed:** ${eventPayload.totalProcessed}`,
    `- **Completed At:** ${new Date(eventPayload.timestamp * 1000).toISOString()}`,
    `- **Target Thread:** ${targetThreadName} (\`${targetThreadSlug}\`)`,
    "",
    "## Discovered Cohort Summary",
    `- **Summary:** ${eventPayload.summary}`,
    `- **Cohort Size:** ${cohortSize} contact(s)`,
    "",
    "### Contact IDs in Cohort",
    contactList,
    "",
    "## Orchestration & Routing Recommendation",
    `- **Recommended Next Action:** \`${suggestedAction}\``,
    `- **Rationale:** ${rationale}`,
    `- **Cascade Policy:** \`${cascadePolicy}\``,
    `- **Configured Follow-on Pipeline:**`,
    followOnList,
    "",
    "## Environment Setup",
    "```bash",
    `# Export base URL for CLI tools in this session:`,
    `export SIGNALS_BASE_URL="${baseUrl}"`,
    "",
    `# Verify Signals Local App health:`,
    signalsCliCommand("health"),
    "```",
    "",
    "## Execution Instructions",
    `1. Review the cohort analysis and recommendation above.`,
    `2. If cascade policy is immediate (or operator approves): dispatch the recommended workflow with agent tool \`dispatch_follow_on_workflow\`:`,
    `   - For Profile Pipeline: \`followOnAction\` "profile_pipeline". It needs contacts, and a run takes at most ${PROFILE_PIPELINE_MAX_BATCH}. For more, make one call for each ${PROFILE_PIPELINE_MAX_BATCH}.`,
    `   - For Contact Nurture: \`followOnAction\` "contact_nurture".`,
    `   - For Social Patrol: \`followOnAction\` "social_patrol".`,
    `3. To invoke tools via REST:`,
    `   POST ${baseUrl}/api/agent-tools/invoke with JSON:`,
    `   \`${exampleCall}\``,
    `4. Report a concise summary in this thread describing the follow-on workflows triggered.`,
    `5. TEARDOWN & RESOURCE RELEASE PROTOCOL: ${ORCHESTRATOR_TERMINAL_TEARDOWN_AFTER_DISPATCH}`,
  ];

  return lines.join("\n");
}

/**
 * Writes the orchestrator brief file to the RealTimeX workspace storage.
 */
export async function writeOrchestratorBriefFile(
  workspaceSlug: string,
  runId: string,
  content: string,
  env: EnvLike = process.env
) {
  const relativePath = orchestratorEventBriefRelativePath(runId);
  return writeRtxWorkspaceBriefFile(workspaceSlug, relativePath, content, env);
}
