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
  /** The batch before wrote no persona, because writing them failed. */
  hasUnwrittenBatchBefore?: boolean;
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

/**
 * The next batch of a chain, or its first one, or null when the backlog is empty. The first one
 * takes no more than `maxContacts` into the list: more may have come due since a person read the number.
 */
export function takePipelineBatch(
  plan: ProfilePipelineRunPlan,
  previous?: PipelineChain,
  maxContacts?: number,
): { plan: ProfilePipelineRunPlan; chain: PipelineChain } | null {
  const contactIds = previous?.contactIds ?? listProfilePipelineBacklog(plan.filters).slice(0, maxContacts);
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
      hasUnwrittenBatchBefore: previous?.hasUnwrittenBatchBefore,
      limitedPictureHosts: previous?.limitedPictureHosts ?? new Set(),
    },
  };
}

/**
 * How to take the contacts that are left. A run from the gallery has only the filters of the
 * template, so after the offer for an X archive it can take more contacts than those (#183). The
 * dialog has the switch only when more contacts are due than one batch takes. Also for one contact
 * that is left: without the switch, others that are due can go before it.
 */
export function runAgainAdvice(filters: ProfilePipelineFilters | undefined): string {
  if (filters?.platform || filters?.maxEnrichmentScore != null) {
    return "To go on, run this workflow again from the agent gallery." +
      ' If "Go on until all are done" is shown there, switch it on.' +
      " A run from there takes the contacts that are due under the workflow's own filters, not only those chosen for this run, and can write personas for them.";
  }
  return 'Run this workflow again to go on. If "Go on until all are done" is shown, switch it on.';
}

export type ContactsOfPress = {
  /** They need work, and no batch has reached them. */
  remaining: number;
  /** They had their turn and still need work, because their persona failed for example. */
  stillOpen: number;
  filters: ProfilePipelineFilters;
};

export function countContactsOfPress(
  notReached: readonly string[],
  chain: PipelineChain | undefined,
  filters: ProfilePipelineFilters,
): ContactsOfPress {
  const waiting = chain ? chain.contactIds.slice(chain.taken) : [];
  const count = (ids: readonly string[]) => keepProfilePipelineBacklog(ids, withoutScoreLimit(filters)).length;
  const remaining = count([...notReached, ...waiting]);
  return { remaining, stillOpen: chain ? count(chain.contactIds) - remaining : 0, filters };
}

function describeStillOpen(stillOpen: number): string {
  if (stillOpen === 0) return "";
  return stillOpen === 1 ? " 1 contact had its turn and still needs profile work."
    : ` ${stillOpen} contacts had their turn and still need profile work.`;
}

export function stoppedBecause(reason: string, { remaining, stillOpen, filters }: ContactsOfPress): PipelineRunContinuation {
  // Error texts often come without a full stop.
  const sentence = /[.!?]$/.test(reason) ? reason : `${reason}.`;
  const left = remaining === 0 ? ""
    : ` ${remaining === 1 ? "1 contact is" : `${remaining} contacts are`} left. ${runAgainAdvice(filters)}`;
  return { outcome: "stopped", remaining, message: `${sentence}${describeStillOpen(stillOpen)}${left}` };
}

/** The stored result of a run that broke off, with what a person reads on its page. */
export function withContinuation(storedResult: string | null, continuation: PipelineRunContinuation): string {
  let result: object = {};
  try {
    result = (JSON.parse(storedResult ?? "{}") as object | null) ?? {};
  } catch {
    // It was cut off while it was written.
  }
  return JSON.stringify({ ...result, continuation });
}

/**
 * An expired login is noted on every contact. It counts only on one whose X profile was due. A refusal
 * counts as well when X had already answered for another account of the contact.
 */
function isRefusedForAll(hydration: PipelineStepReport | undefined, needsXLookup: ReadonlySet<string>): boolean {
  return hydration?.outcomes.some(({ contactId, reason, alsoSkipped }) =>
    needsXLookup.has(contactId)
    && [reason, alsoSkipped?.reason].some((given) => given !== undefined && REFUSED_FOR_ALL.has(given))) ?? false;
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

/** Whether a batch wrote no persona because writing them failed. Two in a row stop, as with lookups. */
export function isUnwrittenBatch(personas: PipelineStepReport | undefined): boolean {
  if (!personas) return false;
  return !personas.outcomes.some(({ status }) => status === "generated")
    && personas.outcomes.some(({ status }) => status === "failed");
}

function lastError(stepReports: readonly PipelineStepReport[]): string {
  const failed = stepReports.flatMap(({ outcomes }) => outcomes.filter(({ status }) => status === "failed"));
  const reason = failed.findLast((outcome) => outcome.reason)?.reason;
  return reason ? ` The last error: ${reason}` : "";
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
  personas: PipelineStepReport | undefined;
  /** Contacts whose X profile was due when the batch began. */
  needsXLookup: ReadonlySet<string>;
  hydrationAdvice: string | null;
}): PipelineRunContinuation | undefined {
  const { chain } = input;
  if (!chain && !input.isStopRequested) return undefined;

  const contacts = countContactsOfPress(input.notReached, chain, input.filters);
  const { remaining, stillOpen } = contacts;
  if (input.isStopRequested && (remaining > 0 || input.notReached.length > 0)) {
    const finished = input.selected - input.notReached.length;
    const message = `This run was stopped. It finished ${finished} of its ${input.selected} contacts.`;
    return chain ? stoppedBecause(message, contacts) : { outcome: "stopped", message, remaining };
  }
  if (!chain) return undefined;

  if (input.workErrors.length > 0) {
    return stoppedBecause(`Stopped because of an error: ${input.workErrors[0]}`, contacts);
  }
  if (remaining === 0) {
    // Not "all had their turn": some may have been archived, or finished elsewhere, before that.
    return {
      outcome: "finished",
      remaining,
      message: `No contact of this run is waiting for its turn any more.${describeStillOpen(stillOpen)}`,
    };
  }
  if (isRefusedForAll(input.hydration, input.needsXLookup) || (chain.hasUnreadBatchBefore && isUnreadBatch(input.hydration))) {
    return stoppedBecause(
      `Stopped, because Signals can't look up more X profiles now.${input.hydrationAdvice ? ` ${input.hydrationAdvice}` : ""}`,
      contacts,
    );
  }
  if (chain.hasUnwrittenBatchBefore && input.personas && isUnwrittenBatch(input.personas)) {
    return stoppedBecause(
      `Stopped, because no persona could be written in two batches in a row.${lastError([input.personas])}`,
      contacts,
    );
  }
  if (input.cleared === 0) {
    return stoppedBecause(`Stopped, because this batch finished no contact.${lastError(input.stepReports)}`, contacts);
  }
  return {
    outcome: "continued",
    remaining,
    message: `Goes on with batch ${chain.batch + 1} of ${chain.batches}. ${remaining} ${remaining === 1 ? "contact is" : "contacts are"} left.`,
  };
}
