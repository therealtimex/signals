"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Card } from "@/components/ui/card";
import { isWaitingRun } from "@/lib/rtx/waiting-run-record";
import { Badge } from "@/components/ui/badge";
import {
  CheckCircle,
  XCircle,
  Clock,
  Loader2,
  Pause,
  Ban,
  Cpu,
  Coins,
  Bot,
} from "lucide-react";
import Link from "next/link";
import { formatWorkflowError } from "@/lib/workflows/format-error";
import {
  navigationContextFor,
  type RunNavigationDenial,
} from "@/lib/browser/navigation-blocked";
import { WorkflowDetailSteps } from "./workflow-detail-steps";
import { BlockedWebsiteCallouts } from "@/components/blocked-website-callout";
import { WaitingRunCard } from "./waiting-run-card";
import { AgentRunCancelCard } from "./agent-run-cancel-card";
import { ContinueRunCard } from "./continue-run-card";
import { PipelineRunCard } from "./pipeline-run-card";
import { parsePipelineRunContext } from "./pipeline-run-context";
import { PruneResults } from "./prune-results";
import { WorkflowRunEmailSection } from "./workflow-run-email";
import { WorkflowRunXOnlySection } from "./workflow-run-x-only";
import { WorkflowRunSummarySection } from "./workflow-run-summary";
import { WorkflowRunSubjectsPanel } from "@/components/workflow-run-subjects-panel";
import { useWorkflowPolling } from "@/hooks/use-workflow-polling";
import type { WorkflowRunWithSteps } from "@/lib/db/types";
import type { WorkflowRunSubject } from "@/lib/workflows/workflow-run-subjects-shared";
import { workflowSubjectLookup } from "@/lib/workflows/workflow-run-subjects-shared";
import type { WorkflowRunProposalSummary } from "@/lib/writing/workflow-run-proposals";
import { WorkflowRunProposalsPanel } from "./workflow-run-proposals";
import { WorkflowRunAgentThreadButton } from "./workflow-run-agent-thread-button";
import type { WorkflowRunAgentThread } from "@/lib/workflows/workflow-run-agent-thread";
import type { Continuation } from "@/lib/workflows/continuation";
import { getWorkflowOutcomeMetrics } from "@/lib/workflows/snowball-outcome";
import { nurtureNextStepsStamp } from "@/lib/workflows/nurture-next-step";

const NO_NAVIGATION_DENIALS: RunNavigationDenial[] = [];

function parseSerializedIssueList(value: string | null): string[] {
  try {
    const parsed = JSON.parse(value ?? "[]");
    return Array.isArray(parsed)
      ? [...new Set(parsed.filter((item): item is string => typeof item === "string"))]
      : [];
  } catch {
    return [];
  }
}

function parseSnowballAuditViolations(result: string | null): string[] {
  try {
    const parsed = JSON.parse(result ?? "{}");
    const violations = parsed?.identityEvidenceAudit?.violations;
    return Array.isArray(violations)
      ? [...new Set(violations.filter((item): item is string => typeof item === "string"))]
      : [];
  } catch {
    return [];
  }
}

function WorkflowIssueSection({
  title,
  issues,
  navigationDenials,
}: {
  title: string;
  issues: string[];
  navigationDenials?: RunNavigationDenial[];
}) {
  if (issues.length === 0) return null;

  return (
    <section className="space-y-3">
      <h2 className="text-sm font-medium text-destructive">{title}</h2>
      <Card className="p-4 space-y-2">
        {issues.map((issue) => {
          const friendly = formatWorkflowError(issue, navigationContextFor(issue, navigationDenials));
          return (
            <div key={issue} className="space-y-0.5" title={issue}>
              <p className="text-xs text-destructive font-medium break-words">
                {friendly.title}
              </p>
              {friendly.detail && (
                <p className="text-xs text-muted-foreground break-words">{friendly.detail}</p>
              )}
            </div>
          );
        })}
      </Card>
    </section>
  );
}

const STATUS_CONFIG: Record<
  string,
  { label: string; variant: "default" | "secondary" | "destructive" | "outline"; icon: typeof CheckCircle }
> = {
  pending: { label: "Pending", variant: "secondary", icon: Clock },
  running: { label: "Running", variant: "default", icon: Loader2 },
  paused: { label: "Paused", variant: "outline", icon: Pause },
  completed: { label: "Completed", variant: "secondary", icon: CheckCircle },
  failed: { label: "Failed", variant: "destructive", icon: XCircle },
  cancelled: { label: "Cancelled", variant: "outline", icon: Ban },
};

function formatDuration(startedAt: number | null, completedAt: number | null): string {
  if (!startedAt) return "-";
  const end = completedAt ?? Math.floor(Date.now() / 1000);
  const seconds = end - startedAt;
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

function StatCard({
  label,
  value,
  total,
  color,
}: {
  label: string;
  value: number;
  total?: number | null;
  color?: string;
}) {
  return (
    <Card className="p-3 text-center">
      <p className="text-2xl font-semibold tabular-nums">
        <span className={color}>{value}</span>
        {total != null && total > 0 && (
          <span className="text-sm text-muted-foreground">/{total}</span>
        )}
      </p>
      <p className="text-xs text-muted-foreground">{label}</p>
    </Card>
  );
}

export function WorkflowRunLive({
  initialRun,
  initialAgentThread,
  subjects = [],
  contactsCreated = 0,
  orgsCreated = 0,
  initialProposalSummary = null,
  initialNavigationDenials = NO_NAVIGATION_DENIALS,
  initialContinuation = null,
  nextSteps = null,
  nextStepsStamp = null,
  privateEntries,
  sharedEntries,
}: {
  initialRun: WorkflowRunWithSteps;
  initialAgentThread: WorkflowRunAgentThread;
  subjects?: WorkflowRunSubject[];
  contactsCreated?: number;
  orgsCreated?: number;
  initialProposalSummary?: WorkflowRunProposalSummary | null;
  initialNavigationDenials?: RunNavigationDenial[];
  initialContinuation?: Continuation | null;
  /** The next-step decisions of a nurture run (#550), rendered on the server. */
  nextSteps?: ReactNode;
  /** What `nextSteps` was rendered from; null for a run without next steps. */
  nextStepsStamp?: string | null;
  /** By contact id: a recent private entry, for the person who approves. */
  privateEntries?: Record<string, string>;
  /** The same for a shared entry that the decision doesn't know. */
  sharedEntries?: Record<string, string>;
}) {
  const { data, isPolling } = useWorkflowPolling(initialRun.id, initialRun.status);
  const [proposalSummary, setProposalSummary] = useState(initialProposalSummary);

  // Use polled data when available, fall back to server-rendered initial data
  const run = data?.run ?? initialRun;
  const steps = data?.steps ?? initialRun.steps;
  const agentThread = data?.agentThread ?? initialAgentThread;
  const navigationDenials = data?.navigationDenials ?? initialNavigationDenials;
  const subjectById = workflowSubjectLookup(subjects);

  const statusConfig = isWaitingRun(run)
    ? { ...STATUS_CONFIG.pending, label: "Waiting" }
    : STATUS_CONFIG[run.status] ?? STATUS_CONFIG.pending;
  const StatusIcon = statusConfig.icon;
  const isAgent = run.workflowType === "agent";
  const totalTokens = run.inputTokens + run.outputTokens;
  const pipelineCtx = parsePipelineRunContext(run);
  const outcome = getWorkflowOutcomeMetrics(run);
  const auditViolations = outcome.isSnowball
    ? parseSnowballAuditViolations(run.result)
    : [];
  const auditViolationSet = new Set(auditViolations);
  const workflowErrors = parseSerializedIssueList(run.errors).filter(
    (error) => !auditViolationSet.has(error),
  );
  const polledProposalSummary = data?.proposalSummary;
  useEffect(() => {
    if (polledProposalSummary !== undefined) setProposalSummary(polledProposalSummary);
  }, [polledProposalSummary]);
  // The decisions are rendered on the server, and polling brings only their stored part. When it
  // brings something new, the page renders again, once per change.
  const router = useRouter();
  const shownStamp = useRef(nextStepsStamp);
  const polledStamp = nextStepsStamp !== null && data
    ? nurtureNextStepsStamp({
        result: data.run.result,
        drafts: data.proposalSummary?.total ?? 0,
        finished: data.isComplete,
      })
    : null;
  useEffect(() => {
    if (polledStamp === null || polledStamp === shownStamp.current) return;
    shownStamp.current = polledStamp;
    router.refresh();
  }, [polledStamp, router]);
  const updateProposalSummary = useCallback((summary: WorkflowRunProposalSummary) => {
    setProposalSummary(summary);
  }, []);

  return (
    <>
      {/* Status badge with live indicator */}
      <div className="flex items-center gap-2 -mt-4 justify-end">
        {isPolling && (
          <span className="flex items-center gap-1.5 text-xs text-live">
            <span className="relative flex h-2 w-2">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-live opacity-75" />
              <span className="relative inline-flex rounded-full h-2 w-2 bg-live" />
            </span>
            Live
          </span>
        )}
        <WorkflowRunAgentThreadButton
          runId={run.id}
          runStatus={run.status}
          agentThread={agentThread}
        />
        <Badge
          variant={statusConfig.variant}
          className="text-xs px-2 py-0.5"
          data-testid="workflow-run-status"
          data-pending-review={proposalSummary?.pendingReview ?? 0}
        >
          {run.status === "running" ? (
            <Loader2 className="mr-1 h-3 w-3 animate-spin" />
          ) : (
            <StatusIcon className="mr-1 h-3 w-3" />
          )}
          {statusConfig.label}
          {proposalSummary && proposalSummary.pendingReview > 0
            ? ` · ${proposalSummary.pendingReview} awaiting review`
            : ""}
        </Badge>
      </div>

      <WaitingRunCard run={run} />
      <AgentRunCancelCard run={run} steps={steps} draftsWaiting={proposalSummary?.pendingReview ?? 0} />
      <ContinueRunCard runId={run.id} continuation={data?.continuation ?? initialContinuation} />
      <BlockedWebsiteCallouts denials={navigationDenials} />

      {pipelineCtx && (
        <PipelineRunCard runId={run.id} status={run.status} context={pipelineCtx} />
      )}

      {/* Summary cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <StatCard label="Processed" value={run.processedItems} total={run.totalItems} />
        <StatCard label={outcome.successLabel} value={outcome.successValue} color="text-success" />
        <StatCard label="Skipped" value={run.skippedItems} color="text-muted-foreground" />
        <StatCard label={outcome.errorLabel} value={outcome.errorValue} color="text-destructive" />
      </div>

      {/* Agent-specific cards */}
      {isAgent && (
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
          {run.model && (
            <Card className="p-3 flex items-center gap-3">
              <div className="rounded bg-muted p-2">
                <Cpu className="h-4 w-4 text-muted-foreground" />
              </div>
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground">Model</p>
                <p className="text-sm font-medium font-mono truncate">{run.model}</p>
              </div>
            </Card>
          )}
          <Card className="p-3 flex items-center gap-3">
            <div className="rounded bg-muted p-2">
              <Bot className="h-4 w-4 text-muted-foreground" />
            </div>
            <div className="min-w-0">
              <p className="text-xs text-muted-foreground">Tokens</p>
              <p className="text-sm font-medium tabular-nums">
                {totalTokens.toLocaleString()}
                <span className="text-xs text-muted-foreground ml-1">
                  ({run.inputTokens.toLocaleString()} in / {run.outputTokens.toLocaleString()} out)
                </span>
              </p>
            </div>
          </Card>
          {run.costUsd > 0 && (
            <Card className="p-3 flex items-center gap-3">
              <div className="rounded bg-muted p-2">
                <Coins className="h-4 w-4 text-muted-foreground" />
              </div>
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground">Cost</p>
                <p className="text-sm font-medium tabular-nums">
                  ${run.costUsd.toFixed(4)}
                </p>
              </div>
            </Card>
          )}
        </div>
      )}

      {/* Duration */}
      <Card className="p-4">
        <div className="flex items-center justify-between text-sm">
          <span className="text-muted-foreground">Duration</span>
          <span className="font-mono">
            {formatDuration(run.startedAt, run.completedAt)}
          </span>
        </div>
      </Card>

      {(contactsCreated > 0 || orgsCreated > 0) && (
        <Card className="p-4 space-y-2">
          {contactsCreated > 0 ? (
            <div className="flex items-center justify-between text-sm">
              <span className="text-muted-foreground">Contacts created</span>
              <Link
                href={`/dashboard/contacts?createdWorkflowRunId=${run.id}`}
                className="font-medium text-primary hover:underline tabular-nums"
              >
                {contactsCreated}
              </Link>
            </div>
          ) : null}
          {orgsCreated > 0 ? (
            <div className="flex items-center justify-between text-sm">
              <span className="text-muted-foreground">Organizations created</span>
              <span className="font-medium tabular-nums">{orgsCreated}</span>
            </div>
          ) : null}
        </Card>
      )}

      {/* Prune results (when applicable) */}
      {run.workflowType === "prune" && !isPolling && run.result && (
        <PruneResults runId={run.id} resultJson={typeof run.result === "string" ? run.result : "{}"} />
      )}

      <WorkflowRunSummarySection run={run} />
      <WorkflowRunEmailSection run={run} />
      <WorkflowRunXOnlySection run={run} />

      <WorkflowRunSubjectsPanel subjects={subjects} />

      {nextSteps}

      {proposalSummary !== null ? (
        <WorkflowRunProposalsPanel
          runId={run.id}
          privateEntries={privateEntries}
          sharedEntries={sharedEntries}
          refreshKey={`${run.status}:${run.processedItems}:${proposalSummary.pendingReview}:${proposalSummary.materialized}:${proposalSummary.rejected}`}
          onSummaryChange={updateProposalSummary}
        />
      ) : null}

      {/* Step section with Timeline/Graph toggle */}
      <WorkflowDetailSteps
        steps={steps}
        animate={isPolling}
        subjectById={subjectById}
        runStartedAt={run.startedAt}
        runId={run.id}
        runStatus={run.status}
        agentThread={agentThread}
        navigationDenials={navigationDenials}
      />

      <WorkflowIssueSection title="Audit violations" issues={auditViolations} />
      <WorkflowIssueSection
        title="Errors"
        issues={workflowErrors}
        navigationDenials={navigationDenials}
      />
    </>
  );
}
