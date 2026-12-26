/**
 * What the run page shows about the next steps of a Contact Relationship Nurture run (#550).
 *
 * The page is for the person who approves, and that person sees private entries on the contact's
 * timeline. So it also says when a private entry falls into the waiting time, such as a synced email:
 * the agent's facts leave it out. That sentence is made here, while the page renders, and nowhere
 * else: not in a tool answer, the brief, the stored result, or a JSON route.
 *
 * A shared entry that the decision doesn't know is told, too: the proposal may be approved days later.
 * What was sent for the run itself isn't: that is the decision carried out.
 */
import { getContactsByIds } from "@/lib/db/queries/contacts";
import { listWorkflowSteps } from "@/lib/db/queries/workflows";
import type { WorkflowRun } from "@/lib/db/types";
import { readCompletionCardStep, type CompletionCardStep } from "@/lib/workflows/completion-card-step";
import {
  isContactNurtureTemplateConfig,
  readContactNurtureConfig,
} from "@/lib/workflows/contact-relationship-nurture";
import { readNurtureDecisions, readWaitingTouch, type NurtureDecision } from "@/lib/workflows/nurture-decisions";
import {
  listNurtureEntries,
  listNewerSharedEntries,
  listOwnEntries,
  type NurtureEntry,
} from "@/lib/workflows/nurture-decision-news";
import {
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
  /** The same for a shared entry that the decision doesn't know, or a waiting time without a decision. */
  sharedEntries: Record<string, string>;
  /** What became of the last report to a thread (#553); null when the run sent none. */
  report: CompletionCardStep | null;
  stamp: string;
};

function privateEntryText(entry: NurtureEntry): string {
  // A synced entry doesn't say who wrote, so it is "with", not "to" or "from".
  return `Your private entries show ${nurtureTouchLabel(entry.type)} with this person on ${formatNurtureDate(entry.occurredAt)}.`;
}

function sharedEntryText(entry: Pick<NurtureEntry, "type" | "direction" | "occurredAt">): string {
  if (entry.type === "connection_accepted") {
    return `Shared entries now show that you and this person connected on ${formatNurtureDate(entry.occurredAt)}.`;
  }
  const who = entry.direction === "outbound" ? "from you" : entry.direction === "inbound" ? "from this person" : "with this person";
  return `Shared entries now show ${nurtureTouchLabel(entry.type)} ${who} on ${formatNurtureDate(entry.occurredAt)}.`;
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
  const contacts = getContactsByIds(contactIds);
  const names = new Map(contacts.map((contact) => [contact.id, contact.name]));
  const now = Math.floor(Date.now() / 1000);
  const waitDays = readContactNurtureConfig(config).waitDaysAfterTouch;
  const waitStart = now - waitDays * DAY_SECONDS;
  const privateEntries: Record<string, string> = {};
  for (const entry of listNurtureEntries(contactIds, "local_only", waitStart, now)) {
    if (entry.occurredAt > waitStart) privateEntries[entry.contactId] ??= privateEntryText(entry);
  }
  const sharedEntries: Record<string, string> = {};
  for (const [contactId, entry] of listNewerSharedEntries(run.id, [...decisions.values()], now)) {
    sharedEntries[contactId] = `${sharedEntryText(entry)} The decision was made without it.`;
  }
  // A run from before this setting had no waiting time, so nothing is said about one.
  const own = listOwnEntries(run.id, contactIds);
  const undecided = typeof config.waitDaysAfterTouch === "number" ? contacts.filter(({ id }) => !decisions.has(id)) : [];
  for (const contact of undecided) {
    const touch = readWaitingTouch(config, contact, now, own);
    if (touch) {
      sharedEntries[contact.id] = `${sharedEntryText(touch)} That is less than ${formatWaitDays(waitDays)} ago, the waiting time of this run.`;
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
    report: listWorkflowSteps(run.id).flatMap((step) => readCompletionCardStep(step) ?? []).at(-1) ?? null,
    stamp: nurtureNextStepsStamp({ result: run.result, drafts: proposals.length, finished }),
  };
}
