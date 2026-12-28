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
  listCurrentDecisions,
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
  /** After a merge, the contact that was kept. */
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
  /** For the card of a draft, by the id of its recipient: the short sentence on a private entry. */
  privateEntries: Record<string, string>;
  /**
   * The same for a shared entry that the decision for the recipient doesn't know, or a waiting time
   * without a decision. After a merge it can differ from the row, which shows the person's newest decision.
   */
  sharedEntries: Record<string, string>;
  /** What became of the last report to each thread (#553); null while the run goes on. */
  report: NurtureReport | null;
  stamp: string;
};

/** The last report to the run's own thread and to the one that started it, or why there is none, as far as Signals knows. */
export type NurtureReport =
  | { sent: true; steps: CompletionCardStep[]; isRunChangedSince: boolean }
  | { sent: false; why: "not_handed_over" | "no_thread" | "unknown" };

function readReport(run: WorkflowRun, finished: boolean): NurtureReport | null {
  const last = new Map(listWorkflowSteps(run.id).flatMap((entry) => {
    const step = readCompletionCardStep(entry);
    return step ? [[step.thread, step] as const] : [];
  }));
  if (last.size > 0) {
    const steps = [...last.values()];
    // A report that didn't arrive says nothing that could be out of date.
    const isRunChangedSince = steps.some(({ state, runStatus }) =>
      state !== "refused" && runStatus !== undefined && runStatus !== run.status);
    return { sent: true, steps, isRunChangedSince };
  }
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
  const recorded = readNurtureDecisions(run.result);
  // By the contact that was kept: after a merge, the person and the entries are those of that contact,
  // and of two decisions for the same person the newest one counts.
  const decisions = listCurrentDecisions(recorded);
  const keptIds = new Map(recipients.map((id) => [id, resolveSurvivingContactId(id)]));
  const drafts = new Map<string, number>();
  for (const recipient of recipients) {
    const kept = keptIds.get(recipient)!;
    drafts.set(kept, (drafts.get(kept) ?? 0) + 1);
  }
  const contactIds = [...new Set([...decisions.keys(), ...keptIds.values()])];
  const contacts = new Map(getContactsByIds(contactIds).map((contact) => [contact.id, contact]));
  const now = Math.floor(Date.now() / 1000);
  const waitDays = readContactNurtureConfig(config).waitDaysAfterTouch;
  const waitStart = now - waitDays * DAY_SECONDS;
  const privateNotes: Record<string, string> = {};
  for (const entry of listNurtureEntries([...contacts.keys()], "local_only", waitStart, now)) {
    if (entry.occurredAt > waitStart) privateNotes[entry.contactId] ??= privateEntryText(entry);
  }
  const newer = listNewerSharedEntries(run.id, recorded, now);
  const newerText = (decision: NurtureDecision) => {
    const entry = newer.get(decision.contactId);
    return entry ? `${sharedEntryText(entry)} The decision was made without it.` : null;
  };
  const sharedNotes = new Map([...decisions].map(([id, decision]) => [id, newerText(decision)]));
  // A run from before this setting had no waiting time, so nothing is said about one.
  const own = listOwnEntries(run.id, [...contacts.keys()]);
  const undecided = typeof config.waitDaysAfterTouch === "number" ? contactIds.filter((id) => !decisions.has(id)) : [];
  for (const id of undecided) {
    const contact = contacts.get(id);
    const touch = contact && readWaitingTouch(config, contact, now, own);
    if (touch) {
      sharedNotes.set(id, `${sharedEntryText(touch)} That is less than ${formatWaitDays(waitDays)} ago, the waiting time of this run.`);
    }
  }
  // A draft stands on its own contact's decision, as `readOutdatedDecision` tells an agent.
  const privateEntries: Record<string, string> = {};
  const sharedEntries: Record<string, string> = {};
  for (const [recipient, kept] of keptIds) {
    const decision = findDecision(recorded, recipient);
    const text = decision ? newerText(decision) : sharedNotes.get(kept);
    if (privateNotes[kept]) privateEntries[recipient] = privateNotes[kept];
    if (text) sharedEntries[recipient] = text;
  }
  const finished = ["completed", "failed", "cancelled"].includes(run.status);
  return {
    finished,
    rows: decisions.size === 0 ? [] : contactIds.map((contactId) => {
      const contact = contacts.get(contactId);
      return {
        contactId,
        name: contact ? contact.name || "Contact" : "A contact that is no longer in Signals",
        href: contact ? `/dashboard/contacts/${contact.id}` : null,
        decision: decisions.get(contactId) ?? null,
        drafts: drafts.get(contactId) ?? 0,
        privateEntry: privateNotes[contactId] ?? null,
        sharedEntry: sharedNotes.get(contactId) ?? null,
      };
    }),
    privateEntries,
    sharedEntries,
    report: readReport(run, finished),
    stamp: nurtureNextStepsStamp({ result: run.result, drafts: proposals.length, finished }),
  };
}
