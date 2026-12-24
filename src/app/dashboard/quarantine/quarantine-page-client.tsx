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
import { QuarantineBulkBar } from "./quarantine-bulk-bar";
import {
  buildQuarantineFilterParams,
  failureReasonLabel,
  failureReasonFilterParam,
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
  stat?: keyof QuarantinePageStats;
}> = [
  { value: "identity_unverified", label: "Awaiting", stat: "identity_unverified" },
  { value: "promoted", label: "Promoted", stat: "promoted" },
  { value: "dismissed", label: "Dismissed", stat: "dismissed" },
  { value: "all", label: "All" },
];

function CandidateStatusBadge({ status }: { status: QuarantineCandidateItem["status"] }) {
  if (status === "promoted") return <Badge variant="success">Promoted</Badge>;
  if (status === "dismissed") return <Badge variant="neutral">Dismissed</Badge>;
  return <Badge variant="warning">Needs verification</Badge>;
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
            <CandidateStatusBadge status={candidate.status} />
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
  const total = stats.identity_unverified + stats.promoted + stats.dismissed;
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
            {filter.stat ? stats[filter.stat] : total}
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

function QuarantineCandidateResults({
  candidates,
  filtersActive,
  isSelected,
  onSelect,
  onReview,
}: {
  candidates: QuarantineCandidateItem[];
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
  filterParams,
  filtersActive,
}: {
  candidates: QuarantineCandidateItem[];
  total: number;
  page: number;
  pageSize: number;
  selectableTotal: number;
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
        actions={<AwaitingCountBadge count={stats.identity_unverified} />}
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

      <QuarantineQueue
        key={filterParams.toString()}
        candidates={candidates}
        total={total}
        page={page}
        pageSize={pageSize}
        selectableTotal={selectableTotal}
        filterParams={filterParams}
        filtersActive={filtersActive}
      />
    </div>
  );
}
