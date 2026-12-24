/**
 * "Contact Relationship Nurture" — a relationship progression workflow executed in the Terminal
 * Agent lane.
 *
 * It queries active CRM contacts with assigned relationship goals (follow_back,
 * repost_amplification, mutual_engagement, warm_conversation, partnership), observes live social
 * streams for milestones, and proposes persona-grounded touchpoints.
 *
 * Since #410 it does not author prose from its own instructions. Every touchpoint is a
 * `WritingIntent` handed to the shared writing pipeline (`writing-composition.ts`), which owns
 * Personality voice, target gates, audit, explicit approval, materialization, and lineage. The
 * mandate is `assist_only` (#377): draft, audit, propose — never publish, comment, reply, or send.
 */

import {
  clampSlider,
  type SliderBounds,
} from "@/lib/workflows/template-field-utils";
import {
  RELATIONSHIP_GOAL_ENUM,
  RELATIONSHIP_GOAL_LABELS,
  type RelationshipGoal,
} from "@/lib/relationship-goals";
import { parseSurfaceId, type SurfaceId } from "@/lib/writing/surfaces";
import { NURTURE_WRITING_SURFACES } from "@/lib/writing/writing-intent";
import {
  buildWritingIntentCompositionConfig,
  readRunAccountObjective,
} from "@/lib/workflows/writing-composition";
import type { WritingGoal } from "@/lib/workflows/signals-writing";
import {
  readNurtureApprovalGate,
  resolveNurtureApprovalGate,
} from "@/lib/workflows/nurture-approval-gate";
import {
  NO_SIGNED_IN_SESSION_ERROR_CODE,
  readContactNurtureBrowserTarget,
  readContactNurturePlatform,
  type ContactNurtureBrowserTarget,
} from "@/lib/workflows/contact-nurture-browser-target";
import { RTX_PUBLISH_SESSION_NAME } from "@/lib/publish/constants";

export const CONTACT_RELATIONSHIP_NURTURE_TEMPLATE_NAME = "Contact Relationship Nurture";

/** Marker key in template config. */
export const CONTACT_NURTURE_CONFIG_KEY = "contactNurture";

export const CONTACT_NURTURE_CONFIG_VERSION = 1;

export type ContactNurtureSliderKey =
  | "maxTargets"
  | "maxActionsPerRun"
  | "delayBetweenActionsSeconds";

export const CONTACT_NURTURE_SLIDERS: Record<ContactNurtureSliderKey, SliderBounds> = {
  maxTargets: { min: 1, max: 50, step: 1, fallback: 10 },
  maxActionsPerRun: { min: 1, max: 20, step: 1, fallback: 5 },
  delayBetweenActionsSeconds: { min: 15, max: 60, step: 5, fallback: 30 },
};

export interface ContactNurtureConfig {
  /** `platform_targets.id` of the acting profile, or null. */
  targetId: string | null;
  relationshipGoalFilter: "all" | RelationshipGoal;
  maxTargets: number;
  maxActionsPerRun: number;
  delayBetweenActionsSeconds: number;
  requireApproval: boolean;
  autoAchieveOnMilestone: boolean;
}

/**
 * How a relationship goal becomes a writing surface.
 *
 * Every entry lands on a send-less surface: an assist-only workflow proposes, so a publish-capable
 * spotlight post is deliberately absent (a repost ask is earned in a comment here).
 */
export const NURTURE_TOUCHPOINT_PLAN: Record<
  RelationshipGoal,
  { surfaceKind: "comment" | "direct_message"; writingGoal: WritingGoal; deliverable: string }
> = {
  follow_back: {
    surfaceKind: "comment",
    writingGoal: "follows",
    deliverable: "a high-signal comment on their recent post that earns the follow back",
  },
  connect: {
    // No invitation-note surface exists; the note is drafted like a short direct message.
    surfaceKind: "direct_message",
    writingGoal: "follows",
    deliverable: "a draft-only connection-request note (200 characters at most) naming only a topic from the persona evidence, or no note when the evidence gives none",
  },
  repost_amplification: {
    surfaceKind: "comment",
    writingGoal: "reposts",
    deliverable: "a comment that gives them a reason to amplify our work",
  },
  mutual_engagement: {
    surfaceKind: "comment",
    writingGoal: "replies",
    deliverable: "an authoritative answer or perspective on their active discussion",
  },
  warm_conversation: {
    surfaceKind: "direct_message",
    writingGoal: "replies",
    deliverable: "a draft-only direct message referencing a real public interaction",
  },
  partnership: {
    surfaceKind: "direct_message",
    writingGoal: "leads",
    deliverable: "a draft-only partnership proposal grounded in allowlisted evidence",
  },
};

/** The writing surface for an acting platform and touchpoint kind, or null when unsupported. */
export function resolveNurtureSurface(
  platform: string,
  surfaceKind: "comment" | "direct_message",
): SurfaceId | null {
  const surface = parseSurfaceId(
    `${platform.toLowerCase()}/${surfaceKind === "comment" && platform.toLowerCase() === "x" ? "reply" : surfaceKind}`,
  );
  return surface && (NURTURE_WRITING_SURFACES as readonly SurfaceId[]).includes(surface)
    ? surface
    : null;
}

export function isContactNurtureTemplateConfig(config: Record<string, unknown>): boolean {
  return Boolean(config[CONTACT_NURTURE_CONFIG_KEY]);
}

export function clampContactNurtureSlider(key: ContactNurtureSliderKey, value: unknown): number {
  return clampSlider(CONTACT_NURTURE_SLIDERS[key], value);
}

export function readContactNurtureConfig(config: Record<string, unknown>): ContactNurtureConfig {
  const goalFilter = typeof config.relationshipGoalFilter === "string" &&
    (config.relationshipGoalFilter === "all" || (RELATIONSHIP_GOAL_ENUM as readonly string[]).includes(config.relationshipGoalFilter))
    ? (config.relationshipGoalFilter as "all" | RelationshipGoal)
    : "all";

  return {
    targetId: typeof config.targetId === "string" && config.targetId.trim()
      ? config.targetId.trim()
      : null,
    relationshipGoalFilter: goalFilter,
    maxTargets: clampContactNurtureSlider("maxTargets", config.maxTargets),
    maxActionsPerRun: clampContactNurtureSlider("maxActionsPerRun", config.maxActionsPerRun),
    delayBetweenActionsSeconds: clampContactNurtureSlider(
      "delayBetweenActionsSeconds",
      config.delayBetweenActionsSeconds,
    ),
    requireApproval: typeof config.requireApproval === "boolean" ? config.requireApproval : true,
    autoAchieveOnMilestone: typeof config.autoAchieveOnMilestone === "boolean" ? config.autoAchieveOnMilestone : true,
  };
}

/**
 * The writing-intent opt-in nurture carries.
 *
 * Kept as its own export so `seedTemplates` can merge it into an existing install's config without
 * clobbering operator-tuned sliders. `surfaces` keeps a list the operator shortened.
 */
export function buildContactNurtureWritingComposition(
  surfaces?: readonly SurfaceId[],
): Record<string, unknown> {
  return buildWritingIntentCompositionConfig({ consumer: "contact_relationship_nurture", surfaces });
}

export function buildContactNurtureRunConfig(
  config: ContactNurtureConfig,
): Record<string, unknown> {
  return {
    [CONTACT_NURTURE_CONFIG_KEY]: { version: CONTACT_NURTURE_CONFIG_VERSION },
    ...buildContactNurtureWritingComposition(),
    targetId: config.targetId,
    relationshipGoalFilter: config.relationshipGoalFilter,
    maxTargets: clampContactNurtureSlider("maxTargets", config.maxTargets),
    maxActionsPerRun: clampContactNurtureSlider("maxActionsPerRun", config.maxActionsPerRun),
    delayBetweenActionsSeconds: clampContactNurtureSlider(
      "delayBetweenActionsSeconds",
      config.delayBetweenActionsSeconds,
    ),
    requireApproval: config.requireApproval,
    autoAchieveOnMilestone: config.autoAchieveOnMilestone,
  };
}

export function buildContactNurtureTemplateConfig(
  overrides?: Partial<ContactNurtureConfig>,
): Record<string, unknown> {
  const defaults: ContactNurtureConfig = {
    targetId: null,
    relationshipGoalFilter: "all",
    maxTargets: CONTACT_NURTURE_SLIDERS.maxTargets.fallback,
    maxActionsPerRun: CONTACT_NURTURE_SLIDERS.maxActionsPerRun.fallback,
    delayBetweenActionsSeconds: CONTACT_NURTURE_SLIDERS.delayBetweenActionsSeconds.fallback,
    requireApproval: true,
    autoAchieveOnMilestone: true,
  };

  return {
    [CONTACT_NURTURE_CONFIG_KEY]: CONTACT_NURTURE_CONFIG_VERSION,
    ...buildContactNurtureWritingComposition(),
    ...defaults,
    ...(overrides ?? {}),
  };
}

export interface ContactNurtureTargetInfo {
  id: string;
  platform: string;
  name: string;
  handle?: string | null;
}

/**
 * #645: name the one browser session the run may use. Without it, an agent created its own
 * isolated session, which was signed out and kept running after the run.
 */
function buildContactNurtureBrowserLines(
  target: ContactNurtureBrowserTarget | null,
  runPlatform: string | null,
): string[] {
  const session = target?.sessionName ?? RTX_PUBLISH_SESSION_NAME;
  const checked = target
    ? ` Signals checked at dispatch that it is signed in to ${CONTACT_NURTURE_PLATFORM_LABELS[target.platform]}${target.verifiedHandle ? ` as ${target.verifiedHandle}` : ""}.`
    : " It is the session the operator signed in to in Settings → Platform connections.";
  // The check reads one platform. When the run's own platform is another one, or unresolved, say so
  // rather than imply every platform was checked.
  const otherPlatforms = target && runPlatform !== target.platform
    ? [`    Signals checked only ${CONTACT_NURTURE_PLATFORM_LABELS[target.platform]}. Before you read a page on another platform, confirm \`${session}\` is signed in there; if it is not, treat it as not signed in.`]
    : [];
  return [
    `    Browser: use only the RealTimeX Browser session \`${session}\` for every page you read.${checked}`,
    ...otherPlatforms,
    "    Never run `create-browser-session`, `stop-browser-session` or `delete-browser-session`, and never use another session name, even if a skill suggests an isolated session.",
    `    If \`${session}\` is missing, stopped, or no longer signed in when you browse, read nothing: call complete_workflow_run with status "failed", result.errorCode "${NO_SIGNED_IN_SESSION_ERROR_CODE}" and the reason.`,
  ];
}

const CONTACT_NURTURE_PLATFORM_LABELS: Record<ContactNurtureBrowserTarget["platform"], string> = {
  linkedin: "LinkedIn",
  x: "X",
  facebook: "Facebook",
};

export function buildContactNurtureBriefSection(input: {
  workflowRunId: string;
  config: Record<string, unknown>;
  signalsBaseUrl: string;
  platformTarget?: ContactNurtureTargetInfo | null;
}): string {
  const nurture = readContactNurtureConfig(input.config);
  const gate = readNurtureApprovalGate(input.config) ?? resolveNurtureApprovalGate(null);
  const goalText = nurture.relationshipGoalFilter === "all"
    ? `All assigned relationship goals (${RELATIONSHIP_GOAL_ENUM.join(", ")})`
    : `Only "${nurture.relationshipGoalFilter}" goals`;

  // Null when no acting profile is configured. Do not fall back to "x": claiming a platform the
  // operator never selected produces the wrong touchpoint surfaces and an invalid writing intent.
  const resolvedPlatform = input.platformTarget?.platform?.toLowerCase() || readContactNurturePlatform(input.config);
  const isLinkedIn = resolvedPlatform === "linkedin";
  const isFacebook = resolvedPlatform === "facebook";
  const platformLabel = isLinkedIn ? "LinkedIn" : isFacebook ? "Facebook" : "X";

  const targetName = input.platformTarget
    ? `${platformLabel}: ${input.platformTarget.name || input.platformTarget.handle}${input.platformTarget.handle ? ` (${input.platformTarget.handle})` : ""} [ID: ${input.platformTarget.id}]`
    : (typeof input.config.targetName === "string"
        ? `${platformLabel}: ${input.config.targetName}${input.config.targetHandle ? ` (${input.config.targetHandle})` : ""}${nurture.targetId ? ` [ID: ${nurture.targetId}]` : ""}`
        : (nurture.targetId ? `Target ID: ${nurture.targetId}` : "Auto-detect default acting target per contact platform"));

  const goalsInScope = (nurture.relationshipGoalFilter === "all"
    ? RELATIONSHIP_GOAL_ENUM
    : [nurture.relationshipGoalFilter]) as readonly RelationshipGoal[];

  const touchpointRows = goalsInScope.map((goal) => {
    const plan = NURTURE_TOUCHPOINT_PLAN[goal];
    const label = `    - ${goal} (${RELATIONSHIP_GOAL_LABELS[goal]})`;
    if (goal === "connect" && resolvedPlatform && resolvedPlatform !== "linkedin") {
      return `${label}: LinkedIn-only — a ${resolvedPlatform} contact has no connection request; report it as unsupported and skip.`;
    }
    if (!resolvedPlatform) {
      return `${label}: surfaceKind=${plan.surfaceKind}, writingGoal=${plan.writingGoal} — resolve the acting profile for this contact's platform, pick the matching ${plan.surfaceKind} surface from the capability rows, and propose ${plan.deliverable}.`;
    }
    const surface = resolveNurtureSurface(resolvedPlatform, plan.surfaceKind);
    return surface
      ? `${label}: surface=${surface}, writingGoal=${plan.writingGoal} — propose ${plan.deliverable}.`
      : `${label}: no ${plan.surfaceKind} surface on ${resolvedPlatform} — report it as unsupported and skip.`;
  });

  // The write-back logs each touchpoint by its surface (#593): a direct message as dm, a comment as
  // comment on LinkedIn and Facebook and as reply on X. A goal the rows above skip (connect off
  // LinkedIn, or a platform with no such surface) has no touchpoint to log.
  const loggedGoals = goalsInScope.filter((goal) => {
    if (!resolvedPlatform) return true;
    if (goal === "connect" && resolvedPlatform !== "linkedin") return false;
    return resolveNurtureSurface(resolvedPlatform, NURTURE_TOUCHPOINT_PLAN[goal].surfaceKind) !== null;
  });
  const goalsBySurface = (kind: "comment" | "direct_message") =>
    loggedGoals.filter((goal) => NURTURE_TOUCHPOINT_PLAN[goal].surfaceKind === kind);
  const dmGoals = goalsBySurface("direct_message");
  const commentGoals = goalsBySurface("comment");
  const writeBackTypes: Array<{ touchpoint: string; type: string }> = [];
  if (dmGoals.length) writeBackTypes.push({ touchpoint: `a direct-message touchpoint (${dmGoals.join(", ")})`, type: "dm" });
  if (commentGoals.length) {
    const goals = commentGoals.join(", ");
    if (isLinkedIn || isFacebook) writeBackTypes.push({ touchpoint: `a comment touchpoint (${goals})`, type: "comment" });
    else if (resolvedPlatform) writeBackTypes.push({ touchpoint: `a reply touchpoint (${goals})`, type: "reply" });
    else {
      writeBackTypes.push({ touchpoint: `a comment touchpoint on LinkedIn or Facebook (${goals})`, type: "comment" });
      writeBackTypes.push({ touchpoint: `a reply touchpoint on X (${goals})`, type: "reply" });
    }
  }
  const writeBackCall = (type: string) =>
    `       { "tool": "log_interaction", "input": { "contactId": "<contactId>", "interactionType": "${type}", "summary": "<proposed touchpoint, variant id, and approval state>" } }`;
  const writeBackLines = writeBackTypes.length === 0
    ? ["       (None: this run's goals have no touchpoint on this platform.)"]
    : writeBackTypes.length === 1
    ? [writeBackCall(writeBackTypes[0]!.type)]
    : writeBackTypes.flatMap(({ touchpoint, type }) => [`       For ${touchpoint}:`, writeBackCall(type)]);

  const lines = [
    "Contact Relationship Nurture execution contract:",
    `N0. Goal filter: ${goalText}. Max targets to inspect: ${nurture.maxTargets}. Max touchpoint proposals: ${nurture.maxActionsPerRun}. Approval gate: ${gate.mode} (${gate.reason}).`,
    `    Acting Profile: ${targetName}. Active Platform: ${resolvedPlatform ?? "unresolved — detect per contact"}.`,
    "    Mandate: assist_only. This workflow drafts, audits, and proposes. It never publishes, comments, replies, sends a message, opens a publish job, or schedules one.",
    ...buildContactNurtureBrowserLines(readContactNurtureBrowserTarget(input.config), resolvedPlatform),
    `N1. Query unachieved contacts via query_contacts({ relationshipGoalStatus: "not_started" }) and query_contacts({ relationshipGoalStatus: "in_progress" }).`,
    "N2. For each contact, call get_contact({ contactId }) for recipient context — persona, conversion triggers, tone, platform. This answers \"who is receiving and what is relevant\"; it never answers \"who is speaking\" and never becomes a fact in the artifact.",
    isLinkedIn
      ? "N3. Observe only: inspect the contact's live LinkedIn profile / post stream for milestone achievements. Read, never interact."
      : isFacebook
        ? "N3. Observe only: inspect the contact's Facebook profile / activity stream for milestone achievements. Read, never interact."
        : "N3. Observe only: inspect the contact's live social stream for milestone achievements. Read, never interact.",
    nurture.autoAchieveOnMilestone
      ? isLinkedIn
        ? `    Auto-achieve is ON: For a connect goal, if the profile already shows a first-degree connection, mark the goal achieved with update_contact({ contactId, runId: ${JSON.stringify(input.workflowRunId)}, relationshipGoalStatus: "achieved" }) and stop. Only when you observe the contact accept a request, log that event with log_interaction({ contactId, runId: ${JSON.stringify(input.workflowRunId)}, interactionType: \"connection_accepted\" }), which marks the goal achieved; following or reposting is not evidence for connect. For other goals, if contact is now connected / following the acting profile or reposted our content, immediately call update_contact({ contactId, runId: ${JSON.stringify(input.workflowRunId)}, relationshipGoalStatus: \"achieved\" }) and record milestone.`
        : `    Auto-achieve is ON: If contact is now following the acting profile or reposted our content, immediately call update_contact({ contactId, runId: ${JSON.stringify(input.workflowRunId)}, relationshipGoalStatus: \"achieved\" }) and record milestone.`
      : "    Auto-achieve is OFF: Log observed milestone in thread for operator review.",
    ...(!nurture.autoAchieveOnMilestone && goalsInScope.includes("connect") && (isLinkedIn || !resolvedPlatform)
      ? ["    When the current contact’s goal is connect on LinkedIn and you observe an existing first-degree connection or an observed request acceptance, report it for operator review. Leave the goal and interaction history unchanged, skip further work on this contact, and continue with the next contact."]
      : []),
    "N4. Touchpoint proposals — emit one writing intent per contact and follow the shared writing-intent contract below. Do not draft prose from these instructions:",
    ...touchpointRows,
    "    For each intent set `recipient` to the contact reference, `goal.id` to the relationship goal, `target` to the acting profile above, and `sourceRefs` to the allowlisted evidence you actually read. Attach the intent as `metadata.writing.intent` on upsert_variant.",
    ...(readRunAccountObjective(input.config)
      ? ["    Account objective: every intent carries this run's `objective` reference and an `ask` (see \"Account objective\" in the shared writing-intent contract below). State the ask before drafting, then choose the touchpoint deliverable above to serve the ask, not the reverse."]
      : []),
    "    Personality is the speaker; the contact is the recipient. Never write contact facts, persona attributes, relationship notes, or private CRM fields into IDENTITY.md, SOUL.md, VOICE.md, or BRAND.md.",
    `N5. Approval gate: present proposals in this thread in batches of 3–5 and wait for explicit operator approval before calling materialize_variant. Approvals, rejections, and revision requests may also be made on the Signals run page (\`/dashboard/workflows/${input.workflowRunId}\`). Before materialize_variant and before complete_workflow_run, re-read each variant through get_writing_context; variants[] carries approval, materialization, and revisionRequest. Skip materialized proposals, do not re-present rejected proposals, and produce a revision for any revisionRequest before asking again. Never manufacture approval evidence.`,
    "N6. A refused intent is a result, not a failure: report the persisted Personality status, capability, or target reason and move on. Never repair drift by editing Personality files.",
    "    If EVERY writing intent was explicitly refused by the writing contract or Personality and NO proposal or draft was produced, call complete_workflow_run with result.writingOutcome: \"refused_no_draft\" and the refusal reason in errors or summary, even when status is \"completed\". Skip N7c/d in that case: Signals settles the dispatch's open task and goal. Omit writingOutcome if any proposal or draft was produced, or if there was no explicit refusal; zero drafts alone is not a refusal.",
    "N7. WRITE-BACK TO SIGNALS (record every proposal):",
    `    a. The approved, materialized proposal is the content record — materialize_variant owns that boundary. Do not POST ${input.signalsBaseUrl}/api/content for a proposal, and never mark one published.`,
    `    b. Log the proposed touchpoint in Signals via:`,
    `       POST ${input.signalsBaseUrl}/api/agent-tools/invoke with JSON:`,
    ...writeBackLines,
    `    c. If the runtime config has a taskId (a goal-tactic dispatch), complete that task once its proposal is logged:`,
    `       POST ${input.signalsBaseUrl}/api/agent-tools/invoke with JSON:`,
    `       { "tool": "update_task", "input": { "taskId": "<taskId>", "runId": ${JSON.stringify(input.workflowRunId)}, "status": "done" } }`,
    `    d. Update contact relationship goal progress:`,
    `       POST ${input.signalsBaseUrl}/api/agent-tools/invoke with JSON:`,
    `       { "tool": "update_contact", "input": { "contactId": "<contactId>", "runId": ${JSON.stringify(input.workflowRunId)}, "relationshipGoalStatus": "in_progress" } }`,
    `N8. Attribute all created items to workflow run ${input.workflowRunId} and report summary with links in this thread.`,
  ];

  return lines.join("\n");
}
