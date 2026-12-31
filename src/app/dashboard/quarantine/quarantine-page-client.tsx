"use client";

import { useCallback, useMemo, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  CheckCircle2,
  Clock3,
  ExternalLink,
  Search,
  ShieldAlert,
} from "lucide-react";
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/page-header";
import { PaginationControls } from "@/components/pagination-controls";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import type { SnowballCandidateReasonCount } from "@/lib/workflows/snowball-candidates";
import { CandidateReviewDialog } from "./candidate-review-dialog";
import { KnownContactLink } from "./known-contact-link";
import { QuarantineBulkBar } from "./quarantine-bulk-bar";
import {
  buildQuarantineFilterParams,
  candidateStatusBadge,
  checkAgainHint,
  countCandidates,
  failureReasonLabel,
  failureReasonFilterParam,
  formatCandidateTimestamp,
  foundInRunsText,
  groupReasonCounts,
  quarantineFiltersActive,
  quarantinePageUrl,
  statusFilterParam,
  updateQuarantineFilterUrl,
} from "./quarantine-utils";
import type {
  QuarantineCandidateItem,
  QuarantinePageStats,
  QuarantineStatusFilter,
} from "./types";
import { useQuarantineBulk } from "./use-quarantine-bulk";

const STATUS_FILTERS: Array<{
  value: QuarantineStatusFilter;
  label: string;
  count: (stats: QuarantinePageStats) => number;
}> = [
  { value: "identity_unverified", label: "Awaiting", count: awaitingCount },
  { value: "unfinished", label: "Not checked", count: (stats) => stats.unfinished },
  { value: "promoted", label: "Promoted", count: (stats) => stats.promoted },
  { value: "dismissed", label: "Dismissed", count: (stats) => stats.dismissed },
  { value: "known", label: "Already in contacts", count: (stats) => stats.known },
  {
    value: "all",
    label: "All",
    count: (stats) => stats.identity_unverified + stats.promoted + stats.dismissed + stats.known,
  },
];

/** The open candidates a person can decide. */
function awaitingCount(stats: QuarantinePageStats): number {
  return stats.identity_unverified - stats.unfinished;
}

function CandidateStatusBadge({ candidate }: { candidate: QuarantineCandidateItem }) {
  const { label, variant } = candidateStatusBadge(candidate);
  return <Badge variant={variant}>{label}</Badge>;
}

export function CandidateCard({
  candidate,
  selected = false,
  onSelect,
  onReview,
}: {
  candidate: QuarantineCandidateItem;
  selected?: boolean;
  /** Omit for a row that can't be selected. */
  onSelect?: (candidate: QuarantineCandidateItem) => void;
  onReview: (candidate: QuarantineCandidateItem) => void;
}) {
  const { knownContact } = candidate;
  const needsCheck = candidate.status === "identity_unverified" && !candidate.checkFinished && !knownContact;
  const found = foundInRunsText(candidate);
  return (
    <Card
      className={cn("gap-4 p-5", selected && "border-primary")}
      data-testid={`quarantine-candidate-${candidate.id}`}
    >
      <div className="flex items-start gap-3">
        {onSelect ? (
          <Checkbox
            checked={selected}
            onCheckedChange={() => onSelect(candidate)}
            aria-label={`Select ${[candidate.proposedName, candidate.proposedCompany].filter(Boolean).join(", ")}`}
            // The padding makes the small box easy to hit on a phone.
            className="relative mt-2 after:absolute after:-inset-3 after:content-['']"
          />
        ) : null}
        <div className="rounded-lg bg-warning/10 p-2 text-warning">
          <ShieldAlert className="size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-medium">{candidate.proposedName}</h2>
            <CandidateStatusBadge candidate={candidate} />
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {[candidate.proposedTitle, candidate.proposedCompany].filter(Boolean).join(" · ") ||
              "LinkedIn identity candidate"}
          </p>
        </div>
      </div>
      <div className="grid gap-2 text-xs text-muted-foreground sm:grid-cols-2">
        <p>{failureReasonLabel(candidate.failureReason)}</p>
        <p className="sm:text-right">
          {candidate.attemptCount} {candidate.attemptCount === 1 ? "attempt" : "attempts"}
        </p>
        {candidate.seedValue ? (
          <p className="truncate sm:col-span-2" title={candidate.seedValue}>
            Source: {candidate.seedValue}
          </p>
        ) : null}
        {found ? <p>{found}</p> : null}
        {candidate.foundAgainAt !== null ? (
          <p className="sm:col-span-2">
            Found again after the dismissal: {formatCandidateTimestamp(candidate.foundAgainAt)}
          </p>
        ) : null}
        {knownContact ? <p className="sm:col-span-2"><KnownContactLink contact={knownContact} /></p> : null}
        {needsCheck ? (
          <p className="sm:col-span-2">{checkAgainHint(candidate.failureReason)}</p>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
        <a
          href={candidate.profileUrl}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
        >
          LinkedIn <ExternalLink className="size-3" />
        </a>
        <Button size="sm" variant="outline" onClick={() => onReview(candidate)}>
          Review candidate
        </Button>
      </div>
    </Card>
  );
}

function StatusFilters({
  currentStatus,
  stats,
  onChange,
}: {
  currentStatus: QuarantineStatusFilter;
  stats: QuarantinePageStats;
  onChange: (status: QuarantineStatusFilter) => void;
}) {
  return (
    <div className="flex flex-wrap gap-2" aria-label="Candidate status filters">
      {STATUS_FILTERS.map((filter) => (
        <Button
          key={filter.value}
          type="button"
          size="sm"
          variant={currentStatus === filter.value ? "default" : "outline"}
          onClick={() => onChange(filter.value)}
        >
          {filter.label}
          <Badge variant={currentStatus === filter.value ? "secondary" : "neutral"}>
            {filter.count(stats)}
          </Badge>
        </Button>
      ))}
    </div>
  );
}

type FilterUpdate = (key: string, value?: string) => void;

function AwaitingCountBadge({ count }: { count: number }) {
  if (count === 0) return null;
  return (
    <Badge variant="warning" className="px-3 py-1">
      <Clock3 /> {count} awaiting verification
    </Badge>
  );
}

function SourceRunFilter({ workflowRunId }: { workflowRunId?: string }) {
  if (!workflowRunId) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      Showing source run
      <Badge variant="outline" className="font-mono">{workflowRunId}</Badge>
      <Button variant="link" size="sm" asChild>
        <Link href={`/dashboard/workflows/${workflowRunId}`}>View run</Link>
      </Button>
    </div>
  );
}

function QuarantineFiltersCard({
  currentStatus,
  currentSearch,
  currentFailureReason,
  currentWorkflowRunId,
  reasonCounts,
  stats,
  filtersActive,
  onFilter,
}: {
  currentStatus: QuarantineStatusFilter;
  currentSearch?: string;
  currentFailureReason?: string;
  currentWorkflowRunId?: string;
  reasonCounts: SnowballCandidateReasonCount[];
  stats: QuarantinePageStats;
  filtersActive: boolean;
  onFilter: FilterUpdate;
}) {
  function submitSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    onFilter("search", String(data.get("search") ?? "").trim());
  }
  const allReasons = reasonCounts.reduce((sum, { count }) => sum + count, 0);

  return (
    <Card className="gap-4 p-4">
      <StatusFilters
        currentStatus={currentStatus}
        stats={stats}
        onChange={(status) => onFilter("status", statusFilterParam(status))}
      />
      <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_minmax(13rem,auto)_auto]">
        <form className="flex gap-2" onSubmit={submitSearch}>
          <Input
            key={currentSearch ?? ""}
            name="search"
            type="search"
            defaultValue={currentSearch}
            placeholder="Search person, company, title, or seed"
            aria-label="Search quarantined candidates"
          />
          <Button type="submit" variant="outline" aria-label="Search">
            <Search />
          </Button>
        </form>
        <Select
          value={currentFailureReason ?? "all"}
          onValueChange={(reason) => onFilter("reason", failureReasonFilterParam(reason))}
        >
          <SelectTrigger className="w-full" aria-label="Filter by reason">
            <SelectValue placeholder="All reasons" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All reasons ({allReasons.toLocaleString("en-US")})</SelectItem>
            {groupReasonCounts(reasonCounts, currentFailureReason).map((group) => (
              <SelectGroup key={group.label}>
                <SelectLabel>{group.label}</SelectLabel>
                {group.options.map(({ reason, label, count }) => (
                  <SelectItem key={reason} value={reason}>
                    {label} ({count.toLocaleString("en-US")})
                  </SelectItem>
                ))}
              </SelectGroup>
            ))}
          </SelectContent>
        </Select>
        {filtersActive ? (
          <Button variant="ghost" asChild>
            <Link href="/dashboard/quarantine">Clear filters</Link>
          </Button>
        ) : null}
      </div>
      <SourceRunFilter workflowRunId={currentWorkflowRunId} />
    </Card>
  );
}

function UnfinishedChecksNotice({ unopened }: { unopened: number }) {
  return (
    <Card role="note" className="gap-1 p-4 text-sm">
      <p className="font-medium">The check of these candidates could not finish</p>
      <p className="text-muted-foreground">
        That says nothing about the person, so there is nothing to decide yet. A new Network
        Snowball run can check them again. Open a candidate to see what to do first.
      </p>
      {unopened > 0 ? (
        <p className="text-muted-foreground">
          {countCandidates(unopened)} {unopened === 1 ? "was" : "were"} not opened at all. For
          several other profiles in a row, LinkedIn had answered that there is no such page, so
          Signals paused the checks of their run. A new run can check the rest.
        </p>
      ) : null}
    </Card>
  );
}

/** The lists of open people leave these out, so they say where they are. */
function KnownPeopleNotice({ count, href }: { count: number; href: string }) {
  return (
    <p role="note" className="text-sm text-muted-foreground">
      {count === 1 ? "1 person who was found is" : `${count.toLocaleString("en-US")} people who were found are`}{" "}
      already in your contacts, so there is nothing to decide.{" "}
      <Link href={href} className="text-primary hover:underline">
        Show {count === 1 ? "this person" : "these people"}
      </Link>
    </p>
  );
}

function QuarantineCandidateResults({
  candidates,
  uncheckedMatches,
  filterParams,
  filtersActive,
  isSelected,
  onSelect,
  onReview,
}: {
  candidates: QuarantineCandidateItem[];
  uncheckedMatches: number;
  filterParams: URLSearchParams;
  filtersActive: boolean;
  isSelected: (id: string) => boolean;
  onSelect: (candidate: QuarantineCandidateItem) => void;
  onReview: (candidate: QuarantineCandidateItem) => void;
}) {
  if (candidates.length > 0) {
    return (
      <div className="grid gap-4 lg:grid-cols-2">
        {candidates.map((candidate) => (
          <CandidateCard
            key={candidate.id}
            candidate={candidate}
            selected={isSelected(candidate.id)}
            onSelect={candidate.status === "promoted" ? undefined : onSelect}
            onReview={onReview}
          />
        ))}
      </div>
    );
  }
  if (uncheckedMatches > 0) {
    return (
      <EmptyState
        icon={CheckCircle2}
        mood="curious"
        title="Nothing awaits your decision"
        description={`${countCandidates(uncheckedMatches)}${filtersActive ? " with these filters" : ""} could not be checked and ${uncheckedMatches === 1 ? "needs" : "need"} another check.`}
        action={
          <Button asChild>
            <Link href={updateQuarantineFilterUrl(filterParams, "status", "unfinished")}>
              Show not checked
            </Link>
          </Button>
        }
      />
    );
  }
  return (
    <EmptyState
      icon={filtersActive ? Search : CheckCircle2}
      mood="curious"
      title={filtersActive ? "No candidates match these filters" : "Quarantine is clear"}
      description={filtersActive
        ? "Adjust or clear the filters to review other Snowball candidates."
        : "Failed Snowball identity gates will preserve their proposed person and company here for review."}
      action={filtersActive ? (
        <Button asChild><Link href="/dashboard/quarantine">Clear filters</Link></Button>
      ) : undefined}
    />
  );
}

/** Keyed by the filter: the selection lasts across pages, and never outlives the filter it was made in. */
function QuarantineQueue({
  candidates,
  total,
  page,
  pageSize,
  selectableTotal,
  uncheckedMatches,
  filterParams,
  filtersActive,
}: {
  candidates: QuarantineCandidateItem[];
  total: number;
  page: number;
  pageSize: number;
  selectableTotal: number;
  uncheckedMatches: number;
  filterParams: URLSearchParams;
  filtersActive: boolean;
}) {
  const [reviewed, setReviewed] = useState<QuarantineCandidateItem | null>(null);
  const bulk = useQuarantineBulk(filterParams);
  return (
    <>
      <QuarantineBulkBar bulk={bulk} selectableTotal={selectableTotal} />

      <QuarantineCandidateResults
        candidates={candidates}
        uncheckedMatches={uncheckedMatches}
        filterParams={filterParams}
        filtersActive={filtersActive}
        isSelected={(id) => bulk.state.rows.has(id)}
        onSelect={(candidate) => bulk.dispatch({ type: "toggle", candidate })}
        onReview={setReviewed}
      />

      <PaginationControls
        page={page}
        pageSize={pageSize}
        total={total}
        createPageUrl={(nextPage) => quarantinePageUrl(filterParams, nextPage)}
      />

      <CandidateReviewDialog
        key={reviewed?.id ?? "none"}
        candidate={reviewed}
        open={reviewed !== null}
        onOpenChange={(open) => {
          if (!open) setReviewed(null);
        }}
      />
    </>
  );
}

export function QuarantinePageClient({
  candidates,
  total,
  page,
  pageSize,
  stats,
  selectableTotal,
  reasonCounts,
  uncheckedMatches,
  knownMatches,
  currentStatus,
  currentSearch,
  currentFailureReason,
  currentWorkflowRunId,
}: {
  candidates: QuarantineCandidateItem[];
  total: number;
  page: number;
  pageSize: number;
  stats: QuarantinePageStats;
  selectableTotal: number;
  reasonCounts: SnowballCandidateReasonCount[];
  /** With an empty list for decisions: how many under "Not checked" match the same filters. */
  uncheckedMatches: number;
  /** How many people in contacts match the same filters. */
  knownMatches: number;
  currentStatus: QuarantineStatusFilter;
  currentSearch?: string;
  currentFailureReason?: string;
  currentWorkflowRunId?: string;
}) {
  const router = useRouter();
  const filterState = useMemo(() => ({
    status: currentStatus,
    search: currentSearch,
    failureReason: currentFailureReason,
    workflowRunId: currentWorkflowRunId,
  }), [currentFailureReason, currentSearch, currentStatus, currentWorkflowRunId]);
  const filterParams = useMemo(() => buildQuarantineFilterParams(filterState), [filterState]);

  const updateFilter = useCallback((key: string, value?: string) => {
    router.push(updateQuarantineFilterUrl(filterParams, key, value));
  }, [filterParams, router]);
  const filtersActive = quarantineFiltersActive(filterState);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Candidate quarantine"
        description="Review Snowball discoveries that remain isolated from canonical contacts and companies until their LinkedIn identity is verified."
        actions={<AwaitingCountBadge count={awaitingCount(stats)} />}
      />

      <QuarantineFiltersCard
        currentStatus={currentStatus}
        currentSearch={currentSearch}
        currentFailureReason={currentFailureReason}
        currentWorkflowRunId={currentWorkflowRunId}
        reasonCounts={reasonCounts}
        stats={stats}
        filtersActive={filtersActive}
        onFilter={updateFilter}
      />

      {currentStatus === "unfinished" && total > 0 ? (
        <UnfinishedChecksNotice
          unopened={reasonCounts.find(({ reason }) => reason === "check_paused")?.count ?? 0}
        />
      ) : null}

      {knownMatches > 0 && (currentStatus === "identity_unverified" || currentStatus === "unfinished") ? (
        <KnownPeopleNotice count={knownMatches} href={updateQuarantineFilterUrl(filterParams, "status", "known")} />
      ) : null}

      <QuarantineQueue
        key={filterParams.toString()}
        candidates={candidates}
        total={total}
        page={page}
        pageSize={pageSize}
        selectableTotal={selectableTotal}
        uncheckedMatches={uncheckedMatches}
        filterParams={filterParams}
        filtersActive={filtersActive}
      />
    </div>
  );
}
