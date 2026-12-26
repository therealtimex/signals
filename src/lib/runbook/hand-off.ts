/**
 * Gives a contact's runbook to the nurture run a dispatch starts (#733). The run's own agent gets
 * the content in its brief, as data. Everything else gets only what `ContactRunbookUse` says: whether
 * there is a runbook, whether it still holds, and whether the run got it.
 */
import {
  getContactRunbookState,
  type ContactRunbookState,
  type ContactRunbookView,
  type RunbookFreshness,
  type RunbookStaleReason,
} from "@/lib/db/queries/contact-runbooks";
import type { RelationshipGoal } from "@/lib/relationship-goals";

/** On the config of a run whose brief holds a shared runbook: its id. A private one leaves nothing there. */
export const CONTACT_RUNBOOK_CONFIG_KEY = "_contactRunbookId" as const;

/** Whose runbook a run may use, and for which goal. The run path reads the runbook itself. */
export type ContactRunbookRef = {
  contactId: string;
  goal: RelationshipGoal;
  /** Without it, the run knows nothing private: a private runbook counts as none. */
  includeLocalOnly: boolean;
};

export type ContactRunbookUse = {
  /** Null for a private runbook, and when it is gone. */
  id: string | null;
  private: boolean;
  freshness: RunbookFreshness;
  /** The run's brief holds it. */
  used: boolean;
  /** Why it wasn't used. `run_not_started`: it is fresh, but no agent got the run. */
  reasons: Array<RunbookStaleReason | "run_not_started">;
};

export function describeContactRunbookUse(state: ContactRunbookState, used: boolean): ContactRunbookUse {
  const fresh = state.freshness === "fresh";
  return {
    id: state.scope === "shared" ? state.runbookId : null,
    private: state.runbookId !== null && state.scope !== "shared",
    freshness: state.freshness,
    used: fresh && used,
    reasons: fresh && !used ? ["run_not_started"] : state.reasons,
  };
}

export function getContactRunbookStateForRun(ref: ContactRunbookRef): ContactRunbookState {
  const { contactId, goal, includeLocalOnly } = ref;
  return getContactRunbookState(contactId, goal, { includeLocalOnly, sharedOnly: !includeLocalOnly });
}

/** The runbook as it is now, for the prompt of the run's own agent: with its content, and only while fresh. */
export function readContactRunbookForRun(ref: ContactRunbookRef): {
  use: ContactRunbookUse;
  runbook: ContactRunbookView | null;
} {
  const state = getContactRunbookStateForRun(ref);
  return {
    use: describeContactRunbookUse(state, true),
    runbook: state.freshness === "fresh" ? state.runbook : null,
  };
}
