/**
 * Where a run's proposal stands (#553): waiting, approved, scheduled and really sent are different
 * things. The run page and the run's report to its thread both read it here. No database: the page
 * uses it in the browser.
 */
import type { WorkflowRunProposal } from "@/lib/writing/workflow-run-proposals";

/**
 * What Signals knows about sending the content item of an approved proposal. `sent` needs a post that
 * the platform gave an id; an item that only says "published" is `unconfirmed`. `none` isn't "not
 * sent": the operator may have sent the text by hand.
 */
export type ProposalDelivery = "none" | "scheduled" | "sending" | "unconfirmed" | "sent" | "failed";

export type ProposalState =
  | "invalid"
  | "awaiting_review"
  | "revision_requested"
  | "blocked"
  | "revoked"
  | "rejected"
  | "approved"
  | "materialized"
  /** Approved, but the text in the saved content isn't the approved one. */
  | "changed"
  | Exclude<ProposalDelivery, "none">;

export function resolveProposalDelivery(
  itemStatus: string | null | undefined,
  hasConfirmedPost: boolean,
): ProposalDelivery {
  switch (itemStatus) {
    case "scheduled":
      return "scheduled";
    case "queued":
    case "publishing":
      return "sending";
    case "failed":
      return "failed";
    case "published":
      return hasConfirmedPost ? "sent" : "unconfirmed";
    default:
      return "none";
  }
}

/**
 * Does this proposal still wait for a decision? The numbers on the run page and the buttons below
 * each proposal both ask here, so they can't differ (#816). Once the draft exists there is nothing
 * left to decide, whatever happened to the approval afterwards.
 */
export function isAwaitingReview(proposal: WorkflowRunProposal): boolean {
  return proposal.valid
    && !proposal.materializedContentItemId
    && proposal.variantStatus !== "rejected"
    && proposal.audit?.verdict !== "block"
    && (proposal.approval.state === "pending" || proposal.approval.state === "revoked");
}

export function resolveProposalState(proposal: WorkflowRunProposal): ProposalState {
  if (!proposal.valid) return "invalid";
  if (proposal.materializedContentItemId) {
    // A page that was loaded before this field existed may still hold an answer without it.
    if (proposal.delivery && proposal.delivery !== "none") return proposal.delivery;
    // Saved content outlives a withdrawn approval, so it says nothing by itself.
    if (proposal.approval.state === "approved") return proposal.isSavedTextChanged ? "changed" : "materialized";
  }
  if (proposal.variantStatus === "rejected" || proposal.approval.state === "rejected") return "rejected";
  if (proposal.audit?.verdict === "block") return "blocked";
  if (proposal.revisionRequest) return "revision_requested";
  if (proposal.approval.state === "revoked") return "revoked";
  return proposal.approval.state === "approved" ? "approved" : "awaiting_review";
}
