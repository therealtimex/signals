import type { SnowballCandidate } from "@/lib/db/types";
import { isUnfinishedCheckReason } from "@/lib/workflows/snowball-check-reasons";

type SnowballCandidateStatus = SnowballCandidate["status"];

export type SnowballCandidateFilter = {
  workflowRunId?: string;
  status?: SnowballCandidateStatus;
  /** Only rows whose last check finished (true) or could not finish (false). */
  checkFinished?: boolean;
  failureReason?: string;
  search?: string;
};

type FilterParams = Record<string, string | string[] | undefined>;

const CANDIDATE_STATUSES: readonly SnowballCandidateStatus[] = [
  "identity_unverified",
  "promoted",
  "dismissed",
];

function readParam(params: FilterParams, key: string): string | undefined {
  const value = params[key];
  return (Array.isArray(value) ? value[0] : value)?.trim() || undefined;
}

/** `identity_unverified` means the open rows a person can decide, `unfinished` the other open ones. */
export type CandidateStatusParam = SnowballCandidateStatus | "unfinished" | "all";

export function readCandidateStatusParam(params: FilterParams): CandidateStatusParam {
  const value = readParam(params, "status");
  if (value === "all" || value === "unfinished") return value;
  const status = CANDIDATE_STATUSES.find((known) => known === value) ?? "identity_unverified";
  // A link from before the two kinds were apart can ask for such a reason among all open rows.
  return status === "identity_unverified" &&
      isUnfinishedCheckReason(readParam(params, "reason") ?? "")
    ? "unfinished"
    : status;
}

/**
 * The filter in the address of the Quarantine page. The page and "select all that match" both read
 * it here, so they always mean the same rows.
 */
export function readCandidateFilterParams(params: FilterParams): SnowballCandidateFilter {
  const status = readCandidateStatusParam(params);
  return {
    status: status === "all" ? undefined : status === "unfinished" ? "identity_unverified" : status,
    checkFinished: status === "identity_unverified"
      ? true
      : status === "unfinished" ? false : undefined,
    search: readParam(params, "search"),
    failureReason: readParam(params, "reason"),
    workflowRunId: readParam(params, "workflowRunId"),
  };
}
