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
import { resolveSurvivingContactId } from "@/lib/contacts/dedupe/merge";
import { getContactsByIds } from "@/lib/db/queries/contacts";
import { listWorkflowSteps } from "@/lib/db/queries/workflows";
import type { WorkflowRun } from "@/lib/db/types";
import { readCompletionCardStep, type CompletionCardStep } from "@/lib/workflows/completion-card-step";
import { readReplyThread } from "@/lib/rtx/reply-thread";
import { getRtxRefsFromRunConfig, getRtxRuntimeSessionIdFromRunConfig } from "@/lib/rtx/workflow-run-refs";
import { readWorkflowTerminalLifecycle } from "@/lib/rtx/workflow-terminal-lifecycle";
import {
  isContactNurtureTemplateConfig,
  readContactNurtureConfig,
} from "@/lib/workflows/contact-relationship-nurture";
import { readNurtureDecisions, readWaitingTouch, type NurtureDecision } from "@/lib/workflows/nurture-decisions";
import {
  findDecision,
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
  /** What became of the last report to a thread (#553); null while the run goes on. */
  report: NurtureReport | null;
  stamp: string;
};

/** The last report, or why there is none, as far as Signals knows. */
export type NurtureReport =
  | { sent: true; step: CompletionCardStep; isRunChangedSince: boolean }
  | { sent: false; why: "not_handed_over" | "no_thread" | "unknown" };

function readReport(run: WorkflowRun, finished: boolean): NurtureReport | null {
  const step = listWorkflowSteps(run.id).flatMap((entry) => readCompletionCardStep(entry) ?? []).at(-1);
  if (step) return { sent: true, step, isRunChangedSince: step.runStatus !== undefined && step.runStatus !== run.status };
  if (!finished) return null;
  const lifecycle = readWorkflowTerminalLifecycle(run.config);
  const isHandedOver = lifecycle
    ? lifecycle.dispatch.state !== "failed"
    : getRtxRuntimeSessionIdFromRunConfig(run.config) !== null;
  if (run.status === "failed" && !isHandedOver) return { sent: false, why: "not_handed_over" };
  const { workspaceSlug, threadSlug } = readReplyThread(run.config) ?? getRtxRefsFromRunConfig(run.config);
  return { sent: false, why: workspaceSlug && threadSlug ? "unknown" : "no_thread" };
}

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
  const recipients = proposals.flatMap((proposal) => (proposal.valid && proposal.recipient?.contactId) || []);
  const decisions = new Map(readNurtureDecisions(run.result).map((decision) => [decision.contactId, decision]));
  // A draft for a contact that was merged since belongs to the decision for the same person.
  const rowOf = new Map([...decisions.keys(), ...recipients].map((id) => [
    id, findDecision([...decisions.values()], id)?.contactId ?? id,
  ]));
  const drafts = new Map<string, number>();
  for (const recipient of recipients) {
    const row = rowOf.get(recipient)!;
    drafts.set(row, (drafts.get(row) ?? 0) + 1);
  }
  const contactIds = [...new Set(rowOf.values())];
  // After a merge, the person and the entries are those of the contact that was kept.
  const keptIds = new Map(contactIds.map((id) => [id, resolveSurvivingContactId(id)]));
  const contacts = new Map(getContactsByIds([...new Set(keptIds.values())]).map((contact) => [contact.id, contact]));
  const now = Math.floor(Date.now() / 1000);
  const waitDays = readContactNurtureConfig(config).waitDaysAfterTouch;
  const waitStart = now - waitDays * DAY_SECONDS;
  const privateEntries: Record<string, string> = {};
  for (const entry of listNurtureEntries([...contacts.keys()], "local_only", waitStart, now)) {
    if (entry.occurredAt <= waitStart) continue;
    for (const id of contactIds) {
      if (keptIds.get(id) === entry.contactId) privateEntries[id] ??= privateEntryText(entry);
    }
  }
  const sharedEntries: Record<string, string> = {};
  for (const [contactId, entry] of listNewerSharedEntries(run.id, [...decisions.values()], now)) {
    sharedEntries[contactId] = `${sharedEntryText(entry)} The decision was made without it.`;
  }
  // A run from before this setting had no waiting time, so nothing is said about one.
  const own = listOwnEntries(run.id, [...contacts.keys()]);
  const undecided = typeof config.waitDaysAfterTouch === "number" ? contactIds.filter((id) => !decisions.has(id)) : [];
  for (const id of undecided) {
    const contact = contacts.get(keptIds.get(id)!);
    const touch = contact && readWaitingTouch(config, contact, now, own);
    if (touch) {
      sharedEntries[id] = `${sharedEntryText(touch)} That is less than ${formatWaitDays(waitDays)} ago, the waiting time of this run.`;
    }
  }
  // The proposal cards look their notes up by the recipient.
  for (const [id, row] of rowOf) {
    if (privateEntries[row]) privateEntries[id] = privateEntries[row];
    if (sharedEntries[row]) sharedEntries[id] = sharedEntries[row];
  }
  const finished = ["completed", "failed", "cancelled"].includes(run.status);
  return {
    finished,
    rows: decisions.size === 0 ? [] : contactIds.map((contactId) => {
      const contact = contacts.get(keptIds.get(contactId)!);
      return {
        contactId,
        name: contact ? contact.name || "Contact" : "A contact that is no longer in Signals",
        href: contact ? `/dashboard/contacts/${contact.id}` : null,
        decision: decisions.get(contactId) ?? null,
        drafts: drafts.get(contactId) ?? 0,
        privateEntry: privateEntries[contactId] ?? null,
        sharedEntry: sharedEntries[contactId] ?? null,
      };
    }),
    privateEntries,
    sharedEntries,
    report: readReport(run, finished),
    stamp: nurtureNextStepsStamp({ result: run.result, drafts: proposals.length, finished }),
  };
}
