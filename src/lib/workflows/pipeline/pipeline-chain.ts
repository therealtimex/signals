/**
 * One press works through the whole backlog (#183).
 *
 * The first batch notes every contact in the backlog, and all batches take from that list. So each
 * contact is taken at most once, also when its persona failed, and contacts that arrive later wait
 * for the next press. The list lives in memory only: after a restart nothing goes on by itself.
 */
import {
  keepProfilePipelineBacklog,
  listProfilePipelineBacklog,
  withoutScoreLimit,
  type ProfilePipelineFilters,
  type ProfilePipelineRunPlan,
} from "@/lib/db/queries/profile-pipeline-backlog";
import type {
  PipelineChainPosition,
  PipelineRunContinuation,
  PipelineStepReport,
} from "@/lib/workflows/pipeline/types";

export type PipelineChain = PipelineChainPosition & {
  contactIds: readonly string[];
  /** How far into `contactIds` the batches have come, this one included. */
  taken: number;
  /** The batch before found no name, because X did not answer or no public X page could be read. */
  hasUnreadBatchBefore?: boolean;
  /** Picture hosts whose limit one of the batches has met. All batches share this set. */
  limitedPictureHosts: Set<string>;
};

/** X answers these for the connected account, or for this computer, so the next contact gets the same. */
const REFUSED_FOR_ALL = new Set([
  "x_not_connected",
  "x_reauth_required",
  "x_access_restricted",
  "x_credits_depleted",
  "x_rate_limited",
  "x_web_deferred",
  "x_web_login_wall",
  "x_web_challenged",
  "x_web_rate_limited",
  "x_anon_session_contaminated",
]);

/** The next batch of a chain, or its first one, or null when the backlog is empty. */
export function takePipelineBatch(
  plan: ProfilePipelineRunPlan,
  previous?: PipelineChain,
): { plan: ProfilePipelineRunPlan; chain: PipelineChain } | null {
  const contactIds = previous?.contactIds ?? listProfilePipelineBacklog(plan.filters);
  const waiting = contactIds.slice(previous?.taken ?? 0);
  const selectedContactIds = keepProfilePipelineBacklog(waiting, withoutScoreLimit(plan.filters), plan.batchSize);
  const last = selectedContactIds.at(-1);
  if (last === undefined) return null;
  return {
    plan: { ...plan, selectedContactIds },
    chain: {
      contactIds,
      taken: contactIds.indexOf(last) + 1,
      batch: (previous?.batch ?? 0) + 1,
      batches: previous?.batches ?? Math.ceil(contactIds.length / plan.batchSize),
      total: contactIds.length,
      hasUnreadBatchBefore: previous?.hasUnreadBatchBefore,
      limitedPictureHosts: previous?.limitedPictureHosts ?? new Set(),
    },
  };
}

function contactsLeft(remaining: number): string {
  if (remaining === 0) return "";
  return remaining === 1
    ? " 1 contact is left. Run this workflow again to take it."
    : ` ${remaining} contacts are left. Run this workflow again to go on, and switch on "Go on until all are done" to take them all.`;
}

/** The contacts of this press that need work and that no batch has reached. */
export function countContactsLeft(
  notReached: readonly string[],
  chain: PipelineChain | undefined,
  filters: ProfilePipelineFilters,
): number {
  const waiting = chain ? chain.contactIds.slice(chain.taken) : [];
  return keepProfilePipelineBacklog([...notReached, ...waiting], withoutScoreLimit(filters)).length;
}

/** The contacts of this press that had their turn and still need work, because their persona failed for example. */
export function countContactsStillOpen(
  remaining: number,
  chain: PipelineChain | undefined,
  filters: ProfilePipelineFilters,
): number {
  return chain ? keepProfilePipelineBacklog(chain.contactIds, withoutScoreLimit(filters)).length - remaining : 0;
}

export function stoppedBecause(reason: string, remaining: number, stillOpen = 0): PipelineRunContinuation {
  // Error texts often come without a full stop.
  const sentence = /[.!?]$/.test(reason) ? reason : `${reason}.`;
  const open = stillOpen === 0 ? ""
    : stillOpen === 1 ? " 1 contact had its turn and still needs profile work."
    : ` ${stillOpen} contacts had their turn and still need profile work.`;
  return { outcome: "stopped", remaining, message: `${sentence}${open}${contactsLeft(remaining)}` };
}

/** An expired login is noted on every contact. It counts only on one whose X profile was due. */
function isRefusedForAll(hydration: PipelineStepReport | undefined, needsXLookup: ReadonlySet<string>): boolean {
  return hydration?.outcomes.some(({ contactId, reason }) =>
    reason !== undefined && REFUSED_FOR_ALL.has(reason) && needsXLookup.has(contactId)) ?? false;
}

/**
 * Whether a batch found no name because X did not answer or its public pages could not be read. One
 * such lookup says nothing about the others, and one such batch may be bad luck: two in a row stop.
 */
export function isUnreadBatch(hydration: PipelineStepReport | undefined): boolean {
  if (!hydration) return false;
  return !hydration.outcomes.some((outcome) => outcome.status === "updated")
    && hydration.outcomes.some(({ status, reason }) => status === "failed" || reason?.startsWith("x_web_"));
}

/** Why the batch finished nobody, with the last error a step gave. */
function finishedNobody(stepReports: readonly PipelineStepReport[]): string {
  const failed = stepReports.flatMap(({ outcomes }) => outcomes.filter(({ status }) => status === "failed"));
  const reason = failed.findLast((outcome) => outcome.reason)?.reason;
  return `Stopped, because this batch finished no contact.${reason ? ` The last error: ${reason}` : ""}`;
}

/** What follows after a run: the next batch, or the reason why there is none. */
export function concludePipelineRun(input: {
  chain: PipelineChain | undefined;
  filters: ProfilePipelineFilters;
  selected: number;
  /** Selected contacts that no step reached. */
  notReached: readonly string[];
  isStopRequested: boolean;
  stepReports: readonly PipelineStepReport[];
  /** Errors of the work itself. A message that RealTimeX did not take is none. */
  workErrors: readonly string[];
  cleared: number;
  hydration: PipelineStepReport | undefined;
  /** Contacts whose X profile was due when the batch began. */
  needsXLookup: ReadonlySet<string>;
  hydrationAdvice: string | null;
}): PipelineRunContinuation | undefined {
  const { chain } = input;
  if (!chain && !input.isStopRequested) return undefined;

  const remaining = countContactsLeft(input.notReached, chain, input.filters);
  const stillOpen = countContactsStillOpen(remaining, chain, input.filters);
  if (input.isStopRequested && (remaining > 0 || input.notReached.length > 0)) {
    const finished = input.selected - input.notReached.length;
    const message = `This run was stopped. It finished ${finished} of its ${input.selected} contacts.`;
    return chain ? stoppedBecause(message, remaining, stillOpen) : { outcome: "stopped", message, remaining };
  }
  if (!chain) return undefined;

  if (input.workErrors.length > 0) {
    return stoppedBecause(`Stopped because of an error: ${input.workErrors[0]}`, remaining, stillOpen);
  }
  if (remaining === 0) {
    const still = stillOpen === 0 ? ""
      : stillOpen === 1 ? " 1 of them still needs profile work."
      : ` ${stillOpen} of them still need profile work.`;
    return {
      outcome: "finished",
      remaining,
      message: `${chain.total === 1 ? "The 1 contact" : `All ${chain.total} contacts`} of this run had their turn.${still}`,
    };
  }
  if (isRefusedForAll(input.hydration, input.needsXLookup) || (chain.hasUnreadBatchBefore && isUnreadBatch(input.hydration))) {
    return stoppedBecause(
      `Stopped, because Signals can't look up more X profiles now.${input.hydrationAdvice ? ` ${input.hydrationAdvice}` : ""}`,
      remaining,
      stillOpen,
    );
  }
  if (input.cleared === 0) {
    return stoppedBecause(finishedNobody(input.stepReports), remaining, stillOpen);
  }
  return {
    outcome: "continued",
    remaining,
    message: `Goes on with batch ${chain.batch + 1} of ${chain.batches}. ${remaining} ${remaining === 1 ? "contact is" : "contacts are"} left.`,
  };
}
