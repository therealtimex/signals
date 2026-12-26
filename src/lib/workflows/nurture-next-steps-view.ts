/**
 * What the run page shows about the next steps of a Contact Relationship Nurture run (#550).
 *
 * The page is for the person who approves, and that person sees private entries on the contact's
 * timeline. So it also says when a private entry falls into the waiting time, such as a synced email:
 * the agent's facts leave it out. That sentence is made here, while the page renders, and nowhere
 * else: not in a tool answer, the brief, the stored result, or a JSON route.
 *
 * A shared entry that the decision doesn't know is told, too: the proposal may be approved days later.
 */
import { and, desc, eq, gte, inArray, isNull, lte, not, or } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { getContactsByIds } from "@/lib/db/queries/contacts";
import { interactions } from "@/lib/db/schema";
import type { WorkflowRun } from "@/lib/db/types";
import {
  isContactNurtureTemplateConfig,
  readContactNurtureConfig,
} from "@/lib/workflows/contact-relationship-nurture";
import { readNurtureDecisions, type NurtureDecision } from "@/lib/workflows/nurture-decisions";
import {
  NURTURE_TOUCH_TYPES,
  formatNurtureDate,
  formatWaitDays,
  nurtureNextStepsStamp,
  nurtureTouchLabel,
} from "@/lib/workflows/nurture-next-step";
import { parseTemplateConfig } from "@/lib/workflows/template-config";
import { listWorkflowRunProposals } from "@/lib/writing/workflow-run-proposals";

const DAY_SECONDS = 86_400;

export type NurtureNextStepRow = {
  contactId: string;
  name: string;
  /** Null when the contact is no longer in Signals. */
  href: string | null;
  decision: NurtureDecision | null;
  drafts: number;
  privateEntry: string | null;
  sharedEntry: string | null;
};

export type NurtureNextStepsView = {
  finished: boolean;
  /** Empty when the run recorded no decision at all. */
  rows: NurtureNextStepRow[];
  /** The short sentence for a contact's draft, by contact id. */
  privateEntries: Record<string, string>;
  /** The same for a shared entry that the decision doesn't know, or that has no decision. */
  sharedEntries: Record<string, string>;
  stamp: string;
};

/** What a nurture run logs for a proposal (N7 of its brief). That is no contact with the person. */
const PROPOSAL_LOG_TYPES = ["dm", "comment", "reply"];

/** The contacts' entries of one scope that happened or were recorded since a moment, newest first. */
function listEntries(contactIds: string[], scope: "shared" | "local_only", since: number, now: number) {
  if (contactIds.length === 0) return [];
  return db
    .select({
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
      inArray(interactions.interactionType, [...NURTURE_TOUCH_TYPES]),
      or(gte(interactions.occurredAt, since), gte(interactions.createdAt, since)),
      lte(interactions.occurredAt, now),
      not(and(
        eq(interactions.source, "agent"),
        isNull(interactions.direction),
        inArray(interactions.interactionType, PROPOSAL_LOG_TYPES),
      )!),
    ))
    .orderBy(desc(interactions.occurredAt), desc(interactions.id))
    .all();
}

type Entry = ReturnType<typeof listEntries>[number];

function privateEntryText(entry: Entry): string {
  // A synced entry doesn't say who wrote, so it is "with", not "to" or "from".
  return `Your private entries show ${nurtureTouchLabel(entry.type)} with this person on ${formatNurtureDate(entry.occurredAt)}.`;
}

function sharedEntryText(entry: Entry): string {
  const who = entry.direction === "outbound" ? "from you" : entry.direction === "inbound" ? "from this person" : "with this person";
  return `Shared entries now show ${nurtureTouchLabel(entry.type)} ${who} on ${formatNurtureDate(entry.occurredAt)}.`;
}

/** Whether the decision was made without this entry, though it would have mattered. */
function isNewToDecision(entry: Entry, { facts, recordedAt }: NurtureDecision): boolean {
  const known = Math.max(facts.lastTouch?.source === "record" ? facts.lastTouch.at : 0, facts.lastInbound?.at ?? 0);
  if (entry.occurredAt <= known) return false;
  return entry.occurredAt >= recordedAt
    || (entry.createdAt >= recordedAt && entry.occurredAt > recordedAt - facts.waitDays * DAY_SECONDS);
}

/** Null for any other kind of run. */
export function buildNurtureNextStepsView(run: WorkflowRun): NurtureNextStepsView | null {
  const config = parseTemplateConfig(run.config);
  if (!isContactNurtureTemplateConfig(config)) return null;
  const proposals = listWorkflowRunProposals(run.id).proposals;
  const drafts = new Map<string, number>();
  for (const proposal of proposals) {
    const contactId = proposal.valid ? proposal.recipient?.contactId : undefined;
    if (contactId) drafts.set(contactId, (drafts.get(contactId) ?? 0) + 1);
  }
  const decisions = new Map(readNurtureDecisions(run.result).map((decision) => [decision.contactId, decision]));
  const contactIds = [...new Set([...decisions.keys(), ...drafts.keys()])];
  const names = new Map(getContactsByIds(contactIds).map((contact) => [contact.id, contact.name]));
  const now = Math.floor(Date.now() / 1000);
  const waitDays = readContactNurtureConfig(config).waitDaysAfterTouch;
  const waitStart = now - waitDays * DAY_SECONDS;
  const privateEntries: Record<string, string> = {};
  for (const entry of listEntries(contactIds, "local_only", waitStart, now)) {
    if (entry.occurredAt > waitStart) privateEntries[entry.contactId] ??= privateEntryText(entry);
  }
  const sharedEntries: Record<string, string> = {};
  const since = Math.min(waitStart, ...Array.from(decisions.values(), (decision) => decision.recordedAt));
  for (const entry of listEntries(contactIds, "shared", since, now)) {
    if (sharedEntries[entry.contactId]) continue;
    const decision = decisions.get(entry.contactId);
    if (decision && isNewToDecision(entry, decision)) {
      sharedEntries[entry.contactId] = `${sharedEntryText(entry)} The decision was made without it.`;
    } else if (!decision && entry.occurredAt > waitStart) {
      sharedEntries[entry.contactId] = `${sharedEntryText(entry)} That is less than ${formatWaitDays(waitDays)} ago, the waiting time of this run.`;
    }
  }
  const finished = ["completed", "failed", "cancelled"].includes(run.status);
  return {
    finished,
    rows: decisions.size === 0 ? [] : contactIds.map((contactId) => ({
      contactId,
      name: names.has(contactId) ? names.get(contactId) || "Contact" : "A contact that is no longer in Signals",
      href: names.has(contactId) ? `/dashboard/contacts/${contactId}` : null,
      decision: decisions.get(contactId) ?? null,
      drafts: drafts.get(contactId) ?? 0,
      privateEntry: privateEntries[contactId] ?? null,
      sharedEntry: sharedEntries[contactId] ?? null,
    })),
    privateEntries,
    sharedEntries,
    stamp: nurtureNextStepsStamp({ result: run.result, drafts: proposals.length, finished }),
  };
}
