/**
 * The report of a finished Contact Relationship Nurture run (#553), for its thread and the one that
 * started it.
 *
 * Fixed words, numbers and dates only. A thread, the orchestrator brief and a webhook reach more
 * readers than the run page, so nothing that an agent or a person wrote goes in: no name, no reason,
 * no event text, no draft, no summary. Evidence is named only when it is a shared entry; everything
 * else reads "see the run page", with or without private entries.
 */
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { interactions, launches } from "@/lib/db/schema";
import type { WorkflowRun } from "@/lib/db/types";
import { isWatchdogReleased } from "@/lib/rtx/workflow-run-watchdog-markers";
import { isContactNurtureTemplateConfig } from "@/lib/workflows/contact-relationship-nurture";
import { listCurrentDecisions, listNewerSharedEntries } from "@/lib/workflows/nurture-decision-news";
import { readNurtureDecisions, type NurtureDecision } from "@/lib/workflows/nurture-decisions";
import {
  NURTURE_NO_REMINDER,
  NURTURE_STEP_LABELS,
  describeLookAgainDate,
  formatNurtureDate,
  nurtureTouchLabel,
} from "@/lib/workflows/nurture-next-step";
import { parseTemplateConfig } from "@/lib/workflows/template-config";
import { resolveProposalState, type ProposalState } from "@/lib/writing/proposal-state";
import { listWorkflowRunProposals } from "@/lib/writing/workflow-run-proposals";

/** The lines that every report of a run has (`run-report.ts`). */
export const REPORT_NOTE = "This is a report from Signals. It asks for nothing.";
export const CORRECTION_NOTE =
  "An earlier message about this run said that it had failed because its agent didn't report back. The agent has reported since, and this report replaces that message.";
export const runPageNote = (runId: string) =>
  `Details are in Signals under \`/dashboard/workflows/${runId}\`. This report never says anything about private entries, whether there are any or not.`;

const MAX_LISTED_STEPS = 10;
const SEE_RUN_PAGE = "see the run page";

const STATE_WORDS: Record<ProposalState, string> = {
  awaiting_review: "waiting for approval",
  revision_requested: "waiting for a revision",
  revoked: "approval withdrawn",
  blocked: "blocked by the audit",
  invalid: "blocked, can't be read",
  rejected: "rejected",
  approved: "approved, not saved as content yet",
  materialized: "approved and saved as content, not sent by Signals",
  changed: "approved, but the text saved as content is a different one, not sent by Signals",
  scheduled: "scheduled",
  sending: "being sent, not confirmed",
  unconfirmed: "marked as sent, not confirmed",
  sent: "sent",
  failed: "sending failed",
};

const RUN_STATUS_WORDS: Record<string, string> = {
  completed: "completed", failed: "failed", cancelled: "cancelled", running: "running", pending: "pending", paused: "paused",
};

export function isNurtureRun(run: Pick<WorkflowRun, "config">): boolean {
  return isContactNurtureTemplateConfig(parseTemplateConfig(run.config));
}

/** Ids of the entries that the decisions stand on and that are shared now. */
function listSharedEntryIds(decisions: readonly NurtureDecision[]): Set<string> {
  const ids = decisions.flatMap(({ review }) =>
    [review?.lastTouchInteractionId, review?.lastInboundInteractionId].filter((id) => typeof id === "string"));
  if (ids.length === 0) return new Set();
  return new Set(db
    .select({ id: interactions.id })
    .from(interactions)
    .where(and(inArray(interactions.id, ids), eq(interactions.scope, "shared")))
    .all()
    .map(({ id }) => id));
}

/** The later of the last contact from either side, when a shared entry shows it. */
function basisText({ facts, review }: NurtureDecision, sharedIds: ReadonlySet<string>): string {
  const touchId = review?.lastTouchInteractionId ?? null;
  const inboundId = review?.lastInboundInteractionId ?? null;
  const fromThem = facts.lastInbound !== null && (!facts.lastTouch || facts.lastInbound.at > facts.lastTouch.at);
  const entry = fromThem ? facts.lastInbound : facts.lastTouch;
  const id = fromThem ? inboundId : touchId;
  if (!entry?.type || !id || !sharedIds.has(id)) return SEE_RUN_PAGE;
  const who = touchId === inboundId ? "with the contact" : fromThem ? "from the contact" : "from your side";
  return `${nurtureTouchLabel(entry.type)} ${who}, ${formatNurtureDate(entry.at, review?.timeZone)}`;
}

function lookAgainText({ lookAgainAt, lookAgainWhen, review }: NurtureDecision, sharedIds: ReadonlySet<string>): string {
  // The end of the waiting time gives away the day of the contact that it was counted from, so that
  // day must be the one of a shared entry. A decision without `review` may have been counted, too.
  const isCounted = review?.rule !== "agent_date";
  const from = lookAgainAt === null
    ? null
    : isCounted && !sharedIds.has(review?.lastTouchInteractionId ?? "")
      ? "on the date that the run page names"
      : `from ${describeLookAgainDate(lookAgainAt, review)}`;
  const event = lookAgainWhen === null ? null : "after an event that the run page names";
  const when = [from, event].filter(Boolean).join(", or ");
  return when ? ` Look again ${when}.` : "";
}

function stepLines(decisions: readonly NurtureDecision[]): string[] {
  if (decisions.length === 0) return ["Next steps: none recorded."];
  const shared = listSharedEntryIds(decisions);
  const lines = decisions.slice(0, MAX_LISTED_STEPS).map((decision) =>
    `- ${NURTURE_STEP_LABELS[decision.step]}. Based on: ${basisText(decision, shared)}.${lookAgainText(decision, shared)}`);
  const more = decisions.length - lines.length;
  return [
    `Next steps, one per contact: ${decisions.length}`,
    ...lines,
    ...(more > 0 ? [`- ${more} more on the run page.`] : []),
    ...(decisions.some((decision) => decision.lookAgainAt !== null || decision.lookAgainWhen !== null)
      ? [NURTURE_NO_REMINDER]
      : []),
  ];
}

/** Without the drafts of a private launch: their number alone would tell of it. */
export function countSharedProposals(runId: string): Map<ProposalState, number> {
  const counts = new Map<ProposalState, number>();
  const { proposals } = listWorkflowRunProposals(runId);
  if (proposals.length === 0) return counts;
  const launchIds = [...new Set(proposals.map(({ launchId }) => launchId))];
  const shared = new Set(db.select({ id: launches.id }).from(launches)
    .where(and(inArray(launches.id, launchIds), eq(launches.scope, "shared"))).all().map(({ id }) => id));
  for (const proposal of proposals) {
    if (!shared.has(proposal.launchId)) continue;
    const state = resolveProposalState(proposal);
    counts.set(state, (counts.get(state) ?? 0) + 1);
  }
  return counts;
}

function proposalLine(runId: string): string {
  const counts = countSharedProposals(runId);
  if (counts.size === 0) return "Proposals: none.";
  const states = (Object.keys(STATE_WORDS) as ProposalState[])
    .flatMap((state) => counts.has(state) ? `${counts.get(state)} ${STATE_WORDS[state]}` : []);
  const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
  return `Proposals: ${total} (${states.join("; ")}).`;
}

/** `correction` when an earlier report of this run said that it had failed. */
export function buildNurtureCompletionCard(run: WorkflowRun, kind: "report" | "correction" = "report"): string {
  const decisions = [...listCurrentDecisions(readNurtureDecisions(run.result)).values()];
  const result = parseTemplateConfig(run.result);
  const outdated = listNewerSharedEntries(run.id, decisions).size;
  return [
    `**Contact Relationship Nurture: ${kind === "correction" ? "corrected report" : "report"}**`,
    REPORT_NOTE,
    ...(kind === "correction"
      ? [CORRECTION_NOTE]
      : []),
    "",
    `Run \`${run.id}\`: **${RUN_STATUS_WORDS[run.status] ?? "unknown"}**. That is the state of the run. It doesn't mean that a message was sent.`,
    ...(isWatchdogReleased(result) ? ["Its agent didn't report back."] : []),
    ...(result.partial === true ? ["The run reports that its result is incomplete."] : []),
    ...(result.writingOutcome === "refused_no_draft" ? ["No draft was written: every one was refused."] : []),
    "",
    ...stepLines(decisions),
    ...(outdated > 0
      ? [`Out of date: ${outdated}. A newer shared entry exists that the decision was made without.`]
      : []),
    "",
    proposalLine(run.id),
    "",
    runPageNote(run.id),
  ].join("\n");
}
