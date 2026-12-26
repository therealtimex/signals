/**
 * The next step of a contact in a Contact Relationship Nurture run (#550).
 *
 * A relationship goal says what the operator wants in the end. It doesn't say what to do today: the
 * contact may have been written to yesterday, may have answered, or may be connected already. So the
 * run decides one step per contact before it picks a channel and before anything is written.
 *
 * The code computes facts and rules steps out; the agent chooses among the rest and gives its reason.
 * A step grants nothing: every draft keeps its audit and its explicit approval.
 *
 * This file holds the rules and the words for them: no database, so that the run page, the brief and
 * the tools say the same.
 */
import { INTERACTION_TYPES, type InteractionType } from "@/lib/db/interaction-types";
import type { Platform } from "@/lib/db/platforms";
import type { RelationshipGoal } from "@/lib/relationship-goals";
import type { SurfaceId } from "@/lib/writing/surfaces";

export const NURTURE_STEPS = ["wait", "continue_conversation", "public_comment", "private_message"] as const;
export type NurtureStep = (typeof NURTURE_STEPS)[number];

export const NURTURE_STEP_LABELS: Record<NurtureStep, string> = {
  wait: "Wait and look again",
  continue_conversation: "Continue the conversation",
  public_comment: "Public comment",
  private_message: "Private message",
};

/** Where a run keeps its decisions, in `workflow_runs.result`. */
export const NURTURE_DECISIONS_RESULT_KEY = "nurtureDecisions";

const DAY_SECONDS = 86_400;

/** Both sides can have a conversation with these. */
const CONVERSATION_TYPES = ["message", "email", "dm", "comment", "reply", "call", "meeting", "quote"] as const;
/** What addresses the person. A like or a follow doesn't. */
export const NURTURE_TOUCH_TYPES = [
  ...CONVERSATION_TYPES, "intro", "connection_request",
] as const satisfies readonly InteractionType[];
const PUBLIC_TYPES: readonly string[] = ["comment", "reply", "quote"];
const PRIVATE_TYPES: readonly string[] = ["message", "dm"];

const TOUCH_LABELS: Partial<Record<InteractionType, string>> = {
  message: "a message",
  email: "an email",
  dm: "a direct message",
  comment: "a comment",
  reply: "a reply",
  call: "a call",
  meeting: "a meeting",
  intro: "an introduction",
  quote: "a quote post",
  connection_request: "a connection request",
  follow: "a follow",
};

export function nurtureTouchLabel(type: string): string {
  return (INTERACTION_TYPES as readonly string[]).includes(type)
    ? TOUCH_LABELS[type as InteractionType] ?? "a contact"
    : "a contact";
}

/** An entry about this contact. `direction` is null when nobody recorded it. */
export type NurtureTouch = {
  interactionId: string;
  type: string;
  platform: Platform | null;
  direction: "inbound" | "outbound" | "mutual" | null;
  occurredAt: number;
  /** The entry was copied from a synced engagement. */
  synced: boolean;
};

/** What the agent may report from a page that Signals has no entry for. */
export const NURTURE_OBSERVED_FACTS = [
  "last_outbound_touch",
  "reply_yes",
  "reply_no",
  "connected",
  "follows_us",
  "conversation_public",
  "conversation_private",
  "conversation_elsewhere",
] as const;
export type NurtureObservedFact = (typeof NURTURE_OBSERVED_FACTS)[number];
export type NurtureObservation = {
  fact: NurtureObservedFact;
  /**
   * When it happened, in unix seconds: the earliest and the latest moment. They differ for a day
   * without a time. Always set for `last_outbound_touch`.
   */
  at: number | null;
  until: number | null;
  /** What the agent saw, and where. */
  basis: string;
};

/** What Signals knows from entries recorded as shared. */
export type NurtureNextStepRecord = {
  platform: Platform | null;
  goal: RelationshipGoal | null;
  /** Days to wait after the last outbound touch; 0 switches the waiting time off. */
  waitDays: number;
  /** Newest first; only `NURTURE_TOUCH_TYPES`, never in the future. */
  touches: NurtureTouch[];
  /** Connected on LinkedIn, on a LinkedIn run. False means that nothing says so. */
  connected: boolean;
  /** When a shared entry says that they connected, in unix seconds; null when none does. */
  connectedAt: number | null;
  /** Follows the operator on the run's platform. False means that nothing says so. */
  followsUs: boolean;
  /** Where a draft can go: the platform's surfaces the workflow may write for. */
  surfaces: { comment: SurfaceId | null; direct_message: SurfaceId | null };
};

export const NURTURE_RULED_OUT_CODES = [
  "waiting_time",
  "no_conversation",
  "platform_unknown",
  "linkedin_only",
  "already_connected",
  "already_follows",
  "no_surface",
] as const;
export type NurtureRuledOutCode = (typeof NURTURE_RULED_OUT_CODES)[number];

export type NurtureStepOption = {
  step: NurtureStep;
  ruledOut: NurtureRuledOutCode | null;
  /** The surface to write for. Null for `wait`, and where Signals can't hold the draft. */
  surface: SurfaceId | null;
};

export type NurtureNextStepState = {
  lastTouch: { type: string | null; platform: Platform | null; at: number; source: "record" | "agent" } | null;
  /** The last thing they said to the operator, answer or not. */
  lastInbound: { type: string; platform: Platform | null; at: number } | null;
  /** Until when the waiting time runs; null when it doesn't run now. */
  waitUntil: number | null;
  /** `unknown` is no answer on record. It is not a no. */
  reply: "yes" | "no" | "unknown";
  replySource: "record" | "agent" | null;
  /**
   * Why an answer that is known doesn't count: `time`, it came on the day of the last touch and no
   * time tells who wrote last; `date`, it was reported without its date.
   */
  answerUnclear: "time" | "date" | null;
  connection: "connected" | "unknown";
  connectionSource: "record" | "agent" | null;
  followsUs: "yes" | "unknown";
  followsUsSource: "record" | "agent" | null;
  options: NurtureStepOption[];
};

/** From the operator, alone or together with the contact. */
export function isOutbound(touch: Pick<NurtureTouch, "direction">): boolean {
  return touch.direction === "outbound" || touch.direction === "mutual";
}

export function isAnswer(touch: NurtureTouch): boolean {
  return (touch.direction === "inbound" || touch.direction === "mutual")
    && (CONVERSATION_TYPES as readonly string[]).includes(touch.type);
}

/**
 * The sync stores a LinkedIn connection request as an introduction. Any other introduction, also one
 * whose origin isn't known, is an ordinary message.
 */
function isConnectionRequest(touch: NurtureTouch): boolean {
  return touch.type === "connection_request"
    || (touch.type === "intro" && touch.platform === "linkedin" && touch.synced);
}

/** The latest report of a fact counts. */
function lastReport(observed: readonly NurtureObservation[], facts: readonly NurtureObservedFact[]) {
  const wanted = new Set(facts);
  return observed.findLast((entry) => wanted.has(entry.fact)) ?? null;
}

export function evaluateNurtureNextStep(
  record: NurtureNextStepRecord,
  observed: readonly NurtureObservation[],
  now: number,
): NurtureNextStepState {
  const recorded = record.touches.find(isOutbound) ?? null;
  const reported = lastReport(observed, ["last_outbound_touch"]);
  // A report can move the last touch to a later moment, never to an earlier one. A day without a
  // time counts to its end.
  const lastTouch: NurtureNextStepState["lastTouch"] =
    reported?.until != null && (!recorded || reported.until > recorded.occurredAt)
      ? { type: null, platform: null, at: reported.until, source: "agent" }
      : recorded
        ? { type: recorded.type, platform: recorded.platform, at: recorded.occurredAt, source: "record" }
        : null;
  // The earliest moment of the last touch: it isn't older than the one on record.
  const lastTouchFrom = lastTouch?.source === "agent"
    ? Math.max(reported?.at ?? 0, recorded?.occurredAt ?? 0)
    : lastTouch?.at ?? 0;

  const lastAnswer = record.touches.find(isAnswer) ?? null;
  // A meeting or call of both sides is a touch and its own answer.
  const answered = lastAnswer !== null && lastTouch !== null
    && (lastAnswer.occurredAt > lastTouch.at || (lastTouch.source === "record" && lastAnswer === recorded));
  const reportedReply = lastReport(observed, ["reply_yes", "reply_no"]);
  const reportedYes = reportedReply?.fact === "reply_yes" ? reportedReply : null;
  // An answer to an earlier message, or one without a date, only shows that a conversation exists.
  const reportedAnswer = reportedYes?.at != null && (!lastTouch || reportedYes.at >= lastTouch.at);
  const reply = answered || reportedAnswer ? "yes" : reportedReply?.fact === "reply_no" ? "no" : "unknown";

  function unclearAnswer(): NurtureNextStepState["answerUnclear"] {
    if (reply !== "unknown" || !lastTouch) return null;
    const sameDayOnRecord = lastAnswer !== null && lastTouchFrom < lastTouch.at && lastAnswer.occurredAt >= lastTouchFrom;
    if (sameDayOnRecord || (reportedYes?.until != null && reportedYes.until >= lastTouchFrom)) return "time";
    return reportedYes && reportedYes.at === null ? "date" : null;
  }

  const onLinkedIn = record.platform === "linkedin";
  const reportedConnection = onLinkedIn && lastReport(observed, ["connected"]) !== null;
  const connected = onLinkedIn && (record.connected || reportedConnection);
  const reportedFollow = lastReport(observed, ["follows_us"]) !== null;
  const followsUs = record.followsUs || reportedFollow;

  // A connection with a known date is an accepted request only if it isn't older than the request. A
  // reported day without a time counts from its start, as for an answer. An entry goes before a report.
  const connectedAt = record.connectedAt
    ?? observed.findLast((entry) => entry.fact === "connected" && entry.at !== null)?.at
    ?? null;
  const accepted = connected && recorded !== null && lastTouch?.source === "record" && isConnectionRequest(recorded)
    && (connectedAt === null || connectedAt >= recorded.occurredAt);
  const waitEnd = lastTouch ? lastTouch.at + record.waitDays * DAY_SECONDS : null;
  const waitUntil = waitEnd !== null && waitEnd > now && reply !== "yes" && !accepted ? waitEnd : null;

  const surfaceFor = (kind: "comment" | "direct_message") => record.surfaces[kind];

  function forGoal(kind: "comment" | "direct_message"): NurtureRuledOutCode | null {
    if (waitUntil !== null) return "waiting_time";
    if (!record.platform) return "platform_unknown";
    if (record.goal === "connect" && !onLinkedIn) return "linkedin_only";
    if ((record.goal === "connect" || record.goal === "follow_back") && connected) return "already_connected";
    if (record.goal === "follow_back" && followsUs) return "already_follows";
    return surfaceFor(kind) ? null : "no_surface";
  }

  const reportedConversation = lastReport(observed, [
    "conversation_public", "conversation_private", "conversation_elsewhere",
  ]);
  const hasConversation = lastAnswer !== null || reportedConversation !== null || reportedYes !== null;

  function conversationSurface(): SurfaceId | null {
    const kind = reportedConversation
      ? reportedConversation.fact === "conversation_public"
        ? "comment"
        : reportedConversation.fact === "conversation_private" ? "direct_message" : null
      : recordedKind(lastAnswer ?? (reportedReply ? recorded : null));
    // A private draft for the connect goal is a connection request, not an answer in a conversation.
    if (!kind || (kind === "direct_message" && record.goal === "connect")) return null;
    return surfaceFor(kind);
  }

  function recordedKind(touch: NurtureTouch | null): "comment" | "direct_message" | null {
    if (!touch || !record.platform || touch.platform !== record.platform) return null;
    if (PUBLIC_TYPES.includes(touch.type)) return "comment";
    return PRIVATE_TYPES.includes(touch.type) ? "direct_message" : null;
  }

  const continueRuledOut = waitUntil !== null ? "waiting_time" : hasConversation ? null : "no_conversation";
  const comment = forGoal("comment");
  const message = forGoal("direct_message");
  return {
    lastTouch,
    lastInbound: lastAnswer
      ? { type: lastAnswer.type, platform: lastAnswer.platform, at: lastAnswer.occurredAt }
      : null,
    waitUntil,
    reply,
    replySource: answered ? "record" : reply === "unknown" ? null : "agent",
    answerUnclear: unclearAnswer(),
    connection: connected ? "connected" : "unknown",
    connectionSource: connected ? (record.connected ? "record" : "agent") : null,
    followsUs: followsUs ? "yes" : "unknown",
    followsUsSource: followsUs ? (record.followsUs ? "record" : "agent") : null,
    options: [
      { step: "wait", ruledOut: null, surface: null },
      {
        step: "continue_conversation",
        ruledOut: continueRuledOut,
        surface: continueRuledOut ? null : conversationSurface(),
      },
      { step: "public_comment", ruledOut: comment, surface: comment ? null : surfaceFor("comment") },
      { step: "private_message", ruledOut: message, surface: message ? null : surfaceFor("direct_message") },
    ],
  };
}

/** The day of a moment, in the given time zone or in that of the computer that Signals runs on. */
export function formatNurtureDate(unix: number, timeZone?: string): string {
  return new Date(unix * 1000).toLocaleDateString("en-GB", {
    day: "numeric", month: "long", year: "numeric", ...(timeZone ? { timeZone } : {}),
  });
}

/** Where the date or the event of the next look comes from (#553). */
export const NURTURE_REVIEW_RULES = ["waiting_time", "agent_date", "event"] as const;
export type NurtureReviewRule = (typeof NURTURE_REVIEW_RULES)[number];

/** Said wherever a next look is shown. Signals has nothing that would do it. */
export const NURTURE_NO_REMINDER = "Signals sets no reminder and starts no new run for this.";

/** "8 January 2027, the end of the waiting time (Asia/Ho_Chi_Minh time)" */
export function describeLookAgainDate(at: number, review: { timeZone: string; rule: NurtureReviewRule | null } | undefined): string {
  if (!review) return `${formatNurtureDate(at)} (time zone not recorded)`;
  const rule = review.rule === "waiting_time" ? ", the end of the waiting time" : "";
  return `${formatNurtureDate(at, review.timeZone)}${rule} (${review.timeZone} time)`;
}

export function formatNurtureDateTime(unix: number): string {
  const time = new Date(unix * 1000).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return `${formatNurtureDate(unix)}, ${time}`;
}

/** The setting's name and explanation, wherever a nurture run is started. */
export const NURTURE_WAIT_LABEL = "Wait after your last message";
/** Which messages count. Said before anything about the waiting time. */
export const NURTURE_WAIT_COUNTS =
  "Counts your messages, comments, calls, meetings and connection requests that are saved as shared or that the agent finds in the conversation. Entries are private unless they are saved as shared, also the ones that the agent records after you have sent a message.";
export const NURTURE_WAIT_HINT =
  `${NURTURE_WAIT_COUNTS} For this long after the last one that counts, the agent proposes nothing new to the contact, unless they answered it or, for a connection request that is saved as shared, accepted it.`;

export function formatWaitDays(days: number): string {
  if (days === 0) return "No waiting time";
  return days === 1 ? "1 day" : `${days} days`;
}

export function describeUnclearAnswer(unclear: "time" | "date"): string {
  return unclear === "time"
    ? "They wrote on the day of that contact, too. Who wrote last isn't clear without the time of both."
    : "An answer was reported without its date. Whether it came after that contact isn't clear without the date.";
}

/** Why a step isn't open. Read by the agent and by the operator. */
export function describeRuledOut(
  code: NurtureRuledOutCode,
  context: Pick<NurtureNextStepState, "waitUntil" | "answerUnclear"> & { waitDays: number },
): string {
  switch (code) {
    case "waiting_time":
      return [
        `There is a waiting time of ${formatWaitDays(context.waitDays)} after the last contact from your side${
          context.waitUntil === null ? "" : `, until ${formatNurtureDate(context.waitUntil)}`
        }.`,
        ...(context.answerUnclear ? [describeUnclearAnswer(context.answerUnclear)] : []),
      ].join(" ");
    case "no_conversation":
      return "No conversation with them is known.";
    case "platform_unknown":
      return "The platform of this contact isn't known.";
    case "linkedin_only":
      return "The goal is a connection, and connection requests exist only on LinkedIn.";
    case "already_connected":
      return "They are already connected, so there is nothing to ask for with this goal.";
    case "already_follows":
      return "They already follow, so there is nothing to ask for with this goal.";
    case "no_surface":
      return "This run can't write a draft of this kind for the platform.";
  }
}

/**
 * Changes when the run page has something new to show about next steps: a decision, a draft, or the
 * end of the run. The page then renders again on the server, once.
 */
export function nurtureNextStepsStamp(run: { result: string | null; drafts: number; finished: boolean }): string {
  let decisions: unknown = null;
  try {
    decisions = (JSON.parse(run.result ?? "{}") as Record<string, unknown> | null)?.[NURTURE_DECISIONS_RESULT_KEY] ?? null;
  } catch {
    // A result that can't be read holds no decisions.
  }
  return JSON.stringify([decisions, run.drafts, run.finished]);
}
