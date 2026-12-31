import type { SnowballCandidatePromotionBlocker } from "@/lib/workflows/snowball-candidate-bulk";
import type { SnowballCandidateReasonCount } from "@/lib/workflows/snowball-candidates";
import { isUnfinishedCheckReason } from "@/lib/workflows/snowball-check-reasons";
import type { QuarantineCandidateItem, QuarantineStatusFilter } from "./types";

const REASON_GROUPS: Array<{ label: string; reasons: Record<string, string> }> = [
  {
    label: "About the profile",
    reasons: {
      profile_name_mismatch: "Different name on the profile",
      profile_corroboration_missing: "Company or role not on the profile",
      profile_name_missing: "No name on the profile",
      profile_url_invalid: "Not a LinkedIn profile address",
    },
  },
  {
    label: "The check could not finish",
    reasons: {
      profile_unavailable: "Profile was unavailable",
      profile_not_authenticated: "Not signed in to LinkedIn",
      browser_target_unavailable: "Browser was unavailable",
      attestation_execution_error: "The check stopped with an error",
      check_paused: "Not opened, the checks were paused",
      run_not_active: "The run ended during the check",
      run_not_found: "The run was gone during the check",
      scope_invalid: "The run was started again during the check",
    },
  },
];

const REASON_LABELS = Object.assign({}, ...REASON_GROUPS.map(({ reasons }) => reasons)) as
  Record<string, string>;

export function failureReasonLabel(reason: string): string {
  if (Object.hasOwn(REASON_LABELS, reason)) return REASON_LABELS[reason];
  const words = reason.replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const CHECK_AGAIN_HINTS: Record<string, string> = {
  profile_unavailable:
    "LinkedIn answered that there is no such page. The profile may be gone, or LinkedIn didn't show it at that moment. Open it yourself, or check again later.",
  profile_not_authenticated:
    "Signals couldn't confirm that the browser is signed in to LinkedIn with the account of the run. Look at the sign-in first, then check again.",
  check_paused:
    "Signals didn't open this profile. For several others in a row, LinkedIn had answered that there is no such page. A new run can check this one.",
  browser_target_unavailable:
    "Signals couldn't use the browser session of this run. Check again in a new run.",
};

/** What to do about a check that could not finish. */
export function checkAgainHint(reason: string): string {
  return Object.hasOwn(CHECK_AGAIN_HINTS, reason)
    ? CHECK_AGAIN_HINTS[reason]
    : "The check ended before it could compare the profile. Check again in a new run.";
}

export function candidateStatusBadge(
  candidate: Pick<QuarantineCandidateItem, "status" | "checkFinished" | "knownContact">,
): { label: string; variant: "success" | "neutral" | "warning" } {
  if (candidate.status === "promoted") return { label: "Promoted", variant: "success" };
  if (candidate.status === "dismissed") return { label: "Dismissed", variant: "neutral" };
  if (candidate.knownContact) return { label: "Already in contacts", variant: "success" };
  return candidate.checkFinished
    ? { label: "Needs verification", variant: "warning" }
    : { label: "Not checked", variant: "neutral" };
}

export type ReasonOptionGroup = {
  label: string;
  options: Array<{ reason: string; label: string; count: number }>;
};

/** The filter's choices. The current one stays, with 0, after its last row is gone. */
export function groupReasonCounts(
  counts: SnowballCandidateReasonCount[],
  current?: string,
): ReasonOptionGroup[] {
  const remaining = new Map(counts.map(({ reason, count }) => [reason, count]));
  if (current && !remaining.has(current)) remaining.set(current, 0);
  const take = (reason: string) => {
    const count = remaining.get(reason);
    if (count === undefined) return [];
    remaining.delete(reason);
    return [{ reason, label: failureReasonLabel(reason), count }];
  };
  const groups = REASON_GROUPS.map(({ label, reasons }) => ({
    label,
    options: Object.keys(reasons).flatMap(take),
  }));
  groups.push({ label: "Other", options: [...remaining.keys()].flatMap(take) });
  return groups.filter(({ options }) => options.length > 0);
}

export const PROMOTION_BLOCKER_LABELS: Record<SnowballCandidatePromotionBlocker, string> = {
  dismissed: "it is dismissed; reopen it first",
  name_missing: "it has no name",
  profile_address: "its address is not a LinkedIn profile",
  company_profile: "a company already uses this LinkedIn profile",
  in_contacts: "already in your contacts",
};

/** Null for the usual case of one run. */
export function foundInRunsText({ foundInRuns }: Pick<QuarantineCandidateItem, "foundInRuns">): string | null {
  return foundInRuns.length > 1 ? `Found in ${foundInRuns.length.toLocaleString("en-US")} runs` : null;
}

export function countCandidates(count: number): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? "candidate" : "candidates"}`;
}

const NAMED_OTHERS = 5;

/** The cards a promotion closes although they were not selected. One that was dismissed and found again is among them. */
export function describeAlsoPromoted(rows: Array<{ name: string }>): string {
  const names = rows.slice(0, NAMED_OTHERS).map(({ name }) => name).join(", ");
  const more = rows.length > NAMED_OTHERS ? ` and ${rows.length - NAMED_OTHERS} more` : "";
  return `${rows.length} other ${rows.length === 1 ? "candidate" : "candidates"} with the same LinkedIn profile: ${names}${more}`;
}

export type PromotePreview = {
  ready: Array<{ candidate: QuarantineCandidateItem; notes: string[] }>;
  leftOut: Array<{ candidate: QuarantineCandidateItem; blocker: SnowballCandidatePromotionBlocker }>;
  /** What the promotion does to Contacts as a whole. */
  summary: string;
};

/** What a bulk promotion will do, in the order it runs. */
export function buildPromotePreview(candidates: QuarantineCandidateItem[]): PromotePreview {
  const ready: PromotePreview["ready"] = [];
  const leftOut: PromotePreview["leftOut"] = [];
  const selected = new Set(candidates.map(({ id }) => id));
  const firstByProfile = new Map<string, { name: string; hasContact: boolean }>();
  const names = new Set<string>();
  // Rows ticked at different times can disagree, and promoting one closes the others of its profile.
  const companyProfiles = new Set(candidates.flatMap(({ promotion }) =>
    promotion.blocker === "company_profile" ? [promotion.profileKey] : []
  ));
  for (const candidate of candidates) {
    const { promotion } = candidate;
    if (promotion.blocker !== null) {
      leftOut.push({ candidate, blocker: promotion.blocker });
      continue;
    }
    if (companyProfiles.has(promotion.profileKey)) {
      leftOut.push({ candidate, blocker: "company_profile" });
      continue;
    }
    const { profileKey, contact } = promotion;
    const notes: string[] = [];
    const first = firstByProfile.get(profileKey);
    if (first) {
      notes.push(first.hasContact
        ? `Same LinkedIn profile as ${first.name} above, so it goes to the same contact.`
        : `Same LinkedIn profile as ${first.name} above. They become one contact; a new contact takes its details from that row.`);
    } else {
      firstByProfile.set(profileKey, {
        name: candidate.proposedName,
        hasContact: contact !== null,
      });
      if (contact) {
        notes.push(`This LinkedIn profile is already on the contact ${contact.name || "without a name"}${contact.archived ? ", which is archived" : ""}. No new contact is added.`);
      }
      if (names.has(candidate.proposedNameKey)) {
        notes.push("Same name as a row above, but another LinkedIn profile. Check whether these profiles belong to the same person.");
      }
      const others = promotion.closes.filter(({ id }) => !selected.has(id));
      if (others.length > 0) notes.push(`This also promotes ${describeAlsoPromoted(others)}.`);
    }
    names.add(candidate.proposedNameKey);
    ready.push({ candidate, notes });
  }
  const profiles = [...firstByProfile.values()];
  const summary = ready.length === 0
    ? "None of these candidates can be promoted."
    : !profiles.some(({ hasContact }) => hasContact)
      ? "Each person is added to Contacts, with their company."
      : profiles.every(({ hasContact }) => hasContact)
        ? "Nobody is added to Contacts, because these LinkedIn profiles are already on contacts."
        : "Each person who is not in Contacts yet is added, with their company.";
  return { ready, leftOut, summary };
}

type QuarantineFilterState = {
  status: QuarantineStatusFilter;
  search?: string;
  failureReason?: string;
  workflowRunId?: string;
};

function toQuarantineUrl(params: URLSearchParams): string {
  const query = params.toString();
  return query ? `/dashboard/quarantine?${query}` : "/dashboard/quarantine";
}

export function statusFilterParam(status: QuarantineStatusFilter): string | undefined {
  return status === "identity_unverified" ? undefined : status;
}

export function failureReasonFilterParam(reason: string): string | undefined {
  return reason === "all" ? undefined : reason;
}

export function formatCandidateTimestamp(unix: number): string {
  const date = new Date(unix * 1_000);
  if (Number.isNaN(date.getTime())) return "";
  const iso = date.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

export function buildQuarantineFilterParams(state: QuarantineFilterState): URLSearchParams {
  const params = new URLSearchParams();
  if (state.status !== "identity_unverified") params.set("status", state.status);
  if (state.search) params.set("search", state.search);
  if (state.failureReason) params.set("reason", state.failureReason);
  if (state.workflowRunId) params.set("workflowRunId", state.workflowRunId);
  return params;
}

export function updateQuarantineFilterUrl(
  current: URLSearchParams,
  key: string,
  value?: string,
): string {
  const params = new URLSearchParams(current);
  if (value) params.set(key, value);
  else params.delete(key);
  const reason = params.get("reason");
  const status = params.get("status");
  // The two open tabs share no reason, so one from the other tab would leave this one empty.
  if (key === "status" && reason && (!status || status === "unfinished") &&
    isUnfinishedCheckReason(reason) !== (status === "unfinished")) params.delete("reason");
  return toQuarantineUrl(params);
}

export function quarantinePageUrl(current: URLSearchParams, page: number): string {
  const params = new URLSearchParams(current);
  if (page > 1) params.set("page", String(page));
  else params.delete("page");
  return toQuarantineUrl(params);
}

export function quarantineFiltersActive(state: QuarantineFilterState): boolean {
  return Boolean(
    state.search ||
    state.failureReason ||
    state.workflowRunId ||
    state.status !== "identity_unverified"
  );
}
