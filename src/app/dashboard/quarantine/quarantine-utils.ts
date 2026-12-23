import type { SnowballCandidatePromotionBlocker } from "@/lib/workflows/snowball-candidate-bulk";
import type { SnowballCandidateReasonCount } from "@/lib/workflows/snowball-candidates";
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
};

export function countCandidates(count: number): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? "candidate" : "candidates"}`;
}

export type PromotePreview = {
  ready: Array<{ candidate: QuarantineCandidateItem; note?: string }>;
  leftOut: Array<{ candidate: QuarantineCandidateItem; blocker: SnowballCandidatePromotionBlocker }>;
};

/** What a bulk promotion will do, in the order it runs. */
export function buildPromotePreview(candidates: QuarantineCandidateItem[]): PromotePreview {
  const preview: PromotePreview = { ready: [], leftOut: [] };
  for (const candidate of candidates) {
    if (candidate.promotionBlocker) {
      preview.leftOut.push({ candidate, blocker: candidate.promotionBlocker });
      continue;
    }
    const sameProfile = preview.ready.find((row) =>
      row.candidate.profileKey === candidate.profileKey
    );
    const sameName = preview.ready.some((row) =>
      row.candidate.proposedNameKey === candidate.proposedNameKey
    );
    const note = sameProfile
      ? `Same LinkedIn profile as ${sameProfile.candidate.proposedName} above. They become one contact; a new contact takes its details from that row.`
      : sameName
        ? "Same name as a row above, but another LinkedIn profile. This makes a separate contact."
        : undefined;
    preview.ready.push({ candidate, note });
  }
  return preview;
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
