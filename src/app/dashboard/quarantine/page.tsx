import { getWorkflowRun } from "@/lib/db/queries/workflows";
import { pageOrLast, parsePaginationParams } from "@/lib/pagination";
import { previewSnowballCandidatePromotions } from "@/lib/workflows/snowball-candidate-bulk";
import {
  readCandidateFilterParams,
  readCandidateStatusParam,
} from "@/lib/workflows/snowball-candidate-filter";
import {
  countSnowballCandidateFailureReasons,
  getSnowballCandidateStats,
  listSelectableSnowballCandidates,
  listSnowballCards,
} from "@/lib/workflows/snowball-candidates";
import { resolveWorkflowRunAgentThread } from "@/lib/workflows/workflow-run-agent-thread";
import { readCardsOnce } from "../snowball-cards";
import { QuarantinePageClient } from "./quarantine-page-client";
import type { QuarantineCandidateItem } from "./types";

export default async function QuarantinePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const params = await searchParams;
  const { page: asked, pageSize } = parsePaginationParams(params);
  const filter = readCandidateFilterParams(params);
  const cards = readCardsOnce();
  // A bulk action can empty the last page while someone is on it.
  const result = pageOrLast(asked, pageSize, (page) => listSnowballCards({ ...filter, page, pageSize }, cards));
  const currentStatus = readCandidateStatusParam(params);
  // An empty list for decisions says so when the same filters match candidates nobody could check.
  const uncheckedMatches = currentStatus === "identity_unverified" && result.total === 0
    ? listSnowballCards({ ...filter, checkFinished: false, page: 1, pageSize: 1 }, cards).total
    : 0;
  // The open lists say how many people the same filters match among those in contacts.
  const knownMatches = listSelectableSnowballCandidates(
    { ...filter, status: "known", checkFinished: undefined },
    cards,
  ).length;
  const promotions = previewSnowballCandidatePromotions(result.data);
  const candidates: QuarantineCandidateItem[] = result.data.map((candidate, index) => {
    const run = getWorkflowRun(candidate.workflowRunId);
    const promotion = promotions[index];
    return {
      ...candidate,
      // Promoting looks for the handle alone. A contact from the LinkedIn sync has LinkedIn's internal
      // ID there, and an encoded address has no handle that promoting accepts.
      promotion: candidate.knownContact && (promotion.blocker === null ? !promotion.contact : promotion.blocker === "profile_address")
        ? { blocker: "in_contacts" as const }
        : promotion,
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
      page={result.page}
      pageSize={pageSize}
      stats={getSnowballCandidateStats(cards)}
      selectableTotal={listSelectableSnowballCandidates(filter, cards).length}
      reasonCounts={countSnowballCandidateFailureReasons(filter, cards)}
      uncheckedMatches={uncheckedMatches}
      knownMatches={knownMatches}
      currentStatus={currentStatus}
      currentSearch={filter.search}
      currentFailureReason={filter.failureReason}
      currentWorkflowRunId={filter.workflowRunId}
    />
  );
}
