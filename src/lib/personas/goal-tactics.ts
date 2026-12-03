import { stripSeenPostCitations } from "@/lib/persona/citations";
import {
  RELATIONSHIP_GOAL_LABELS,
  type RelationshipGoal,
  type RelationshipGoalStatus,
} from "@/lib/relationship-goals";

export interface ContactGoalContext {
  id: string;
  name: string;
  firstName?: string | null;
  lastName?: string | null;
  company?: string | null;
  title?: string | null;
  platform?: string | null;
  platformHandle?: string | null;
  relationshipGoal?: RelationshipGoal | string | null;
  relationshipGoalStatus?: RelationshipGoalStatus | string | null;
}

export interface PersonaGoalContext {
  archetype?: string | null;
  tone?: string | null;
  summary?: string | null;
  interests?: string[] | string | null;
  conversionTriggers?: string[] | string | null;
  engagementFormats?: string[] | string | null;
}

export interface GoalTactic {
  goal: RelationshipGoal;
  goalLabel: string;
  headline: string;
  strategy: string;
  recommendedActions: string[];
  suggestedDraft: string;
  agentPrompt: string;
}

// A persona field the model filled without evidence (persona synthesis requires a tone even when
// there is nothing to go on). Tactic text must not paste these (#593).
// A fixed list of the ways a persona value says its evidence is missing. "none" must not run on
// into a hyphenated word, so a real tone like "None-too-formal" survives.
const UNKNOWN_MARKER =
  /^(?:(?:unknown|unclear|unspecified|undetermined|undefined|not specified|not available|not provided|n\/a|insufficient|indeterminate|not determinable|cannot be determined|unable to determine|(?:not enough|no|limited) (?:information|data))\b|none(?![-\w]))|(?:available|insufficient|enough|limited|no) evidence/i;

function known(value: string | null | undefined): string | null {
  // A seen-post citation (#593) is the persona's provenance; tactic copy and drafts never carry it.
  const trimmed = value ? stripSeenPostCitations(value) : undefined;
  return trimmed && !UNKNOWN_MARKER.test(trimmed) ? trimmed : null;
}

function knownList(field: unknown): string[] {
  return parseArrayField(field).flatMap((value) => known(value) ?? []);
}

function parseArrayField(field: unknown): string[] {
  if (Array.isArray(field)) return field.map(String);
  if (typeof field === "string" && field.trim()) {
    try {
      const parsed = JSON.parse(field);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      return field.split(",").map((s) => s.trim()).filter(Boolean);
    }
  }
  return [];
}

/** LinkedIn invitation notes: 200 characters fits the free-account limit as well as Premium's 300. */
export const CONNECTION_NOTE_MAX = 200;

export function generateGoalTactic(
  contact: ContactGoalContext,
  persona?: PersonaGoalContext | null,
  overrideGoal?: RelationshipGoal | null,
  options?: { signalsBaseUrl?: string; taskId?: string },
): GoalTactic | null {
  const goal = (overrideGoal ?? contact.relationshipGoal) as RelationshipGoal | null;
  if (!goal || !(goal in RELATIONSHIP_GOAL_LABELS)) {
    return null;
  }

  const name = contact.firstName || contact.name || "this contact";
  const handle = contact.platformHandle ? `@${contact.platformHandle.replace(/^@/, "")}` : name;
  const company = contact.company || "their project";
  const role = known(contact.title) || known(persona?.archetype);
  const tone = known(persona?.tone) || "thoughtful and authentic";

  const interests = knownList(persona?.interests);
  const conversionTriggers = knownList(persona?.conversionTriggers);

  const interestsList = interests.length > 0
    ? interests.slice(0, 3).join(", ")
    : "their core domain";

  // Only a trigger the persona actually has; with none, the tactic makes no motivation claim.
  const trigger = conversionTriggers[0] ?? null;

  const baseUrl = options?.signalsBaseUrl || "$SIGNALS_BASE_URL";
  const taskCompletion = options?.taskId
    ? `\n   d. Mark CRM task done: POST ${baseUrl}/api/agent-tools/invoke with { "tool": "update_task", "input": { "taskId": "${options.taskId}", "status": "done" } }`
    : "";

  const platform = (contact.platform || "x").toLowerCase();
  const platformTarget = platform === "linkedin" ? "linkedin" : platform === "facebook" ? "facebook" : "x";
  const isLinkedIn = platformTarget === "linkedin";
  const isFacebook = platformTarget === "facebook";
  const platformName = isLinkedIn ? "LinkedIn" : isFacebook ? "Facebook" : "X";
  const replyInteractionType = isLinkedIn || isFacebook ? "comment" : "reply";
  const connectAction = isLinkedIn ? "send connection request to" : "follow";
  const connectLabel = isLinkedIn ? "connection" : "follow-back";

  // A connection request exists only on LinkedIn; elsewhere the matching goal is follow_back.
  if (goal === "connect" && !isLinkedIn) return null;

  switch (goal) {
    case "connect": {
      // A note only when the persona's evidence gives a topic to name; otherwise no note at all,
      // rather than a generic or invented reason. 200 characters fits LinkedIn's shortest limit.
      const noteTopic = interests.length > 0 ? interests.slice(0, 2).join(" and ") : null;
      const note = noteTopic ? `Hi ${name}, I'd like to connect about ${noteTopic}.`.slice(0, CONNECTION_NOTE_MAX) : "";
      const request = note
        ? `Send a connection request to ${handle} from the acting profile with a short note about ${noteTopic}.`
        : `Send a connection request to ${handle} from the acting profile without a note: the persona gives no evidence-backed topic to name.`;
      return {
        goal,
        goalLabel: RELATIONSHIP_GOAL_LABELS[goal],
        headline: `LinkedIn Connection Request for ${name}`,
        strategy: note
          ? `Connect with ${name} on LinkedIn, naming ${noteTopic}, which the persona evidence supports.`
          : `Connect with ${name} on LinkedIn without a note.`,
        recommendedActions: [
          `Check that ${name} is not already a 1st-degree connection.`,
          request,
          `When ${name} accepts, log connection_accepted; that marks the goal achieved.`,
        ],
        suggestedDraft: note,
        agentPrompt: `Prepare a LinkedIn connection request to ${handle} (${name}) from the acting profile:
1. Open ${handle}'s LinkedIn profile via RealTimeX Browser / CDP and read the connection degree. If ${name} is already a 1st-degree connection, mark the goal achieved with update_contact { "contactId": "${contact.id}", "relationshipGoalStatus": "achieved" } and stop.
2. Propose the connection request ${note ? `with this note (${CONNECTION_NOTE_MAX} characters at most): "${note}"` : "without a note"}. It is sent only after the operator approves it.
3. WRITE BACK TO SIGNALS CRM (Required):
   a. When ${name} accepts, log it; this marks the connect goal achieved:
      POST ${baseUrl}/api/agent-tools/invoke
      { "tool": "log_interaction", "input": { "contactId": "${contact.id}", "interactionType": "connection_accepted", "summary": "${name} accepted the connection request" } }
   b. Until then, keep the goal in progress:
      POST ${baseUrl}/api/agent-tools/invoke
      { "tool": "update_contact", "input": { "contactId": "${contact.id}", "relationshipGoalStatus": "in_progress" } }${taskCompletion}`,
      };
    }

    case "follow_back": {
      return {
        goal,
        goalLabel: RELATIONSHIP_GOAL_LABELS[goal],
        headline: `3-Touch ${isLinkedIn ? "Connection" : "Follow-Back"} Strategy for ${name}`,
        strategy: `${trigger ? `${name} responds to ${trigger}. ` : ""}Establish familiarity and technical credibility before connecting/following to trigger a natural ${connectLabel}.`,
        recommendedActions: [
          `Like ${name}'s latest milestone or project update about ${company}.`,
          `${isLinkedIn ? "Leave a thoughtful comment" : "Reply with a concise, high-signal technical observation"} on ${interestsList} in a ${tone} tone.`,
          `${isLinkedIn ? "Send a connection request to" : "Follow"} ${handle} from the acting profile after positive interaction.`,
        ],
        suggestedDraft: `Great work scaling ${company}. The focus on ${interestsList} is especially relevant as the space matures.`,
        agentPrompt: `Execute 3-touch ${connectLabel} protocol on ${handle} (${name}):
1. Inspect recent posts by ${handle} on ${platformName} via RealTimeX Browser / CDP.
2. Leave a high-value comment on their post about ${interestsList} (Suggested angle: "${name}, great work scaling ${company}...").
3. ${isLinkedIn ? "Send connection request to" : "Follow"} ${handle} from the acting profile after commenting.
4. WRITE BACK TO SIGNALS CRM (Required):
   a. Save published comment to Signals Content:
      POST ${baseUrl}/api/content
      { "body": "<published comment text>", "contentType": "reply", "status": "published", "origin": "authored", "direction": "outbound", "platformTarget": "${platformTarget}", "platformUrl": "<published comment url>", "contactId": "${contact.id}" }
   b. Log interaction touchpoint:
      POST ${baseUrl}/api/agent-tools/invoke
      { "tool": "log_interaction", "input": { "contactId": "${contact.id}", "interactionType": "${replyInteractionType}", "summary": "Commented on ${handle}'s post on ${interestsList} and ${isLinkedIn ? "sent connection request" : "followed"}" } }
   c. Update contact goal status:
      POST ${baseUrl}/api/agent-tools/invoke
      { "tool": "update_contact", "input": { "contactId": "${contact.id}", "relationshipGoalStatus": "in_progress" } }${taskCompletion}`,
      };
    }

    case "repost_amplification": {
      return {
        goal,
        goalLabel: RELATIONSHIP_GOAL_LABELS[goal],
        headline: `Organic Amplification & Repost Plan for ${name}`,
        strategy: `${trigger ? `${role ? `As a ${role}, ` : ""}${name} values ${trigger}. ` : ""}Highlighting ${company} in a curated teardown or spotlight can showcase it to ${handle}'s audience.`,
        recommendedActions: [
          `Draft a curated spotlight post or breakdown featuring ${company} and tag ${handle}.`,
          `Highlight the unique mechanic or value proposition of ${company} around ${interestsList}.`,
          `Engage with ${name}'s reply when they acknowledge the spotlight.`,
        ],
        suggestedDraft: `Fascinating approach by ${handle} with ${company} — tackling ${interestsList} with a fresh model. Worth checking out${trigger ? ` for anyone tracking ${trigger}` : ""}.`,
        agentPrompt: `Draft and publish an organic spotlight post for ${handle} (${name}, ${company}):
1. Draft high-signal spotlight highlighting ${company}'s work on ${interestsList} and tag ${handle}.
2. Publish post via RealTimeX Browser session.
3. WRITE BACK TO SIGNALS CRM (Required):
   a. Save published post to Signals Content:
      POST ${baseUrl}/api/content
      { "body": "<published post text>", "contentType": "post", "status": "published", "origin": "authored", "direction": "outbound", "platformTarget": "${platformTarget}", "platformUrl": "<published post url>", "contactId": "${contact.id}" }
   b. Log interaction touchpoint:
      POST ${baseUrl}/api/agent-tools/invoke
      { "tool": "log_interaction", "input": { "contactId": "${contact.id}", "interactionType": "${isLinkedIn ? "comment" : "quote"}", "summary": "Published spotlight breakdown tagging ${handle}" } }
   c. Update contact goal status:
      POST ${baseUrl}/api/agent-tools/invoke
      { "tool": "update_contact", "input": { "contactId": "${contact.id}", "relationshipGoalStatus": "in_progress" } }${taskCompletion}`,
      };
    }

    case "mutual_engagement": {
      return {
        goal,
        goalLabel: RELATIONSHIP_GOAL_LABELS[goal],
        headline: `Peer Engagement & Rapport Building with ${name}`,
        strategy: `Build reciprocal engagement by answering ${name}'s open questions and contributing to their threads with genuine domain expertise.`,
        recommendedActions: [
          `Monitor ${handle}'s feed for questions, polls, or debate posts on ${interestsList}.`,
          `Provide an answer that gives specific data or practical solutions without pitching.`,
          `Acknowledge their responses promptly to build conversational momentum.`,
        ],
        suggestedDraft: `We noticed a similar pattern when testing ${interestsList} — decoupling the distribution layer made the biggest difference.`,
        agentPrompt: `Engage on ${handle}'s active discussions:
1. Find latest discussion post from ${handle} regarding ${interestsList}.
2. Post an authoritative, value-dense answer in a ${tone} tone.
3. WRITE BACK TO SIGNALS CRM (Required):
   a. Save comment to Signals Content:
      POST ${baseUrl}/api/content
      { "body": "<reply text>", "contentType": "reply", "status": "published", "origin": "authored", "direction": "outbound", "platformTarget": "${platformTarget}", "platformUrl": "<published reply url>", "contactId": "${contact.id}" }
   b. Log interaction:
      POST ${baseUrl}/api/agent-tools/invoke
      { "tool": "log_interaction", "input": { "contactId": "${contact.id}", "interactionType": "${replyInteractionType}", "summary": "Contributed domain answer to ${handle}'s thread" } }
   c. Update contact status:
      POST ${baseUrl}/api/agent-tools/invoke
      { "tool": "update_contact", "input": { "contactId": "${contact.id}", "relationshipGoalStatus": "in_progress" } }${taskCompletion}`,
      };
    }

    case "warm_conversation": {
      return {
        goal,
        goalLabel: RELATIONSHIP_GOAL_LABELS[goal],
        headline: `Direct Conversation / DM Outreach for ${name}`,
        strategy: `${trigger ? `${name} is motivated by ${trigger}. ` : ""}Bridge recent public interactions into a private message asking for their feedback or sharing a specific resource.`,
        recommendedActions: [
          `Verify that at least 2 public interactions (likes/replies) have been completed.`,
          `Send a short, personalized ${isLinkedIn ? "message" : "DM"} referencing their work on ${company}.`,
          `Keep the ask low-friction: share a relevant insight or ask for their perspective on ${interestsList}.`,
        ],
        suggestedDraft: `Hey ${name}, loved your recent point about ${interestsList}. Had a quick thought on how that relates to ${company} — open to comparing notes?`,
        agentPrompt: `Send warm ${isLinkedIn ? "message" : "DM"} outreach to ${handle} (${name}):
1. Send personalized ${isLinkedIn ? "message" : "DM"} referencing public engagement on ${company}${trigger ? ` focusing on ${trigger}` : ""}.
2. WRITE BACK TO SIGNALS CRM (Required):
   a. Save message to Signals Content:
      POST ${baseUrl}/api/content
      { "body": "<${isLinkedIn ? "message" : "dm"} text>", "contentType": "dm", "status": "published", "origin": "authored", "direction": "outbound", "platformTarget": "${platformTarget}", "contactId": "${contact.id}" }
   b. Log interaction:
      POST ${baseUrl}/api/agent-tools/invoke
      { "tool": "log_interaction", "input": { "contactId": "${contact.id}", "interactionType": "${isLinkedIn ? "message" : "dm"}", "summary": "Sent warm ${isLinkedIn ? "message" : "DM"} to ${handle} regarding ${interestsList}" } }
   c. Update contact status:
      POST ${baseUrl}/api/agent-tools/invoke
      { "tool": "update_contact", "input": { "contactId": "${contact.id}", "relationshipGoalStatus": "in_progress" } }${taskCompletion}`,
      };
    }

    case "partnership": {
      return {
        goal,
        goalLabel: RELATIONSHIP_GOAL_LABELS[goal],
        headline: `Partnership & Co-Marketing Proposal for ${name}`,
        strategy: `${trigger ? `Align with ${name}'s goal of ${trigger}. ` : ""}Propose a mutual collaboration, cross-promotion, or ecosystem integration.`,
        recommendedActions: [
          `Identify a complementary distribution or integration hook between your product and ${company}.`,
          `Draft a structured proposal highlighting mutual audience reach in ${interestsList}.`,
          `Reach out through ${handle} with concrete mutual value metrics.`,
        ],
        suggestedDraft: `Hey ${name}, seeing great alignment between our ecosystems around ${interestsList}. Would love to explore a joint co-marketing feature that gives ${company} extra distribution.`,
        agentPrompt: `Draft partnership proposal for ${name} (${company}):
1. Scope mutual co-marketing opportunity around ${interestsList}${trigger ? ` emphasizing ${trigger}` : ""}.
2. Reach out to ${handle} or stage brief in CRM.
3. WRITE BACK TO SIGNALS CRM (Required):
   a. Log interaction touchpoint:
      POST ${baseUrl}/api/agent-tools/invoke
      { "tool": "log_interaction", "input": { "contactId": "${contact.id}", "interactionType": "email", "summary": "Staged partnership proposal for ${name} on ${interestsList}" } }
   b. Update contact status:
      POST ${baseUrl}/api/agent-tools/invoke
      { "tool": "update_contact", "input": { "contactId": "${contact.id}", "relationshipGoalStatus": "in_progress" } }${taskCompletion}`,
      };
    }
  }
}
