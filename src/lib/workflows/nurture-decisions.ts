/**
 * The next-step decisions of a Contact Relationship Nurture run (#550): the facts they stand on, how
 * they are stored with the run, and how they are read back. The rules are in `nurture-next-step.ts`.
 *
 * Only entries recorded as shared are read here. A private entry changes no answer, no rule and no
 * stored decision, and no text says whether there are any.
 */
import { and, desc, eq, inArray, lte } from "drizzle-orm";
import { z } from "zod";
import { AgentToolError } from "@/lib/agent-tools/types";
import { mergedIntoContactId, resolveSurvivingContactId } from "@/lib/contacts/dedupe/merge";
import { db, type DbRunner } from "@/lib/db/client";
import { PLATFORM_ENUM, isPlatform, type Platform } from "@/lib/db/platforms";
import { findOwnerConnection, isConnectGoalFromPrivateRecord } from "@/lib/db/queries/connect-goal";
import type { ContactDTO } from "@/lib/db/queries/contact-dto";
import { getContactById } from "@/lib/db/queries/contacts";
import { resolveTargetById } from "@/lib/db/queries/platform-targets";
import { isNotProposed, isProposedInteraction } from "@/lib/db/queries/interaction-proposals";
import { interactions, workflowRuns } from "@/lib/db/schema";
import { RELATIONSHIP_GOAL_ENUM, type RelationshipGoal } from "@/lib/relationship-goals";
import { SURFACE_IDS } from "@/lib/writing/surfaces";
import {
  isContactNurtureTemplateConfig,
  nurtureSurfaceForRun,
  readContactNurtureConfig,
} from "@/lib/workflows/contact-relationship-nurture";
import {
  isContactNurtureBrowserPlatform,
  readContactNurturePlatform,
} from "@/lib/workflows/contact-nurture-browser-target";
import {
  NURTURE_DECISIONS_RESULT_KEY,
  NURTURE_OBSERVED_FACTS,
  NURTURE_REVIEW_RULES,
  NURTURE_RULED_OUT_CODES,
  NURTURE_STEPS,
  NURTURE_TOUCH_TYPES,
  describeRuledOut,
  evaluateNurtureNextStep,
  isAnswer,
  isOutbound,
  type NurtureNextStepRecord,
  type NurtureNextStepState,
  type NurtureObservation,
  type NurtureStep,
  type NurtureTouch,
} from "@/lib/workflows/nurture-next-step";
import { parseTemplateConfig } from "@/lib/workflows/template-config";

/** More than any run may inspect; a bound for what a run can store. */
export const MAX_NURTURE_DECISIONS_PER_RUN = 100;
const RECENT_TOUCHES = 10;
/** Said in every answer, so that it says nothing about this contact. */
export const PRIVATE_ENTRIES_NOTE =
  "Only entries recorded as shared are counted. Private entries are always left out, and nothing here says whether there are any.";

const platformSchema = z.enum(PLATFORM_ENUM).nullable();
const sourceSchema = z.enum(["record", "agent"]);

const evidenceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("interaction"),
    interactionId: z.string(),
    type: z.string(),
    direction: z.enum(["inbound", "outbound", "mutual"]).nullable(),
    platform: platformSchema,
    occurredAt: z.number(),
    note: z.string().nullable(),
    /** The entry is a logged proposal: nothing was sent. */
    proposal: z.literal(true).optional().catch(undefined),
  }),
  z.object({ kind: z.literal("url"), url: z.string(), note: z.string().nullable() }),
]);

function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** What the decision and its next look stand on (#553). Decisions recorded before that have none. */
const reviewSchema = z.object({
  /** Of the computer that Signals ran on: days without a time were read in it. */
  timeZone: z.string().min(1).refine(isTimeZone),
  /** Where `lookAgainAt` comes from; `event` when only `lookAgainWhen` is set, null when neither is. */
  rule: z.enum(NURTURE_REVIEW_RULES).nullable(),
  /** The shared entry that `facts.lastTouch` is; null when the agent reported it, or there is none. */
  lastTouchInteractionId: z.string().nullable(),
  /** The shared entry that `facts.lastInbound` is. */
  lastInboundInteractionId: z.string().nullable(),
  /** Who looks again by itself: nobody. */
  mechanism: z.literal("none"),
});

const nurtureDecisionSchema = z.object({
  contactId: z.string().min(1),
  step: z.enum(NURTURE_STEPS),
  reason: z.string(),
  alternatives: z.array(z.object({ step: z.enum(NURTURE_STEPS), reason: z.string() })),
  ruledOut: z.array(z.object({ step: z.enum(NURTURE_STEPS), code: z.enum(NURTURE_RULED_OUT_CODES) })),
  evidence: z.array(evidenceSchema),
  observed: z.array(z.object({
    fact: z.enum(NURTURE_OBSERVED_FACTS), at: z.number().nullable(), until: z.number().nullable(), basis: z.string(),
  })),
  facts: z.object({
    platform: platformSchema,
    goal: z.enum(RELATIONSHIP_GOAL_ENUM).nullable(),
    waitDays: z.number(),
    waitUntil: z.number().nullable(),
    lastTouch: z.object({
      type: z.string().nullable(), platform: platformSchema, at: z.number(), source: sourceSchema,
    }).nullable(),
    lastInbound: z.object({ type: z.string(), platform: platformSchema, at: z.number() }).nullable(),
    reply: z.enum(["yes", "no", "unknown"]),
    replySource: sourceSchema.nullable(),
    answerUnclear: z.enum(["time", "date"]).nullable(),
    connection: z.enum(["connected", "unknown"]),
    connectionSource: sourceSchema.nullable(),
    followsUs: z.enum(["yes", "unknown"]),
    followsUsSource: sourceSchema.nullable(),
  }),
  /** The surface the draft goes to; null when Signals holds no draft for the step. */
  surface: z.enum(SURFACE_IDS).nullable(),
  lookAgainAt: z.number().nullable(),
  lookAgainWhen: z.string().nullable(),
  /** Absent in decisions from before #553. */
  review: reviewSchema.optional().catch(undefined),
  recordedAt: z.number(),
});
export type NurtureDecision = z.infer<typeof nurtureDecisionSchema>;

/** The stored decisions of a run, oldest first. An entry that can't be read is left out. */
export function readNurtureDecisions(result: string | null | undefined): NurtureDecision[] {
  const stored = parseTemplateConfig(result)[NURTURE_DECISIONS_RESULT_KEY];
  if (!Array.isArray(stored)) return [];
  return stored.flatMap((entry) => {
    const parsed = nurtureDecisionSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

function isTouchDirection(value: string | null): NurtureTouch["direction"] {
  return value === "inbound" || value === "outbound" || value === "mutual" ? value : null;
}

function listSharedTouches(contactId: string, now: number, runner: DbRunner): NurtureTouch[] {
  return runner
    .select({
      interactionId: interactions.id,
      type: interactions.interactionType,
      platform: interactions.platform,
      direction: interactions.direction,
      occurredAt: interactions.occurredAt,
      engagementId: interactions.engagementId,
    })
    .from(interactions)
    .where(and(
      eq(interactions.contactId, contactId),
      eq(interactions.scope, "shared"),
      inArray(interactions.interactionType, [...NURTURE_TOUCH_TYPES]),
      lte(interactions.occurredAt, now),
      isNotProposed(),
    ))
    .orderBy(desc(interactions.occurredAt), desc(interactions.id))
    .all()
    .map(({ engagementId, ...row }) => ({
      ...row, direction: isTouchDirection(row.direction), synced: engagementId !== null,
    }));
}

/** When they last connected, by the shared entries. */
function readConnectedAt(contactId: string, now: number, runner: DbRunner): number | null {
  return runner
    .select({ occurredAt: interactions.occurredAt })
    .from(interactions)
    .where(and(
      eq(interactions.contactId, contactId),
      eq(interactions.scope, "shared"),
      eq(interactions.interactionType, "connection_accepted"),
      lte(interactions.occurredAt, now),
      isNotProposed(),
    ))
    .orderBy(desc(interactions.occurredAt))
    .limit(1)
    .get()?.occurredAt ?? null;
}

function hasSharedEntry(
  contactId: string,
  type: "connection_accepted" | "follow",
  platform: Platform | null,
  runner: DbRunner,
): boolean {
  return runner
    .select({ platform: interactions.platform, direction: interactions.direction })
    .from(interactions)
    .where(and(
      eq(interactions.contactId, contactId),
      eq(interactions.scope, "shared"),
      eq(interactions.interactionType, type),
      isNotProposed(),
    ))
    .all()
    // Connections exist only on LinkedIn, so an entry may leave out the platform and the direction.
    .some((row) => type === "connection_accepted"
      ? true
      : row.direction === "inbound" && platform !== null && row.platform === platform);
}

function isGoal(value: unknown): value is RelationshipGoal {
  return typeof value === "string" && (RELATIONSHIP_GOAL_ENUM as readonly string[]).includes(value);
}

/** The run's platform, or null when the agent has to find it per contact. */
function runPlatform(config: Record<string, unknown>): Platform | null {
  const targetId = readContactNurtureConfig(config).targetId;
  const platform = (targetId ? resolveTargetById(targetId)?.platform : null) ?? readContactNurturePlatform(config);
  return platform && isPlatform(platform) ? platform : null;
}

/** The first platform of the contact that a nurture run can work on, its main one first. */
function contactPlatform(contact: ContactDTO): Platform | null {
  const identities = [...contact.identities].sort((a, b) => Number(Boolean(b.isPrimary)) - Number(Boolean(a.isPrimary)));
  return identities.map((identity) => identity.platform).find(isContactNurtureBrowserPlatform)
    ?? identities[0]?.platform
    ?? null;
}

function readRecord(
  config: Record<string, unknown>,
  contact: ContactDTO,
  now: number,
  options: { platform?: Platform; runner?: DbRunner } = {},
): NurtureNextStepRecord {
  const runner = options.runner ?? db;
  const platform = runPlatform(config) ?? options.platform ?? contactPlatform(contact);
  const goal = config.targetContactId === contact.id && isGoal(config.relationshipGoal)
    ? config.relationshipGoal
    : isGoal(contact.relationshipGoal) ? contact.relationshipGoal : null;
  const achieved = contact.relationshipGoalStatus === "achieved" ? contact.relationshipGoal : null;
  return {
    platform,
    goal,
    waitDays: readContactNurtureConfig(config).waitDaysAfterTouch,
    touches: listSharedTouches(contact.id, now, runner),
    connected: platform === "linkedin" && (
      // The goal's status can come from a private entry, which nothing here may show (#553).
      (achieved === "connect" && !isConnectGoalFromPrivateRecord(contact, runner))
      || findOwnerConnection(contact.id, { sharedOnly: true }) !== null
      || hasSharedEntry(contact.id, "connection_accepted", null, runner)
    ),
    connectedAt: readConnectedAt(contact.id, now, runner),
    followsUs: achieved === "follow_back" || hasSharedEntry(contact.id, "follow", platform, runner),
    surfaces: {
      comment: platform ? nurtureSurfaceForRun(config, platform, "comment") : null,
      direct_message: platform ? nurtureSurfaceForRun(config, platform, "direct_message") : null,
    },
  };
}

function iso(unix: number): string {
  return new Date(unix * 1000).toISOString();
}

/** Facts and steps as a tool answer gives them. */
function describeState(record: NurtureNextStepRecord, state: NurtureNextStepState) {
  const context = { waitDays: record.waitDays, waitUntil: state.waitUntil, answerUnclear: state.answerUnclear };
  return {
    platform: record.platform,
    relationshipGoal: record.goal,
    waitDaysAfterTouch: record.waitDays,
    waitUntil: state.waitUntil === null ? null : iso(state.waitUntil),
    lastTouch: state.lastTouch && { ...state.lastTouch, at: iso(state.lastTouch.at) },
    lastInbound: state.lastInbound && { ...state.lastInbound, at: iso(state.lastInbound.at) },
    reply: state.reply,
    connection: state.connection,
    followsUs: state.followsUs,
    steps: state.options.map((option) => ({
      step: option.step,
      open: option.ruledOut === null,
      ...(option.ruledOut ? { ruledOut: option.ruledOut, why: describeRuledOut(option.ruledOut, context) } : {}),
      surface: option.surface,
    })),
  };
}

/**
 * What `get_contact` adds for a nurture run, or null for any other run id: an unknown run or another
 * kind of run changes nothing about the answer.
 */
export function readNurtureNextStep(runId: string, contact: ContactDTO) {
  const run = db.select({ config: workflowRuns.config }).from(workflowRuns).where(eq(workflowRuns.id, runId)).get();
  const config = parseTemplateConfig(run?.config);
  if (!isContactNurtureTemplateConfig(config)) return null;
  const now = Math.floor(Date.now() / 1000);
  const record = readRecord(config, contact, now);
  return {
    ...describeState(record, evaluateNurtureNextStep(record, [], now)),
    recentTouches: record.touches.slice(0, RECENT_TOUCHES).map(({ synced: _synced, ...touch }) => ({
      ...touch, occurredAt: iso(touch.occurredAt),
    })),
    note: PRIVATE_ENTRIES_NOTE,
  };
}

/**
 * The contact entry that this run's waiting time counts from, by the shared entries alone, or null
 * when none runs now: no such entry, an answer, an accepted request, or the setting is off.
 * `leaveOut` holds ids of entries that don't count here.
 */
export function readWaitingTouch(
  config: Record<string, unknown>,
  contact: ContactDTO,
  now: number,
  leaveOut: ReadonlySet<string>,
): NurtureTouch | null {
  const record = readRecord(config, contact, now);
  const touches = record.touches.filter((touch) => !leaveOut.has(touch.interactionId));
  const running = evaluateNurtureNextStep({ ...record, touches }, [], now).waitUntil !== null;
  return (running && touches.find((touch) => touch.direction === "outbound")) || null;
}

export type RecordNextStepInput = {
  runId: string;
  contactId: string;
  step: NurtureStep;
  reason: string;
  alternatives?: Array<{ step: NurtureStep; reason: string }>;
  evidence?: Array<{ interactionId?: string; url?: string; note?: string }>;
  observed?: Array<{ fact: NurtureObservation["fact"]; date?: string; basis: string }>;
  lookAgainAt?: string;
  lookAgainWhen?: string;
  platform?: Platform;
};

const MOMENT = /^(\d{4})-(\d{2})-(\d{2})(T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

/**
 * The earliest and the latest second that a value can mean. A day without a time is the whole day in
 * the time zone of the computer that Signals runs on, as is a time without a zone.
 */
function parseMoment(value: string, field: string): { from: number; to: number } {
  const match = MOMENT.exec(value);
  const [year, month, day] = [Number(match?.[1]), Number(match?.[2]) - 1, Number(match?.[3])];
  const start = new Date(year, month, day);
  const date = match?.[4] ? new Date(value) : start;
  if (!match || start.getMonth() !== month || start.getDate() !== day || Number.isNaN(date.getTime())) {
    throw new AgentToolError(
      "VALIDATION_ERROR",
      `${field} must be a day such as 2026-01-31 or an ISO 8601 time such as 2026-01-31T15:00.`,
      { field },
    );
  }
  const from = Math.floor(date.getTime() / 1000);
  return { from, to: match[4] ? from : Math.floor(new Date(year, month, day + 1).getTime() / 1000) - 1 };
}

function readObservations(input: RecordNextStepInput, now: number): NurtureObservation[] {
  return (input.observed ?? []).map((entry) => {
    const moment = entry.date === undefined ? null : parseMoment(entry.date, "observed.date");
    if (moment && moment.from > now) {
      throw new AgentToolError("VALIDATION_ERROR", "observed.date is in the future.", { field: "observed.date" });
    }
    if (!moment && entry.fact === "last_outbound_touch") {
      throw new AgentToolError("VALIDATION_ERROR", "last_outbound_touch needs its date.", { field: "observed.date" });
    }
    return {
      fact: entry.fact, at: moment?.from ?? null, until: moment ? Math.min(moment.to, now) : null, basis: entry.basis,
    };
  });
}

function readEvidence(input: RecordNextStepInput, runner: DbRunner): NurtureDecision["evidence"] {
  return (input.evidence ?? []).map((entry) => {
    const note = entry.note ?? null;
    if (entry.url !== undefined) return { kind: "url" as const, url: entry.url, note };
    const id = entry.interactionId ?? "";
    const row = runner.select().from(interactions).where(and(
      eq(interactions.id, id),
      eq(interactions.contactId, input.contactId),
      eq(interactions.scope, "shared"),
    )).get();
    if (!row) {
      // The same words whether the entry is missing, private, or about another contact.
      throw new AgentToolError("VALIDATION_ERROR", `No shared entry of this contact has the id ${id}.`, {
        field: "evidence.interactionId",
      });
    }
    return {
      kind: "interaction" as const,
      interactionId: row.id,
      type: row.interactionType,
      direction: isTouchDirection(row.direction),
      platform: row.platform,
      occurredAt: row.occurredAt,
      note,
      ...(isProposedInteraction(row.metadata) ? { proposal: true as const } : {}),
    };
  });
}

/** Store the run's decision for one contact. A second one for the same contact replaces the first. */
export function recordNurtureDecision(input: RecordNextStepInput) {
  return db.transaction((tx) => {
    const run = tx.select().from(workflowRuns).where(eq(workflowRuns.id, input.runId)).get();
    if (!run) throw new AgentToolError("NOT_FOUND", `Workflow run not found: ${input.runId}`);
    const config = parseTemplateConfig(run.config);
    if (!isContactNurtureTemplateConfig(config)) {
      throw new AgentToolError("VALIDATION_ERROR", `Workflow run ${run.id} is not a Contact Relationship Nurture run.`);
    }
    if (run.status === "completed" || run.status === "cancelled") {
      throw new AgentToolError("CONFLICT", `Workflow run ${run.id} is ${run.status}. Its decisions stay as they are.`);
    }
    const contact = getContactById(input.contactId);
    if (!contact) throw new AgentToolError("NOT_FOUND", `Contact not found: ${input.contactId}`);
    // Its entries moved to the contact that was kept, so nothing here would hold a step back.
    if (mergedIntoContactId(contact.metadata)) {
      const kept = resolveSurvivingContactId(contact.id);
      throw new AgentToolError(
        "NOT_FOUND",
        `Contact ${contact.id} was merged into ${kept}; record the step for ${kept} instead.`,
        { contactId: contact.id, mergedIntoContactId: kept },
      );
    }

    const now = Math.floor(Date.now() / 1000);
    const observed = readObservations(input, now);
    const record = readRecord(config, contact, now, { platform: input.platform, runner: tx });
    const state = evaluateNurtureNextStep(record, observed, now);
    const described = describeState(record, state);
    const chosen = state.options.find((option) => option.step === input.step)!;
    if (chosen.ruledOut) {
      const why = describeRuledOut(chosen.ruledOut, { ...state, waitDays: record.waitDays });
      const open = state.options.filter((option) => option.ruledOut === null).map((option) => option.step);
      throw new AgentToolError(
        "VALIDATION_ERROR",
        `${input.step} is ruled out. ${why} Open now: ${open.join(", ")}.`,
        { reason: "step_ruled_out", code: chosen.ruledOut, nextStep: described },
      );
    }

    const given = input.lookAgainAt === undefined ? null : parseMoment(input.lookAgainAt, "lookAgainAt").from;
    if (given !== null && given <= now) {
      throw new AgentToolError("VALIDATION_ERROR", "lookAgainAt must be in the future.", { field: "lookAgainAt" });
    }
    const lookAgainWhen = input.lookAgainWhen ?? null;
    // Without a word from the agent, waiting ends with the waiting time.
    const lookAgainAt = given ?? (input.step === "wait" ? state.waitUntil : null);
    if (input.step === "wait" && lookAgainAt === null && lookAgainWhen === null) {
      throw new AgentToolError(
        "VALIDATION_ERROR",
        "wait needs lookAgainAt (a date) or lookAgainWhen (an event): no waiting time runs for this contact.",
        { field: "lookAgainAt" },
      );
    }

    const alternatives = new Map<NurtureStep, string>();
    for (const entry of input.alternatives ?? []) {
      if (entry.step !== input.step) alternatives.set(entry.step, entry.reason);
    }
    const { options, ...facts } = state;
    const rule = lookAgainAt === null
      ? lookAgainWhen === null ? null : "event" as const
      : given === null ? "waiting_time" as const : "agent_date" as const;
    const decision: NurtureDecision = {
      contactId: contact.id,
      step: input.step,
      reason: input.reason,
      alternatives: Array.from(alternatives, ([step, reason]) => ({ step, reason })),
      ruledOut: options.flatMap(({ step, ruledOut }) => (ruledOut ? [{ step, code: ruledOut }] : [])),
      evidence: readEvidence(input, tx),
      observed,
      facts: { ...facts, platform: record.platform, goal: record.goal, waitDays: record.waitDays },
      surface: chosen.surface,
      lookAgainAt,
      lookAgainWhen,
      review: {
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        rule,
        lastTouchInteractionId: state.lastTouch?.source === "record"
          ? record.touches.find(isOutbound)?.interactionId ?? null
          : null,
        lastInboundInteractionId: record.touches.find(isAnswer)?.interactionId ?? null,
        mechanism: "none",
      },
      recordedAt: now,
    };

    const decisions = readNurtureDecisions(run.result).filter((entry) => entry.contactId !== contact.id);
    if (decisions.length >= MAX_NURTURE_DECISIONS_PER_RUN) {
      throw new AgentToolError("CONFLICT", `A run holds at most ${MAX_NURTURE_DECISIONS_PER_RUN} decisions.`);
    }
    tx.update(workflowRuns)
      .set({
        result: JSON.stringify({
          ...parseTemplateConfig(run.result),
          [NURTURE_DECISIONS_RESULT_KEY]: [...decisions, decision],
        }),
        updatedAt: now,
      })
      .where(eq(workflowRuns.id, run.id))
      .run();

    return { decision, nextStep: described };
  }, { behavior: "immediate" });
}
