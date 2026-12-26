import type { SnowballCandidateView } from "@/lib/workflows/snowball-candidates";
import type { SnowballIdentityEvidenceErrorReason } from "@/lib/workflows/snowball-identity-evidence";

/** Every reason an identity check can fail with. The last one stands for any unexpected error. */
type CheckFailureReason = SnowballIdentityEvidenceErrorReason | "attestation_execution_error";

/**
 * Who a failed check leaves work for. `person`: it found something about the profile that a person
 * can judge. `check`: it ended before that, so the candidate needs another check, not a decision.
 * A new reason doesn't compile until it is sorted here.
 */
export const CHECK_FAILURE_NEEDS: Record<CheckFailureReason, "person" | "check"> = {
  profile_name_mismatch: "person",
  profile_corroboration_missing: "person",
  profile_name_missing: "person",
  profile_url_invalid: "person",
  profile_unavailable: "check",
  profile_not_authenticated: "check",
  browser_target_unavailable: "check",
  attestation_execution_error: "check",
  check_paused: "check",
  // The run ended, or was started again, while the check was under way.
  run_not_active: "check",
  run_not_found: "check",
  scope_invalid: "check",
  // Not from a check of a profile, so no candidate is saved with these.
  run_not_snowball: "person",
  evidence_invalid: "person",
  evidence_expired: "person",
  evidence_replayed: "person",
  evidence_candidate_mismatch: "person",
  evidence_run_mismatch: "person",
  evidence_template_mismatch: "person",
};

export const UNFINISHED_CHECK_REASONS: readonly string[] = Object.entries(CHECK_FAILURE_NEEDS)
  .flatMap(([reason, needs]) => needs === "check" ? [reason] : []);

/** A reason this version doesn't know is for a person, so nothing is kept from them by mistake. */
export function isUnfinishedCheckReason(reason: string): boolean {
  return UNFINISHED_CHECK_REASONS.includes(reason);
}

/** The two kinds of open candidate: those a person can decide, and those nobody could check. */
export function countOpenCandidates(
  candidates: Array<Pick<SnowballCandidateView, "status" | "checkFinished">>,
): { awaiting: number; unfinished: number } {
  const open = candidates.filter(({ status }) => status === "identity_unverified");
  const unfinished = open.filter(({ checkFinished }) => !checkFinished).length;
  return { awaiting: open.length - unfinished, unfinished };
}
