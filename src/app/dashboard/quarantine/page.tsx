import { getWorkflowRun } from "@/lib/db/queries/workflows";
import { parsePaginationParams } from "@/lib/pagination";
import { previewSnowballCandidatePromotions } from "@/lib/workflows/snowball-candidate-bulk";
import {
  readCandidateFilterParams,
  readCandidateStatusParam,
} from "@/lib/workflows/snowball-candidate-filter";
import {
  countSelectableSnowballCandidates,
  countSnowballCandidateFailureReasons,
  getSnowballCandidateStats,
  listSnowballCandidates,
  snowballCandidateVersion,
} from "@/lib/workflows/snowball-candidates";
import { resolveWorkflowRunAgentThread } from "@/lib/workflows/workflow-run-agent-thread";
import { QuarantinePageClient } from "./quarantine-page-client";
import type { QuarantineCandidateItem } from "./types";

export default async function QuarantinePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const params = await searchParams;
  const { page: requestedPage, pageSize } = parsePaginationParams(params);
  const filter = readCandidateFilterParams(params);
  let page = requestedPage;
  let result = listSnowballCandidates({ ...filter, page, pageSize });
  if (result.data.length === 0 && result.total > 0) {
    // A bulk action can empty the last page while someone is on it.
    page = Math.ceil(result.total / pageSize);
    result = listSnowballCandidates({ ...filter, page, pageSize });
  }
  const currentStatus = readCandidateStatusParam(params);
  // An empty list for decisions says so when the same filters match candidates nobody could check.
  const uncheckedMatches = currentStatus === "identity_unverified" && result.total === 0
    ? listSnowballCandidates({ ...filter, checkFinished: false, page: 1, pageSize: 1 }).total
    : 0;
  const promotions = previewSnowballCandidatePromotions(result.data);
  const candidates: QuarantineCandidateItem[] = result.data.map((candidate, index) => {
    const run = getWorkflowRun(candidate.workflowRunId);
    return {
      ...candidate,
      version: snowballCandidateVersion(candidate),
      promotion: promotions[index],
      runStatus: run?.status ?? null,
      agentThread: run
        ? resolveWorkflowRunAgentThread(run)
        : { state: "none", threadPath: null },
    };
  });

  return (
    <QuarantinePageClient
      candidates={candidates}
      total={result.total}
      page={page}
      pageSize={pageSize}
      stats={getSnowballCandidateStats()}
      selectableTotal={countSelectableSnowballCandidates(filter)}
      reasonCounts={countSnowballCandidateFailureReasons(filter)}
      uncheckedMatches={uncheckedMatches}
      currentStatus={currentStatus}
      currentSearch={filter.search}
      currentFailureReason={filter.failureReason}
      currentWorkflowRunId={filter.workflowRunId}
    />
  );
}
