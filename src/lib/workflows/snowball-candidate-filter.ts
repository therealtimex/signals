import type { SnowballCandidate } from "@/lib/db/types";

type SnowballCandidateStatus = SnowballCandidate["status"];

export type SnowballCandidateFilter = {
  workflowRunId?: string;
  status?: SnowballCandidateStatus;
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

export function readCandidateStatusParam(params: FilterParams): SnowballCandidateStatus | "all" {
  const value = readParam(params, "status");
  if (value === "all") return "all";
  return CANDIDATE_STATUSES.find((status) => status === value) ?? "identity_unverified";
}

/**
 * The filter in the address of the Quarantine page. The page and "select all that match" both read
 * it here, so they always mean the same rows.
 */
export function readCandidateFilterParams(params: FilterParams): SnowballCandidateFilter {
  const status = readCandidateStatusParam(params);
  return {
    status: status === "all" ? undefined : status,
    search: readParam(params, "search"),
    failureReason: readParam(params, "reason"),
    workflowRunId: readParam(params, "workflowRunId"),
  };
}
