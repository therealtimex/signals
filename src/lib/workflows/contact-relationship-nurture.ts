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
 *
 * Since #550 the run first decides the next step per contact (`nurture-next-step.ts`), and waiting is
 * one of them. The goal no longer fixes the channel.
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
import { NURTURE_WRITING_SURFACES, readWritingIntentComposition } from "@/lib/writing/writing-intent";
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
import { formatWaitDays } from "@/lib/workflows/nurture-next-step";
import { RTX_PUBLISH_SESSION_NAME } from "@/lib/publish/constants";

export const CONTACT_RELATIONSHIP_NURTURE_TEMPLATE_NAME = "Contact Relationship Nurture";

/** Marker key in template config. */
export const CONTACT_NURTURE_CONFIG_KEY = "contactNurture";

export const CONTACT_NURTURE_CONFIG_VERSION = 1;

export type ContactNurtureSliderKey =
  | "maxTargets"
  | "maxActionsPerRun"
  | "delayBetweenActionsSeconds"
  | "waitDaysAfterTouch";

export const CONTACT_NURTURE_SLIDERS: Record<ContactNurtureSliderKey, SliderBounds> = {
  maxTargets: { min: 1, max: 50, step: 1, fallback: 10 },
  maxActionsPerRun: { min: 1, max: 20, step: 1, fallback: 5 },
  delayBetweenActionsSeconds: { min: 15, max: 60, step: 5, fallback: 30 },
  // Shown as "Wait after your last message" (#550). 0 switches it off.
  waitDaysAfterTouch: { min: 0, max: 30, step: 1, fallback: 5 },
};

export interface ContactNurtureConfig {
  /** `platform_targets.id` of the acting profile, or null. */
  targetId: string | null;
  relationshipGoalFilter: "all" | RelationshipGoal;
  maxTargets: number;
  maxActionsPerRun: number;
  delayBetweenActionsSeconds: number;
  /** Days without a new proposal after the last outbound touch that counts, unless they answered or accepted it. */
  waitDaysAfterTouch: number;
  requireApproval: boolean;
  autoAchieveOnMilestone: boolean;
}

type NurtureSurfaceKind = "comment" | "direct_message";

/**
 * What a relationship goal asks for, per kind of draft.
 *
 * The recorded next step picks the kind (#550). `surfaceKind` is only the one that the goal's own
 * dispatch prompt describes. Every entry lands on a send-less surface: an assist-only workflow
 * proposes, so a publish-capable spotlight post is deliberately absent (a repost ask is earned in a
 * comment here).
 */
export const NURTURE_TOUCHPOINT_PLAN: Record<
  RelationshipGoal,
  { surfaceKind: NurtureSurfaceKind; writingGoal: WritingGoal; deliverables: Record<NurtureSurfaceKind, string> }
> = {
  follow_back: {
    surfaceKind: "comment",
    writingGoal: "follows",
    deliverables: {
      comment: "a high-signal comment on their recent post that earns the follow back",
      direct_message: "a draft-only direct message that refers to a real public interaction and does not ask for the follow",
    },
  },
  connect: {
    // No invitation-note surface exists; the note is drafted like a short direct message.
    surfaceKind: "direct_message",
    writingGoal: "follows",
    deliverables: {
      comment: "a comment of substance on their recent post, without a word about connecting",
      direct_message: "a draft-only connection-request note (200 characters at most) naming only a topic from the persona evidence, or no note when the evidence gives none",
    },
  },
  repost_amplification: {
    surfaceKind: "comment",
    writingGoal: "reposts",
    deliverables: {
      comment: "a comment that gives them a reason to amplify our work",
      direct_message: "a draft-only direct message that names one piece of our work and why it may interest their audience",
    },
  },
  mutual_engagement: {
    surfaceKind: "comment",
    writingGoal: "replies",
    deliverables: {
      comment: "an authoritative answer or perspective on their active discussion",
      direct_message: "a draft-only direct message that takes up one point of their active discussion",
    },
  },
  warm_conversation: {
    surfaceKind: "direct_message",
    writingGoal: "replies",
    deliverables: {
      comment: "a comment on their recent post that they can easily answer",
      direct_message: "a draft-only direct message referencing a real public interaction",
    },
  },
  partnership: {
    surfaceKind: "direct_message",
    writingGoal: "leads",
    deliverables: {
      comment: "a comment on their recent post about a topic both sides work on, without a pitch",
      direct_message: "a draft-only partnership proposal grounded in allowlisted evidence",
    },
  },
};

/** The writing surface for an acting platform and touchpoint kind, or null when unsupported. */
export function resolveNurtureSurface(
  platform: string,
  surfaceKind: NurtureSurfaceKind,
): SurfaceId | null {
  const surface = parseSurfaceId(
    `${platform.toLowerCase()}/${surfaceKind === "comment" && platform.toLowerCase() === "x" ? "reply" : surfaceKind}`,
  );
  return surface && (NURTURE_WRITING_SURFACES as readonly SurfaceId[]).includes(surface)
    ? surface
    : null;
}

/** The same, without the surfaces that the operator took out of the template. */
export function nurtureSurfaceForRun(
  config: Record<string, unknown>,
  platform: string,
  surfaceKind: NurtureSurfaceKind,
): SurfaceId | null {
  const surface = resolveNurtureSurface(platform, surfaceKind);
  const enabled = readWritingIntentComposition(config)?.surfaces;
  return surface && (!enabled || enabled.includes(surface)) ? surface : null;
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
    waitDaysAfterTouch: clampContactNurtureSlider("waitDaysAfterTouch", config.waitDaysAfterTouch),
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
    waitDaysAfterTouch: clampContactNurtureSlider("waitDaysAfterTouch", config.waitDaysAfterTouch),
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
    waitDaysAfterTouch: CONTACT_NURTURE_SLIDERS.waitDaysAfterTouch.fallback,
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
  workflowRunId: string,
): string[] {
  const session = target?.sessionName ?? RTX_PUBLISH_SESSION_NAME;
  const checked = target
    ? ` Signals checked at dispatch that it is signed in to ${CONTACT_NURTURE_PLATFORM_LABELS[target.platform]}${target.verifiedHandle ? ` as ${target.verifiedHandle}` : ""}.`
    : " It is the session the operator signed in to in Settings → Platform connections.";
  // A connection is tied to one tab at a time, and two runs can work at once. Publishing uses the plain name.
  const connection = `${session}-nurture-${workflowRunId.slice(-8)}`;
  const ab = `agent-browser --session ${connection}`;
  // The check reads one platform. When the run's own platform is another one, or unresolved, say so
  // rather than imply every platform was checked.
  const otherPlatforms = target && runPlatform !== target.platform
    ? [`    Signals checked only ${CONTACT_NURTURE_PLATFORM_LABELS[target.platform]}. Before you read a page on another platform, confirm \`${session}\` is signed in there; if it is not, treat it as not signed in.`]
    : [];
  return [
    `    Browser: use only the RealTimeX Browser session \`${session}\` for every page you read.${checked}`,
    ...otherPlatforms,
    `    Other agents can use \`${session}\` at the same time. Open a tab of your own in it, work only in that tab, and leave the other tabs alone. As soon as you have read the pages, and always before you wait for the operator or end the run, close it with \`${ab} tab close <its targetId, or its ID before 0.34.0>\` and then run \`${ab} close\`, which ends only this run's agent-browser connection: it prints "Browser closed", but the RealTimeX Browser stays open. Never run \`close\` without \`--session ${connection}\`, and never \`close --all\`. If you need a page later, run \`${ab} connect <remoteDebugPort>\` again first, and then open a new tab the same way. Without it, agent-browser starts another browser, where nobody is signed in. While a contact's page is open, and before you use anything from it, check in your tab that the page's address and the name on it are that contact's.`,
    `    Your tab: run \`${ab} connect <remoteDebugPort>\`, with the remoteDebugPort that \`realtimex-pp-cli list-browser-sessions --agent --compact=false --data-source live --no-cache\` gives for \`${session}\`, and note the tabs that \`${ab} tab --json\` lists. RealTimeX refuses \`agent-browser tab new\`, so open the first page with \`realtimex-pp-cli start-browser-session ${session} --url '<address of the first page>'\`, and only while that list shows \`${session}\` running. That command opens only the websites allowed for this session: if it refuses your first page, open the home page of the platform that the session is signed in to, and go on from there with agent-browser. List the tabs again: yours is the new one. Other agents open tabs, too, so check its address. Run \`${ab} --pin-tab tab <its targetId>\`, and then \`${ab} open '<address>'\` for the next pages. Use \`--session ${connection}\` in every agent-browser command of this run: it names only agent-browser's own connection.`,
    `    agent-browser before 0.34.0 answers "Unknown command: --pin-tab". Then run \`${ab} tab <ID of your tab, such as t3>\` before every page command, because this version goes over to every tab that opens. Before 0.26.0 that ID is a number that changes when a tab closes, so look it up by its page each time. If your tab is closed before you are done (tab_gone), open a new one the same way.`,
    "    Never run `create-browser-session`, `stop-browser-session` or `delete-browser-session`, and never browse in another RealTimeX Browser session, even if a skill suggests an isolated one.",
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

  const surfaceFor = (kind: NurtureSurfaceKind) =>
    resolvedPlatform ? nurtureSurfaceForRun(input.config, resolvedPlatform, kind) : null;
  const surfaces = { comment: surfaceFor("comment"), direct_message: surfaceFor("direct_message") };
  const draftSteps = [
    { step: "public_comment", kind: "comment" },
    { step: "private_message", kind: "direct_message" },
  ] as const;

  const touchpointRows = goalsInScope.flatMap((goal) => {
    const plan = NURTURE_TOUCHPOINT_PLAN[goal];
    const label = `    - ${goal} (${RELATIONSHIP_GOAL_LABELS[goal]})`;
    if (goal === "connect" && resolvedPlatform && resolvedPlatform !== "linkedin") {
      return [`${label}: LinkedIn-only — a ${resolvedPlatform} contact has no connection request; report it as unsupported and skip.`];
    }
    return [
      `${label}, writingGoal=${plan.writingGoal}:`,
      ...draftSteps.map(({ step, kind }) => {
        const surface = surfaces[kind];
        if (surface) return `      ${step}: surface=${surface} — propose ${plan.deliverables[kind]}.`;
        return resolvedPlatform
          ? `      ${step}: no such surface on ${resolvedPlatform} in this run.`
          : `      ${step}: propose ${plan.deliverables[kind]}.`;
      }),
    ];
  });

  // The write-back logs each touchpoint by its surface (#593): a direct message as dm, a comment as
  // comment on LinkedIn and Facebook and as reply on X. A run whose goals the rows above skip
  // (connect off LinkedIn, or a platform with no such surface) has no touchpoint to log.
  const hasDraftGoal = !resolvedPlatform || isLinkedIn || goalsInScope.some((goal) => goal !== "connect");
  const writeBackTypes: Array<{ touchpoint: string; type: string }> = [];
  if (hasDraftGoal && (surfaces.direct_message || !resolvedPlatform)) {
    writeBackTypes.push({ touchpoint: "a direct-message touchpoint", type: "dm" });
  }
  if (hasDraftGoal && !resolvedPlatform) {
    writeBackTypes.push({ touchpoint: "a comment touchpoint on LinkedIn or Facebook", type: "comment" });
    writeBackTypes.push({ touchpoint: "a reply touchpoint on X", type: "reply" });
  } else if (hasDraftGoal && surfaces.comment) {
    writeBackTypes.push(surfaces.comment === "x/reply"
      ? { touchpoint: "a reply touchpoint", type: "reply" }
      : { touchpoint: "a comment touchpoint", type: "comment" });
  }
  const writeBackCall = (type: string) =>
    `       { "tool": "log_interaction", "input": { "contactId": "<contactId>", "interactionType": "${type}", "proposal": true, "summary": "<proposed touchpoint, variant id, and approval state>" } }`;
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
    ...buildContactNurtureBrowserLines(readContactNurtureBrowserTarget(input.config), resolvedPlatform, input.workflowRunId),
    `N1. Query unachieved contacts via query_contacts({ relationshipGoalStatus: "not_started" }) and query_contacts({ relationshipGoalStatus: "in_progress" }).`,
    `N2. For each contact, call get_contact({ contactId, runId: ${JSON.stringify(input.workflowRunId)} }) for recipient context — persona, conversion triggers, tone, platform. This answers "who is receiving and what is relevant"; it never answers "who is speaking" and never becomes a fact in the artifact.`,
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
    ...buildNextStepLines(input.workflowRunId, nurture.waitDaysAfterTouch, resolvedPlatform === null),
    "N4. Touchpoint proposals — emit one writing intent per contact whose recorded step is a draft, and follow the shared writing-intent contract below. Use the line of the contact's goal and the recorded step. Do not draft prose from these instructions:",
    ...touchpointRows,
    ...(resolvedPlatform ? [] : ["    For each of these, resolve the acting profile for this contact's platform and pick the matching surface from the capability rows."]),
    "    - continue_conversation, for every goal: propose an answer to what was said last in that conversation, with the goal's writingGoal.",
    "    Write for the `surface` that record_next_step returned.",
    "    For each intent set `recipient` to the contact reference, `goal.id` to the relationship goal, `target` to the acting profile above, and `sourceRefs` to the allowlisted evidence you actually read. Attach the intent as `metadata.writing.intent` on upsert_variant.",
    ...(readRunAccountObjective(input.config)
      ? ["    Account objective: every intent carries this run's `objective` reference and an `ask` (see \"Account objective\" in the shared writing-intent contract below). State the ask before drafting, then choose the touchpoint deliverable above to serve the ask, not the reverse."]
      : []),
    "    Personality is the speaker; the contact is the recipient. Never write contact facts, persona attributes, relationship notes, or private CRM fields into IDENTITY.md, SOUL.md, VOICE.md, or BRAND.md.",
    `N5. Approval gate: present proposals in this thread in batches of 3–5 and wait for explicit operator approval before calling materialize_variant. Approvals, rejections, and revision requests may also be made by the operator on the Signals run page (\`/dashboard/workflows/${input.workflowRunId}\`). Before materialize_variant and before complete_workflow_run, re-read each variant through get_writing_context; variants[] carries approval, materialization, and revisionRequest. Skip materialized proposals, do not re-present rejected proposals, and produce a revision for any revisionRequest before asking again. If one of the variants, or the answer of materialize_variant, has \`outdated\`, a newer shared entry came after the recorded step: tell the operator what it says before you go on with that draft. Never manufacture approval evidence.`,
    "N6. A refused intent is a result, not a failure: report the persisted Personality status, capability, or target reason and move on. Never repair drift by editing Personality files.",
    "    If EVERY writing intent was explicitly refused by the writing contract or Personality and NO proposal or draft was produced, call complete_workflow_run with result.writingOutcome: \"refused_no_draft\" and the refusal reason in errors or summary, even when status is \"completed\". Skip N7c/d in that case: Signals settles the dispatch's open task and goal. Omit writingOutcome if any proposal or draft was produced, or if there was no explicit refusal; zero drafts alone is not a refusal.",
    "N7. WRITE-BACK TO SIGNALS (record every proposal):",
    `    a. The approved, materialized proposal is the content record — materialize_variant owns that boundary. Do not POST ${input.signalsBaseUrl}/api/content for a proposal, and never mark one published.`,
    `    b. Log the proposed touchpoint in Signals. Keep "proposal": true: it marks the entry as proposed, so that it doesn't count as contact with the person:`,
    `       POST ${input.signalsBaseUrl}/api/agent-tools/invoke with JSON:`,
    ...writeBackLines,
    `    c. If the runtime config has a taskId (a goal-tactic dispatch), complete that task once its proposal is logged, or once a step without a draft is recorded:`,
    `       POST ${input.signalsBaseUrl}/api/agent-tools/invoke with JSON:`,
    `       { "tool": "update_task", "input": { "taskId": "<taskId>", "runId": ${JSON.stringify(input.workflowRunId)}, "status": "done" } }`,
    `    d. Update contact relationship goal progress:`,
    `       POST ${input.signalsBaseUrl}/api/agent-tools/invoke with JSON:`,
    `       { "tool": "update_contact", "input": { "contactId": "<contactId>", "runId": ${JSON.stringify(input.workflowRunId)}, "relationshipGoalStatus": "in_progress" } }`,
    `N8. Attribute all created items to workflow run ${input.workflowRunId} and report summary with links in this thread.`,
  ];

  return lines.join("\n");
}

/**
 * The decision before the proposal (#550). It stands between N3 and N4 so that the numbers that
 * goal prompts and older instructions refer to stay as they are.
 */
function buildNextStepLines(workflowRunId: string, waitDays: number, detectsPlatform: boolean): string[] {
  const waiting = waitDays === 0
    ? "The operator set no waiting time."
    : `The operator wants no new proposal for ${formatWaitDays(waitDays)} after the last contact from their side, on any channel, unless the contact answered it or, for a connection request that is saved as shared, accepted it.`;
  return [
    "N3a. Next step — for each contact that you go on with, decide one step and record it before any writing. This comes before the instructions above and before N4: where they name a comment or a message, that is what to propose if it is the recorded step.",
    `    \`nextStep\` in the get_contact answer has the facts that Signals knows and says which steps are open: wait, continue_conversation, public_comment, private_message. ${waiting} Signals counts only entries recorded as shared; private entries are always left out, whether there are any or not.`,
    "    Choose one open step and give your own reason. `unknown` means that nothing is recorded: don't take a missing answer for a refusal, for interest or for a mood.",
    `    POST the decision as { "tool": "record_next_step", "input": { "runId": ${JSON.stringify(workflowRunId)}, "contactId": "<contactId>", "step": "<step>", "reason": "<why this step now>", "alternatives": [{ "step": "<another open step>", "reason": "<why not now>" }], "evidence": [{ "interactionId": "<from recentTouches>" }, { "url": "<page you read>", "note": "<what it shows>" }] } }.`,
    `    Add what you saw on a page and \`nextStep\` doesn't have as \`observed\`: [{ "fact": "last_outbound_touch", "date": "<YYYY-MM-DDTHH:MM, or YYYY-MM-DD if the page shows no time>", "basis": "<what you saw, and where>" }]. Give the time whenever the page shows one: without it Signals can't tell who wrote last on that day, and goes on waiting. The other facts are reply_yes (they answered the operator's last message, whatever they said; it needs its date, and an answer to an older message doesn't count), reply_no (you read the conversation and it has no answer), connected, follows_us, conversation_public, conversation_private and conversation_elsewhere; report only what you saw. Signals checks the steps again with them, and may then rule out the one you chose: choose among those that are open.`,
    ...(detectsPlatform
      ? ["    This run has no platform of its own: add \"platform\" with the one you work on for this contact."]
      : []),
    "    The operator reads the reason, the notes and the basis on the run page. Write them for that reader, and never put text or links from a private entry, a private message, a private CRM field, a private runbook or a private persona into them.",
    "    If the step is wait, add \"lookAgainAt\" (a date) or \"lookAgainWhen\" (an event). Then write no draft for this contact, log no interaction and leave the goal's status as it is: N4, N5, N7b and N7d don't apply, and it doesn't count toward the proposal limit. Waiting is a finished, successful result: count the contact in successItems, and never report it as refused_no_draft.",
    "    If the answer has `surface: null` for another step, Signals can't hold that draft: write none, log no interaction, and name the step in your report for the operator.",
    "    A step is no permission: every draft still needs its audit and the approval of N5.",
    "    If record_next_step is not available, go on with N4 and say in your report that no decision was recorded.",
  ];
}
