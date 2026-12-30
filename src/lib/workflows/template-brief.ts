import type { WorkflowTemplate } from "@/lib/db/types";
import { parseTemplateConfig } from "@/lib/workflows/template-config";
import { NAME_NOT_KNOWN } from "@/lib/privacy/contact-labels";
import { RESEARCH_PRIVACY_RULE, withoutPrivateIdentifiers } from "@/lib/privacy/public-research";
import { signalsCliCommand } from "@/lib/signals-pp-cli/command";
import {
  buildSocialPatrolBriefSection,
  isSocialPatrolTemplateConfig,
  stripRetiredSocialPatrolConfigKeys,
} from "@/lib/workflows/social-patrol";
import {
  buildProfilePublishBriefSection,
  isProfilePublishTemplateConfig,
} from "@/lib/workflows/profile-publish";
import {
  buildContactNurtureBriefSection,
  isContactNurtureTemplateConfig,
  type ContactNurtureTargetInfo,
} from "@/lib/workflows/contact-relationship-nurture";
import {
  NETWORK_SNOWBALL_TOOLS,
  buildNetworkSnowballBriefSection,
  isNetworkSnowballTemplateConfig,
  readNetworkSnowballConfig,
  type NetworkSnowballBrowserFallback,
} from "@/lib/workflows/network-snowball";
import {
  REMOTE_REALTIMEX_BROWSER_NOTE,
  WORKFLOW_TERMINAL_TEARDOWN_AFTER_COMPLETE,
} from "@/lib/rtx/teardown";
import {
  buildWritingBriefSection,
  isSignalsWritingTemplateConfig,
} from "@/lib/workflows/signals-writing";
import {
  ACCOUNT_OBJECTIVE_RUN_CONFIG_KEY,
  buildComposedWritingBriefSection,
  readRunAccountObjective,
  readWritingIntentComposition,
} from "@/lib/workflows/writing-composition";
import {
  CONTACT_WEB_RESEARCH_THREAD_NAME,
  CONTACT_WEB_RESEARCH_TOOLS,
  buildContactWebResearchBriefSection,
  isContactWebResearchTemplateConfig,
  type ContactWebResearchBriefContext,
} from "@/lib/workflows/contact-web-research";
import type { ContactRunbookView } from "@/lib/db/queries/contact-runbooks";
import { buildContactRunbookBriefSection } from "@/lib/runbook/hand-off-brief";
import type { NetworkSnowballPreparedTarget } from "@/lib/workflows/network-snowball-target";
import type { PublicEventSourceResult } from "@/lib/workflows/event-sources/service";
import type { SnowballSourcePreparation } from "@/lib/workflows/snowball-sources/types";

const CATEGORY_LABELS: Record<string, string> = {
  prospecting: "Search",
  enrichment: "Enrich",
  pruning: "Prune",
  content: "Content",
  engagement: "Engage",
  outreach: "Outreach",
  nurture: "Nurture",
};

/** Per-category tool hints printed in the brief's "invoke tools (…)" line. */
export const TOOLS_BY_TYPE: Record<string, string[]> = {
  prospecting: ["query_contacts", "enrich_contact", "create_task"],
  enrichment: ["query_contacts", "enrich_contact"],
  pruning: ["query_contacts", "find_duplicate_contacts", "merge_contacts", "create_task"],
  content: [
    "query_content",
    "get_content",
    "query_graph",
    "get_writing_context",
    "approve_launch_evidence",
    "list_voice_profiles",
    "get_voice_profile",
    "upsert_voice_profile",
    "approve_voice_profile",
    "upsert_launch",
    "upsert_variant",
    "materialize_variant",
    "revoke_variant_approval",
    "create_content_draft",
    "update_content_draft",
    "create_task",
    "complete_workflow_run",
  ],
  engagement: ["query_contacts", "create_task"],
  outreach: ["query_contacts", "create_task"],
  nurture: ["query_contacts", "get_contact", "update_contact", "query_goals", "create_task", "update_task"],
};

/**
 * Tools the shared writing contract requires, whatever the workflow's own category is.
 *
 * A composed workflow prints its category tools *and* these; otherwise requirement 8 would list a
 * CRM-only tool set while the contract below it calls for the whole writing pipeline.
 */
export const WRITING_COMPOSITION_TOOLS = [
  "get_writing_context",
  "get_content",
  "approve_launch_evidence",
  "list_voice_profiles",
  "get_voice_profile",
  "upsert_voice_profile",
  "approve_voice_profile",
  "upsert_launch",
  "upsert_variant",
  "materialize_variant",
  "revoke_variant_approval",
  "query_graph",
  "complete_workflow_run",
] as const;

export function getTemplateToolsHint(
  templateType: string,
  config?: Record<string, unknown>,
): string[] {
  if (config && isContactWebResearchTemplateConfig(config)) {
    return [...CONTACT_WEB_RESEARCH_TOOLS];
  }
  if (config && isNetworkSnowballTemplateConfig(config)) {
    return [...NETWORK_SNOWBALL_TOOLS];
  }
  const base = config && isProfilePublishTemplateConfig(config)
    ? [
        "list_platform_targets", "query_content", "get_content", "upload_publish_media",
        "create_publish_draft", "send_content_to_agent", "get_publish_job", "complete_workflow_run",
      ]
    : TOOLS_BY_TYPE[templateType] ?? ["query_contacts", "create_task"];
  if (!config) return base;
  return [...new Set([
    ...base,
    ...(isContactNurtureTemplateConfig(config) ? ["record_next_step"] : []),
    ...(readWritingIntentComposition(config) ? WRITING_COMPOSITION_TOOLS : []),
  ])];
}

/**
 * Name of a template's dedicated RealTimeX thread.
 *
 * One thread per template, so the sidebar reads as the template list — no `agent:` /
 * `pipeline:` prefix and no `(2)`, `(3)` run suffixes to disambiguate.
 */
/**
 * `Run #N — ` prefix for messages posted into a template's shared thread.
 *
 * Runs of one template interleave in a single timeline (a scheduled drain batch can
 * overlap a manual run), so every appended message carries its ordinal.
 */
export function formatRunLabelPrefix(runNumber?: number): string {
  return runNumber && runNumber > 0 ? `Run #${runNumber} — ` : "";
}

export function buildTemplateThreadName(templateName: string): string {
  return templateName.trim().slice(0, 60) || "Workflow";
}

export function resolveTemplateThreadName(
  template: Pick<WorkflowTemplate, "name" | "config">,
): string {
  return isContactWebResearchTemplateConfig(parseTemplateConfig(template.config))
    ? CONTACT_WEB_RESEARCH_THREAD_NAME
    : buildTemplateThreadName(template.name);
}

/**
 * Drop seed bookkeeping (`_seedVersion`) before the config reaches an agent — it is a
 * migration marker, and an agent reading it as a run control is pure noise.
 *
 * Retired template keys go the same way. The seed migration only rewrites system templates, so a
 * clone made before a key was retired still carries it, and the runtime block is exactly where an
 * agent would read it as a live budget.
 */
function stripInternalConfigKeys(config: Record<string, unknown>): Record<string, unknown> {
  const visible = Object.fromEntries(
    Object.entries(config).filter(
      ([key]) =>
        !key.startsWith("_") &&
        key !== "rtxTerminalLifecycle" &&
        key !== "rtxOrchestratorTerminalLifecycle" &&
        // The composed contract renders the stamped objective as its own block (#549); a second,
        // JSON copy of up to 64 KiB in the runtime block would only invite the agent to edit it.
        key !== ACCOUNT_OBJECTIVE_RUN_CONFIG_KEY,
    )
  );
  if (typeof visible.targetContactName === "string") {
    visible.targetContactName = withoutPrivateIdentifiers(visible.targetContactName) ?? NAME_NOT_KNOWN;
  }
  if (isNetworkSnowballTemplateConfig(visible)) {
    const participantAccess = readNetworkSnowballConfig(visible).participantAccess;
    if (!participantAccess.enabled) {
      visible.participantAccess = { enabled: false };
    }
  }
  return isSocialPatrolTemplateConfig(visible)
    ? stripRetiredSocialPatrolConfigKeys(visible) ?? visible
    : visible;
}

/**
 * The acting profile a composed contract is written for, or `null` when none is configured.
 *
 * Prefers the resolved row; falls back to the platform the dispatcher wrote onto the run config.
 * Never guesses `x` — an unresolved target means "resolve it per contact", not "assume X".
 */
function resolveActingTarget(
  config: Record<string, unknown>,
  platformTarget?: ContactNurtureTargetInfo | null,
): { platform: string; targetId: string | null } | null {
  if (platformTarget) {
    return { platform: platformTarget.platform.toLowerCase(), targetId: platformTarget.id };
  }
  const platform = typeof config.targetPlatform === "string" ? config.targetPlatform.trim() : "";
  if (!platform) return null;
  const targetId = typeof config.targetId === "string" ? config.targetId.trim() : "";
  return { platform: platform.toLowerCase(), targetId: targetId || null };
}

export function buildAgentWorkflowBrief(input: {
  template: Pick<
    WorkflowTemplate,
    "id" | "name" | "description" | "templateType" | "platform" | "systemPrompt" | "targetPersona"
  >;
  workflowRunId: string;
  config: Record<string, unknown>;
  signalsBaseUrl: string;
  systemPromptOverride?: string;
  contactWebResearchContext?: ContactWebResearchBriefContext;
  /**
   * The acting profile row, already resolved from `config.targetId` by the caller.
   *
   * A brief builder must not query the database, but it must not guess a platform either: a
   * LinkedIn target described as X produces the wrong touchpoint surfaces and an invalid writing
   * intent. `run-template-via-rtx.ts` resolves it once and passes it here.
   */
  platformTarget?: ContactNurtureTargetInfo | null;
  /** Dispatch-issued capability for a composed run; omitted for every other workflow. */
  writingScopeToken?: string;
  /** Dispatch-issued capability used to mint browser-attested Snowball identity evidence. */
  snowballIdentityScopeToken?: string;
  /** Server-prepared browser target whose session and lease are bound to this Snowball run. */
  snowballBrowserTarget?: NetworkSnowballPreparedTarget;
  /** Non-blocking browser preflight failure that forced a public-only run. */
  snowballBrowserFallback?: NetworkSnowballBrowserFallback | null;
  /** Public-only event context computed and persisted by Signals before dispatch. */
  publicEventSource?: PublicEventSourceResult | null;
  /** Server-resolved source descriptor, access outcome, and bounded public evidence. */
  sourcePreparation?: SnowballSourcePreparation | null;
  /** The contact's fresh runbook (#733), for this run's agent only: it can be private. */
  contactRunbook?: ContactRunbookView | null;
  /** For a run that continues another one (#850): what Signals knows of the earlier runs, and what is left. */
  continuedRunSection?: string | null;
}): string {
  const category = CATEGORY_LABELS[input.template.templateType] ?? input.template.templateType;
  const instructions = input.systemPromptOverride?.trim() || input.template.systemPrompt?.trim();
  const tools = getTemplateToolsHint(input.template.templateType, input.config).join(", ");
  const configJson = JSON.stringify(stripInternalConfigKeys(input.config), null, 2);
  const teardownContract = isNetworkSnowballTemplateConfig(input.config)
    ? `Call complete_workflow_run when finished. Signals releases this run's browser lease, stops the browser sessions created from this thread when no other active run uses it, leaves the shared \`signals-publish\` session and the sessions the user set up running, and schedules release of the linked terminal session after the chat-linked turn finishes — do not continue working in this thread after completion. ${REMOTE_REALTIMEX_BROWSER_NOTE}`
    : WORKFLOW_TERMINAL_TEARDOWN_AFTER_COMPLETE;
  const patrolContract = isSocialPatrolTemplateConfig(input.config)
    ? `${buildSocialPatrolBriefSection({
        workflowRunId: input.workflowRunId,
        templateId: input.template.id,
        config: input.config,
      })}\n`
    : null;
  const publishContract = isProfilePublishTemplateConfig(input.config)
    ? `${buildProfilePublishBriefSection({
        workflowRunId: input.workflowRunId,
        config: input.config,
        signalsBaseUrl: input.signalsBaseUrl,
      })}\n`
    : null;
  const nurtureContract = isContactNurtureTemplateConfig(input.config)
    ? `${buildContactNurtureBriefSection({
        workflowRunId: input.workflowRunId,
        config: input.config,
        signalsBaseUrl: input.signalsBaseUrl,
        platformTarget: input.platformTarget,
      })}\n`
    : null;
  const snowballContract = isNetworkSnowballTemplateConfig(input.config)
    ? `${buildNetworkSnowballBriefSection({
        workflowRunId: input.workflowRunId,
        templateId: input.template.id,
        config: input.config,
        signalsBaseUrl: input.signalsBaseUrl,
        snowballIdentityScopeToken: input.snowballIdentityScopeToken,
        browserTarget: input.snowballBrowserTarget,
        browserFallback: input.snowballBrowserFallback,
        publicEventSource: input.publicEventSource,
        sourcePreparation: input.sourcePreparation,
      })}\n`
    : null;
  const writingContract = isSignalsWritingTemplateConfig(input.config)
    ? `${buildWritingBriefSection({
        template: input.template,
        config: input.config,
        workflowRunId: input.workflowRunId,
        signalsBaseUrl: input.signalsBaseUrl,
      })}\n`
    : null;
  // The reusable opt-in: any workflow carrying a writing-intent composition gets the same shared
  // contract without becoming the Platform-native writing template.
  const composition = readWritingIntentComposition(input.config);
  const composedWritingContract = composition
    ? `${buildComposedWritingBriefSection({
        composition,
        templateId: input.template.id,
        templateName: input.template.name,
        workflowRunId: input.workflowRunId,
        signalsBaseUrl: input.signalsBaseUrl,
        target: resolveActingTarget(input.config, input.platformTarget),
        writingScopeToken: input.writingScopeToken,
        objective: readRunAccountObjective(input.config),
      })}\n`
    : null;
  const contactWebResearchContract =
    isContactWebResearchTemplateConfig(input.config) && input.contactWebResearchContext
      ? `${buildContactWebResearchBriefSection({
          workflowRunId: input.workflowRunId,
          config: input.config,
          signalsBaseUrl: input.signalsBaseUrl,
          context: input.contactWebResearchContext,
        })}\n`
      : null;

  const contactRunbookSection = input.contactRunbook
    ? `${buildContactRunbookBriefSection(input.contactRunbook)}\n`
    : null;

  const sections = [
    `You are executing the Signals agent workflow template "${input.template.name}".`,
    "",
    `Workflow run: ${input.workflowRunId}`,
    `Template ID: ${input.template.id}`,
    `Category: ${category}`,
    input.template.platform ? `Platform: ${input.template.platform}` : null,
    input.template.description ? `Goal: ${input.template.description}` : null,
    input.template.targetPersona ? `Audience / scope: ${input.template.targetPersona}` : null,
    "",
    "Workspace context:",
    "- Personality & guidelines: Follow `AGENTS.md` for workspace operating model, skill checklist, and privacy rules.",
    "- Workspace skills available: `realtimex-signals`, `signals-writing`, `signals-publish`, `agent-browser`.",
    "",
    instructions ? `Instructions:\n${instructions}` : null,
    "",
    "Runtime config (override with run options):",
    "```json",
    configJson,
    "```",
    "",
    "Environment setup:",
    "```bash",
    `# 1. Export base URL for CLI tools in this session:`,
    `export SIGNALS_BASE_URL="${input.signalsBaseUrl}"`,
    "",
    `# 2. Verify health and run the CLI that ships with this Local App (expect app=signals, status=ok, cliVersion):`,
    signalsCliCommand("health"),
    "```",
    "",
    "Execution requirements:",
    "1. Signals is already running — do not start or manage Local Apps via pp-cli.",
    `2. Verify health before bulk write-back: ${signalsCliCommand("health")} (or curl -s ${input.signalsBaseUrl}/api/health — expect app=signals, status=ok, cliVersion).`,
    "3. BULK INGESTION REQUIREMENT: After staging workflow-runs/<runId>/contacts.csv (or contacts.json), commit CRM rows with:",
    `   ${signalsCliCommand(`import contacts --file workflow-runs/${input.workflowRunId}/contacts.csv --dedupe --workflow-run-id ${input.workflowRunId} --template-id ${input.template.id}`)}`,
    "4. Do NOT call create_contact in a loop for bulk mining — the CLI import performs deduplication, platform claim validation, and rate-limit buffering.",
    "5. Run the CLI only through that launcher. It picks the CLI bundled with this Signals, else the npm package that health names. Prefer it over the invoke-tool.sh wrapper.",
    "6. When you create contacts or orgs via agent-tools, pass `workflowRunId` and `templateId` from this brief so Signals can attribute them to this run.",
    `7. Discover tools: GET ${input.signalsBaseUrl}/api/agent-tools`,
    `8. For single-record edits, invoke tools (${tools}) via POST ${input.signalsBaseUrl}/api/agent-tools/invoke with JSON { \"tool\": \"...\", \"input\": { ... } }.`,
    `9. Perform web search and browser work in RealTimeX (not via agent-tools). ${RESEARCH_PRIVACY_RULE}`,
    `10. FINALIZATION: When finished, call complete_workflow_run via POST ${input.signalsBaseUrl}/api/agent-tools/invoke with { "tool": "complete_workflow_run", "input": { "runId": "${input.workflowRunId}", "status": "completed", "summary": "..." } } to trigger automated follow-on cascades and webhook dispatch.`,
    `11. TEARDOWN & RESOURCE RELEASE: ${teardownContract}`,
    `12. SEVERAL RUNS IN ONE THREAD: This thread can hold other runs of this template, and this brief can reach you while you still work on one of them. It doesn't replace that run: take one run to its end, or to the question it needs answered, before you go on with the other, and call complete_workflow_run for each with its own run ID. Complete each run as soon as it is finished. Where this brief tells you to stop working or writing in this thread after that, do so only once no other run you were given here is open. Name run ${input.workflowRunId} in every question and approval request you write here. If an answer here names no run and more than one run is waiting for an answer, ask which run it is for before you act on it.`,
    "",
    patrolContract,
    publishContract,
    nurtureContract,
    snowballContract,
    writingContract,
    composedWritingContract,
    contactWebResearchContract,
    contactRunbookSection,
    input.continuedRunSection ?? null,
    "Do not call legacy in-process workflow runners. This thread is the execution lane.",
  ];

  return sections.filter((line) => line !== null).join("\n");
}

export function mergeRunConfig(
  template: Pick<WorkflowTemplate, "config">,
  overrides?: Record<string, unknown>
): Record<string, unknown> {
  return {
    ...parseTemplateConfig(template.config),
    ...(overrides ?? {}),
  };
}
