/**
 * What came after a decision about the next step (#550, #553): entries that it was made without.
 *
 * `listNewerSharedEntries` reads shared entries only, so its result may go to an agent and into a
 * thread. What was sent for the run itself isn't news: that is the decision carried out.
 */
import { and, desc, eq, gte, inArray, isNull, lte, not, or } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { isNotProposed } from "@/lib/db/queries/interaction-proposals";
import { getWorkflowRun } from "@/lib/db/queries/workflows";
import { interactions } from "@/lib/db/schema";
import { readNurtureDecisions, type NurtureDecision } from "@/lib/workflows/nurture-decisions";
import { NURTURE_TOUCH_TYPES, formatNurtureDate, nurtureTouchLabel } from "@/lib/workflows/nurture-next-step";
import { parseTemplateConfig } from "@/lib/workflows/template-config";
import { launchCompositionSchema } from "@/lib/writing/contracts";
import { readWritingIntentRecord } from "@/lib/writing/writing-intent";

const DAY_SECONDS = 86_400;

/** What a nurture run logs for a proposal (N7 of its brief). That is no contact with the person. */
const PROPOSAL_LOG_TYPES = ["dm", "comment", "reply"];

/** The contacts' entries of one scope that happened or were recorded since a moment, newest first. */
export function listNurtureEntries(contactIds: string[], scope: "shared" | "local_only", since: number, now: number) {
  if (contactIds.length === 0) return [];
  const types = inArray(interactions.interactionType, [...NURTURE_TOUCH_TYPES]);
  return db
    .select({
      id: interactions.id,
      contactId: interactions.contactId,
      type: interactions.interactionType,
      direction: interactions.direction,
      occurredAt: interactions.occurredAt,
      createdAt: interactions.createdAt,
    })
    .from(interactions)
    .where(and(
      inArray(interactions.contactId, contactIds),
      eq(interactions.scope, scope),
      // A new connection or follower changes which steps are open, as a message does.
      scope === "local_only" ? types : or(
        types,
        eq(interactions.interactionType, "connection_accepted"),
        and(eq(interactions.interactionType, "follow"), eq(interactions.direction, "inbound")),
      ),
      or(gte(interactions.occurredAt, since), gte(interactions.createdAt, since)),
      lte(interactions.occurredAt, now),
      isNotProposed(),
      // Proposals from before the mark.
      not(and(
        eq(interactions.source, "agent"),
        isNull(interactions.direction),
        inArray(interactions.interactionType, PROPOSAL_LOG_TYPES),
      )!),
    ))
    .orderBy(desc(interactions.occurredAt), desc(interactions.id))
    .all();
}

export type NurtureEntry = ReturnType<typeof listNurtureEntries>[number];

/** Ids of the entries that this run caused: replies that Signals sent for it after an approval. */
export function listOwnEntries(runId: string, contactIds: string[]): Set<string> {
  if (contactIds.length === 0) return new Set();
  const rows = db
    .select({ id: interactions.id })
    .from(interactions)
    .where(and(
      inArray(interactions.contactId, contactIds),
      eq(interactions.workflowRunId, runId),
      eq(interactions.direction, "outbound"),
    ))
    .all();
  return new Set(rows.map(({ id }) => id));
}

/** Whether the decision was made without this entry, though it would have mattered. */
function isNewToDecision(entry: NurtureEntry, { facts, recordedAt }: NurtureDecision): boolean {
  const known = Math.max(facts.lastTouch?.source === "record" ? facts.lastTouch.at : 0, facts.lastInbound?.at ?? 0);
  if (entry.occurredAt <= known) return false;
  return entry.occurredAt >= recordedAt
    || (entry.createdAt >= recordedAt && entry.occurredAt > recordedAt - facts.waitDays * DAY_SECONDS);
}

/** By contact id: the newest shared entry that the contact's decision doesn't know. */
export function listNewerSharedEntries(
  runId: string,
  decisions: readonly NurtureDecision[],
  now = Math.floor(Date.now() / 1000),
): Map<string, NurtureEntry> {
  const newer = new Map<string, NurtureEntry>();
  if (decisions.length === 0) return newer;
  const byContact = new Map(decisions.map((decision) => [decision.contactId, decision]));
  const contactIds = [...byContact.keys()];
  const own = listOwnEntries(runId, contactIds);
  const since = Math.min(...decisions.map((decision) => decision.recordedAt));
  for (const entry of listNurtureEntries(contactIds, "shared", since, now)) {
    if (newer.has(entry.contactId) || own.has(entry.id)) continue;
    if (isNewToDecision(entry, byContact.get(entry.contactId)!)) newer.set(entry.contactId, entry);
  }
  return newer;
}

export type OutdatedDecision = { entryType: string; on: string; message: string };

/**
 * What an agent is told when it reads or materializes a draft whose decision is out of date: the kind
 * and the day of the entry, never its text. Null when nothing is newer, or no decision is recorded.
 */
export function readOutdatedDecision(runId: string, contactId: string): OutdatedDecision | null {
  const decision = readNurtureDecisions(getWorkflowRun(runId)?.result).find((entry) => entry.contactId === contactId);
  const entry = decision && listNewerSharedEntries(runId, [decision]).get(contactId);
  if (!entry) return null;
  const what = entry.type === "connection_accepted"
    ? "an accepted connection"
    : entry.type === "follow" ? "a new follow" : nurtureTouchLabel(entry.type);
  return {
    entryType: entry.type,
    on: formatNurtureDate(entry.occurredAt),
    message: `The next step for this contact was decided without a newer shared entry: ${what}, ${formatNurtureDate(entry.occurredAt)}. Tell the operator before anything is sent; the draft may no longer fit.`,
  };
}

/** The run that composed a launch, or null. */
function readCompositionRunId(launchMetadata: string | null | undefined): string | null {
  const { composition } = readWriting(launchMetadata);
  const parsed = launchCompositionSchema.safeParse(composition);
  return parsed.success ? parsed.data.workflowRunId : null;
}

function readWriting(metadata: string | null | undefined): Record<string, unknown> {
  const { writing } = parseTemplateConfig(metadata);
  return writing && typeof writing === "object" ? writing as Record<string, unknown> : {};
}

/** The part of a tool answer about a draft: `outdated` when its decision is, else nothing. */
export function outdatedDecision(
  launch: { metadata: string | null } | undefined,
  variant: { metadata: string | null } | undefined,
): { outdated?: OutdatedDecision } {
  const runId = readCompositionRunId(launch?.metadata);
  const contactId = readWritingIntentRecord(readWriting(variant?.metadata).intent)?.recipient?.contactId;
  const outdated = runId && contactId ? readOutdatedDecision(runId, contactId) : null;
  return outdated ? { outdated } : {};
}
