"use client";

import {
  useState,
  useCallback,
  Suspense,
  useMemo,
  useEffect,
  type KeyboardEvent,
} from "react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  ExternalLink,
  FileText,
  Loader2,
  MessageSquare,
  Pencil,
  PenSquare,
  RotateCcw,
  X,
} from "lucide-react";
import { ComposeDialog } from "@/components/compose-dialog";
import { ContentStatusBadge } from "@/components/content-status-badge";
import { EmptyState } from "@/components/empty-state";
import { EngagementMetrics, NotRead } from "@/components/engagement-metrics";
import { FeedbackBanner } from "@/components/feedback-banner";
import { PageHeader } from "@/components/page-header";
import { PaginationControls } from "@/components/pagination-controls";
import { PlatformBadge } from "@/components/platform-badge";
import { RowActionsMenu, type RowAction } from "@/components/row-actions-menu";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { usePublishJobs, type PublishJobSummary } from "@/hooks/use-publish-jobs";
import type { ContentItemWithPost } from "@/lib/db/types";
import {
  MAY_BE_OUT, markFailedErrorMessage, recordedElsewhereMessage, RETRY_UNANSWERED, retryErrorMessage,
} from "@/lib/publish/client-errors";
import { PLATFORM_SHORT_LABELS } from "@/lib/platforms/capabilities";
import {
  getEngagementMetrics,
  getPlatformLabel,
  resolveContentPlatform,
  resolveContentPostUrl,
  resolveEngagementSnapshot,
} from "@/lib/platforms/content-platform";
import { shownStatus } from "@/lib/publish/job-state";
import type { PublishJobTarget } from "@/lib/publish/types";
import { cn } from "@/lib/utils";
import {
  getContentOriginView,
  hasNonDefaultContentFilters,
  resetContentListParams,
  shouldActivateContentRow,
  updateContentListParams,
} from "./content-list-utils";
import {
  getContentRowActionKinds,
  getOpenPlatformLabel,
  isFromWritingWorkflow,
  isMoreThanText,
  type ContentRowActionKind,
} from "./content-row-actions";

const originFilters = [
  { value: "all", label: "All" },
  { value: "authored", label: "Posts" },
  { value: "received", label: "Inbound" },
  { value: "drafts", label: "Drafts" },
];

const platformFilters = [
  { value: "all", label: "All Platforms" },
  { value: "x", label: "X" },
  { value: "linkedin", label: "LinkedIn" },
  { value: "gmail", label: "Gmail" },
];

const contentTypeLabels: Record<string, string> = {
  post: "Post",
  article: "Article",
  thread: "Thread",
  reply: "Reply",
  image: "Image",
  video: "Video",
  email: "Email",
  dm: "DM",
  newsletter: "Newsletter",
};

interface ContentListClientProps {
  content: ContentItemWithPost[];
  total: number;
  page: number;
  pageSize: number;
  currentType?: string;
  currentOrigin?: string;
  currentStatus?: string;
  currentPlatform?: string;
}

type SentBanner = {
  jobId: string;
  threadPath: string | null;
};

function toContentUrl(params: URLSearchParams): string {
  const query = params.toString();
  return query ? `/dashboard/content?${query}` : "/dashboard/content";
}

function formatDate(unix: number | null | undefined): string {
  if (!unix) return "—";
  return new Date(unix * 1000).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function truncate(text: string | null | undefined, length: number): string {
  if (!text) return "—";
  return text.length > length ? `${text.slice(0, length)}...` : text;
}

function renderEngagement(item: ContentItemWithPost) {
  const snapshot = resolveEngagementSnapshot(item);
  const platform = item.postPlatform ?? resolveContentPlatform(item);
  const metrics = getEngagementMetrics(platform, snapshot);
  if (metrics.length === 0) {
    return <span className="text-xs text-muted-foreground">—</span>;
  }

  return (
    <div className="space-y-1 text-xs text-muted-foreground">
      {/* With several posts, these are the numbers of one of them. */}
      {item.postPlatform && <p>{getPlatformLabel(item.postPlatform)}</p>}
      {metrics.every(({ value }) => value === null)
        ? <NotRead />
        : <EngagementMetrics snapshot={snapshot} platform={platform} />}
    </div>
  );
}

function TargetStatusBadge({ target }: { target: PublishJobTarget }) {
  const label = PLATFORM_SHORT_LABELS[target.platform] ?? target.platform;
  const detail = target.error || target.platformUrl || target.status;
  if (target.status === "publishing") {
    return <Badge variant="info" title={detail} aria-label={`${label}: ${detail}`}><Loader2 className="animate-spin motion-reduce:animate-none" />{label}</Badge>;
  }
  if (target.status === "published") {
    return <Badge variant="success" title={detail} aria-label={`${label}: ${detail}`}><CheckCircle2 />{label}</Badge>;
  }
  if (target.status === "failed") {
    return <Badge variant="danger" title={detail} aria-label={`${label}: ${detail}`}><AlertCircle />{label}</Badge>;
  }
  return <Badge variant="neutral" title={detail} aria-label={`${label}: ${detail}`}><Clock />{label}</Badge>;
}

/** The address of the post that is recorded for a profile of this job, on this attempt or on another one. */
function recordedPostOf(item: ContentItemWithPost, job: PublishJobSummary | null | undefined): string | null {
  for (const { platform, platformUrl, alreadyPublished } of job?.targets ?? []) {
    const url = alreadyPublished?.platformUrl ?? platformUrl;
    if (url) return resolveContentPostUrl(platform, { platformUrl: url });
  }
  return resolveContentPostUrl(resolveContentPlatform(item), item.post);
}

/**
 * Whether a post is recorded for the last job, although the post isn't shown as published. Its text was changed since,
 * or another attempt was reported. Retry would always be refused.
 */
function isRecorded(item: ContentItemWithPost, job: PublishJobSummary | null | undefined): boolean {
  if (!job || !["failed", "completed", "partial"].includes(job.status)) return false;
  if (job.status === "failed" && !job.publishedEverywhere) return false;
  const isEndedBySignals = job.status === "failed" && job.targets?.some(({ alreadyPublished }) => alreadyPublished);
  return Boolean(isEndedBySignals) || (item.status === "failed" && !isFromWritingWorkflow(item.platformData));
}

function ContentListInner({
  content,
  total,
  page,
  pageSize,
  currentOrigin,
  currentStatus,
  currentPlatform,
}: ContentListClientProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [expandedItems, setExpandedItems] = useState<Set<string>>(new Set());
  const [composeOpen, setComposeOpen] = useState(false);
  const [composeDraftId, setComposeDraftId] = useState<string | null>(null);
  const [sentBanner, setSentBanner] = useState<SentBanner | null>(null);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [retryProblem, setRetryProblem] = useState<{ itemId: string; jobId: string; message: string } | null>(null);
  const [markProblem, setMarkProblem] = useState<{ itemId: string; jobId?: string; message: string } | null>(null);

  const contentIds = useMemo(() => content.map((item) => item.id), [content]);
  const { jobsByItemId, fetchJobs, checkTerminalTransitions } = usePublishJobs(contentIds);
  const activeOrigin = getContentOriginView(currentOrigin, currentStatus);
  const filtersActive = hasNonDefaultContentFilters(currentOrigin, currentStatus, currentPlatform);

  useEffect(() => {
    checkTerminalTransitions(() => router.refresh());
  }, [checkTerminalTransitions, router, jobsByItemId]);

  const threadCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of content) {
      if (item.threadId) counts.set(item.threadId, (counts.get(item.threadId) ?? 0) + 1);
    }
    return counts;
  }, [content]);

  const updateParams = useCallback(
    (key: "origin" | "platform", value: string) => {
      router.push(toContentUrl(updateContentListParams(searchParams, key, value)));
    },
    [router, searchParams]
  );

  const resetFilters = useCallback(() => {
    router.push(toContentUrl(resetContentListParams(searchParams)));
  }, [router, searchParams]);

  const createPageUrl = useCallback(
    (nextPage: number) => {
      const params = new URLSearchParams(searchParams.toString());
      if (nextPage > 1) params.set("page", String(nextPage));
      else params.delete("page");
      return toContentUrl(params);
    },
    [searchParams]
  );

  async function openThread(jobId: string) {
    setActionLoading(`open-${jobId}`);
    try {
      const response = await fetch(`/api/content/publish-jobs/${jobId}/open-thread`, {
        method: "POST",
      });
      if (!response.ok) return;
      const data = await response.json();
      if (data.threadPath) setSentBanner({ jobId, threadPath: data.threadPath });
    } finally {
      setActionLoading(null);
    }
  }

  async function retryPublish(itemId: string) {
    const job = jobsByItemId[itemId];
    if (!job) return;
    setActionLoading(`retry-${itemId}`);
    setRetryProblem(null);
    setMarkProblem(null);
    try {
      const response = await fetch(`/api/content/publish-jobs/${job.id}/retry`, { method: "POST" });
      const data = response.ok ? await response.json() : await response.json().catch(() => ({}));
      if (response.ok && data.success) {
        const threadPath = data.rtxWorkspaceSlug && data.rtxThreadSlug
          ? `/workspace/${data.rtxWorkspaceSlug}/t/${data.rtxThreadSlug}`
          : null;
        setSentBanner({ jobId: data.jobId, threadPath });
      }
      const latest = (await fetchJobs())?.get(itemId) ?? job;
      if (!response.ok || !data.success) {
        setRetryProblem({ itemId, jobId: latest.id, message: retryErrorMessage(data) });
      }
      router.refresh();
    } catch {
      setRetryProblem({ itemId, jobId: job.id, message: RETRY_UNANSWERED });
    } finally {
      setActionLoading(null);
    }
  }

  async function markJobFailed(itemId: string, jobId: string) {
    setActionLoading(`fail-${itemId}`);
    setRetryProblem(null);
    setMarkProblem(null);
    const lastJobId = jobsByItemId[itemId]?.id;
    try {
      const response = await fetch(`/api/content/publish-jobs/${jobId}/fail`, { method: "POST" });
      if (!response.ok) {
        const { errorCode } = await response.json().catch(() => ({}));
        setMarkProblem({ itemId, jobId: lastJobId, message: markFailedErrorMessage(errorCode) });
      }
      await fetchJobs();
      router.refresh();
    } catch {
      setMarkProblem({ itemId, jobId: lastJobId, message: markFailedErrorMessage(null) });
    } finally {
      setActionLoading(null);
    }
  }

  function rowActions(item: ContentItemWithPost): RowAction[] {
    const job = jobsByItemId[item.id];
    const loading = Boolean(
      actionLoading?.includes(item.id) || (job?.id && actionLoading?.includes(job.id))
    );
    const platform = resolveContentPlatform(item);
    const platformLabel = platform
      ? PLATFORM_SHORT_LABELS[platform as keyof typeof PLATFORM_SHORT_LABELS] ?? platform
      : null;
    const publishedTarget = job?.targets?.find((target) => target.status === "published");
    const platformUrl =
      resolveContentPostUrl(platform, item.post) ??
      resolveContentPostUrl(publishedTarget?.platform ?? platform, publishedTarget) ??
      resolveContentPostUrl(platform, item);
    const actionDefinitions: Record<ContentRowActionKind, RowAction> = {
      edit: {
        label: "Edit",
        icon: Pencil,
        // Until the jobs are read, nobody knows whether the editor has all of this draft.
        disabled: loading || job === undefined,
        onSelect: () => {
          setComposeDraftId(item.id);
          setComposeOpen(true);
        },
      },
      retry: {
        label: "Retry",
        icon: RotateCcw,
        disabled: loading,
        onSelect: () => void retryPublish(item.id),
      },
      "open-thread": {
        label: "Open thread",
        icon: MessageSquare,
        disabled: loading,
        onSelect: () => {
          if (job?.id) void openThread(job.id);
        },
      },
      "open-platform": {
        label: getOpenPlatformLabel(platformLabel),
        icon: ExternalLink,
        onSelect: () => {
          if (platformUrl) {
            window.open(platformUrl, "_blank", "noopener,noreferrer");
          }
        },
      },
      "mark-failed": {
        label: "Mark failed",
        icon: AlertCircle,
        destructive: true,
        disabled: loading,
        onSelect: () => {
          if (job?.stalledJobId) void markJobFailed(item.id, job.stalledJobId);
        },
      },
    };

    return getContentRowActionKinds({
      status: shownStatus(item.status, job?.targets),
      hasRetryPayload: Boolean(job?.payload),
      hasThread: Boolean(job?.rtxThreadSlug && job.id),
      hasPlatformUrl: Boolean(platformUrl),
      hasStalledJob: Boolean(job?.stalledJobId),
      isRecorded: isRecorded(item, job),
      editorLosesPart: (job?.status === "failed" || item.status === "failed") && isMoreThanText(job?.payload),
      fromWritingWorkflow: isFromWritingWorkflow(item.platformData),
    }).map((kind) => actionDefinitions[kind]);
  }

  /** Why Retry isn't offered on a post, and what to do instead. */
  function noteOf(item: ContentItemWithPost): string | null {
    const job = jobsByItemId[item.id];
    if (isRecorded(item, job) && (item.status === "failed" || item.status === "approved")) {
      return recordedElsewhereMessage({
        // A failed post whose last job is published was changed since.
        isOther: job?.status !== "failed" || job.publishedAsOther,
        isForEditor: item.status === "failed" && !isFromWritingWorkflow(item.platformData) && !isMoreThanText(job?.payload),
      });
    }
    if (!job?.payload || !isFromWritingWorkflow(item.platformData)) return null;
    const status = shownStatus(item.status, job.targets);
    if (status === "unconfirmed") return retryErrorMessage({ errorCode: "repost_may_be_out" });
    if (status !== "failed") return null;
    if (job.publishedEverywhere) return retryErrorMessage({ errorCode: "retry_published" });
    const advice = retryErrorMessage({ errorCode: "writing_artifact_stale" });
    // Agents report a click without proof as "verify_uncertain" or "unknown", and a job that hung is a "timeout".
    // The one quote of this workflow is the LinkedIn repost: when that may be out after a real run, it is
    // "unconfirmed".
    const unsure = job.payload.kind !== "quote"
      && job.targets?.some(({ errorCode }) => ["verify_uncertain", "unknown", "timeout"].includes(errorCode ?? ""));
    return unsure ? `${MAY_BE_OUT} ${advice}` : advice;
  }

  function navigateToItem(itemId: string) {
    router.push(`/dashboard/content/${itemId}`);
  }

  function handleRowKeyDown(event: KeyboardEvent<HTMLTableRowElement>, itemId: string) {
    if (shouldActivateContentRow(event.key, event.target === event.currentTarget)) {
      event.preventDefault();
      navigateToItem(itemId);
    }
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Content"
        description="Browse and manage content across platforms."
        actions={(
          <Button
            size="sm"
            onClick={() => {
              setComposeDraftId(null);
              setComposeOpen(true);
            }}
          >
            <PenSquare />
            Compose
          </Button>
        )}
      />

      {sentBanner && (
        <FeedbackBanner
          tone="info"
          onDismiss={() => setSentBanner(null)}
          action={sentBanner.threadPath ? (
            <Button size="xs" variant="secondary" onClick={() => void openThread(sentBanner.jobId)}>
              Open thread
            </Button>
          ) : undefined}
        >
          Sent to agent — open the thread to follow progress.
        </FeedbackBanner>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Tabs value={activeOrigin} onValueChange={(value) => updateParams("origin", value)}>
          <TabsList>
            {originFilters.map((filter) => (
              <TabsTrigger key={filter.value} value={filter.value}>{filter.label}</TabsTrigger>
            ))}
          </TabsList>
          {originFilters.map((filter) => (
            <TabsContent key={filter.value} value={filter.value} forceMount className="sr-only">
              {filter.label} content view
            </TabsContent>
          ))}
        </Tabs>

        <Tabs value={currentPlatform ?? "all"} onValueChange={(value) => updateParams("platform", value)}>
          <TabsList>
            {platformFilters.map((filter) => (
              <TabsTrigger key={filter.value} value={filter.value}>{filter.label}</TabsTrigger>
            ))}
          </TabsList>
          {platformFilters.map((filter) => (
            <TabsContent key={filter.value} value={filter.value} forceMount className="sr-only">
              {filter.label} filter applied
            </TabsContent>
          ))}
        </Tabs>

        {filtersActive && (
          <Button variant="ghost" size="xs" onClick={resetFilters}>
            <X />
            Reset
          </Button>
        )}
      </div>

      {content.length === 0 ? (
        <Card className="border-border/50">
          <EmptyState
            icon={FileText}
            mood="curious"
            title="No content yet"
            description="Create new content with Compose, or sync posts from Automation."
            action={(
              <Button
                size="sm"
                onClick={() => {
                  setComposeDraftId(null);
                  setComposeOpen(true);
                }}
              >
                <PenSquare />
                Compose
              </Button>
            )}
          />
        </Card>
      ) : (
        <div className="overflow-hidden rounded-lg border">
          <Table className="table-fixed">
            <TableHeader>
              <TableRow>
                <TableHead>Content</TableHead>
                <TableHead className="w-20 sm:w-32">Status</TableHead>
                <TableHead className="hidden w-40 md:table-cell">Engagement</TableHead>
                <TableHead className="hidden w-28 sm:table-cell">Date</TableHead>
                <TableHead className="w-16"><span className="sr-only">Actions</span></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {content.map((item) => {
                const job = jobsByItemId[item.id];
                const threadCount = item.threadId ? threadCounts.get(item.threadId) ?? 0 : 0;
                const actions = rowActions(item);
                const note = noteOf(item);
                const recorded = note && (job?.publishedEverywhere || isRecorded(item, job)) ? recordedPostOf(item, job) : null;
                // A message ends with the next attempt. One of Retry also ends when the post can't be sent again, and one
                // of Mark failed when it is published.
                const problem =
                  retryProblem?.itemId === item.id && retryProblem.jobId === job?.id && actions.some(({ label }) => label === "Retry")
                    ? retryProblem.message
                    : markProblem?.itemId === item.id && markProblem.jobId === job?.id && item.status !== "published" ? markProblem.message : null;
                return (
                  <TableRow
                    key={item.id}
                    role="link"
                    tabIndex={0}
                    className={cn(
                      "cursor-pointer hover:bg-accent/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                      job?.stale && "bg-warning/5"
                    )}
                    onClick={() => navigateToItem(item.id)}
                    onKeyDown={(event) => handleRowKeyDown(event, item.id)}
                  >
                    <TableCell className="max-w-0 overflow-hidden py-3 align-top whitespace-normal">
                      <div className="space-y-1.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <PlatformBadge platform={resolveContentPlatform(item)} />
                          <span className="text-xs text-muted-foreground">
                            {contentTypeLabels[item.contentType] ?? item.contentType}
                          </span>
                          {activeOrigin === "all" && item.origin && (
                            <Badge variant="neutral" className="capitalize">{item.origin}</Badge>
                          )}
                          {threadCount > 1 && <Badge variant="neutral">Thread ({threadCount})</Badge>}
                        </div>
                        {item.title && <p className="truncate text-sm font-medium">{item.title}</p>}
                        <div className="text-sm text-muted-foreground break-words">
                          <p className={expandedItems.has(item.id) ? "whitespace-pre-wrap" : undefined}>
                            {expandedItems.has(item.id) ? (item.body ?? "—") : truncate(item.body, 120)}
                          </p>
                          {item.body && item.body.length > 120 && (
                            <button
                              type="button"
                              className="mt-1 inline-flex items-center gap-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
                              onClick={(event) => {
                                event.stopPropagation();
                                setExpandedItems((previous) => {
                                  const next = new Set(previous);
                                  if (next.has(item.id)) next.delete(item.id);
                                  else next.add(item.id);
                                  return next;
                                });
                              }}
                            >
                              {expandedItems.has(item.id) ? <ChevronUp className="size-3" /> : <ChevronDown className="size-3" />}
                              {expandedItems.has(item.id) ? "Show less" : "Show more"}
                            </button>
                          )}
                        </div>
                        {problem && <p role="alert" className="text-sm break-words text-danger">{problem}</p>}
                        {note && (
                          <p className="text-sm break-words text-muted-foreground">
                            {note}
                            {recorded && (
                              <>
                                {" "}
                                <a
                                  href={recorded}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="underline underline-offset-2 hover:text-foreground"
                                  onClick={(event) => event.stopPropagation()}
                                >
                                  Open the published post
                                </a>
                              </>
                            )}
                          </p>
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="align-top whitespace-normal">
                      <div className="space-y-1.5">
                        <ContentStatusBadge status={shownStatus(item.status, job?.targets)} activeView={activeOrigin} stale={job?.stale} />
                        {job?.targets && job.targets.length > 1 ? (
                          <div className="flex flex-wrap gap-1">
                            {job.targets.map((target) => <TargetStatusBadge key={`${target.platform}-${target.targetId ?? "default"}`} target={target} />)}
                          </div>
                        ) : null}
                      </div>
                    </TableCell>
                    <TableCell className="hidden align-top md:table-cell">{renderEngagement(item)}</TableCell>
                    <TableCell className="hidden align-top text-xs text-muted-foreground sm:table-cell">
                      {formatDate(item.post?.publishedAt ?? item.createdAt)}
                    </TableCell>
                    <TableCell className="align-top text-right">
                      <RowActionsMenu actions={actions} />
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}

      <PaginationControls
        page={page}
        pageSize={pageSize}
        total={total}
        createPageUrl={createPageUrl}
      />

      <ComposeDialog
        open={composeOpen}
        onOpenChange={setComposeOpen}
        draftId={composeDraftId}
        onSuccess={() => router.refresh()}
        onSentToAgent={(info) => {
          setSentBanner(info);
          router.refresh();
        }}
      />
    </div>
  );
}

export function ContentListClient(props: ContentListClientProps) {
  return (
    <Suspense>
      <ContentListInner {...props} />
    </Suspense>
  );
}
