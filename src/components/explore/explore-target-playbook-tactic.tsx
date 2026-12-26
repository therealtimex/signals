"use client";

import { useId } from "react";
import type { GoalTactic } from "@/lib/personas/goal-tactics";
import type { RelationshipGoalStatus } from "@/lib/relationship-goals";
import { BoundedSlider } from "@/app/dashboard/workflows/workflow-config-fields";
import { CONTACT_NURTURE_SLIDERS } from "@/lib/workflows/contact-relationship-nurture";
import { NURTURE_WAIT_HINT, NURTURE_WAIT_LABEL, formatWaitDays } from "@/lib/workflows/nurture-next-step";
import { CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Copy, Check, Lightbulb, Zap, Loader2 } from "lucide-react";

interface ExploreTargetPlaybookTacticProps {
  tactic: GoalTactic;
  effectiveStatus: RelationshipGoalStatus;
  copiedPrompt: boolean;
  copiedDraft: boolean;
  isDispatching: boolean;
  dispatchError: string | null;
  runbook?: {
    /** Whether a run started now will use the runbook. Null until that is known. */
    forecast: string | null;
    /** Whether the last run did. */
    report: string | null;
    /** Set when the runbook is out of date: refreshing it is offered before the dispatch. */
    onRefresh: (() => void) | null;
    isRefreshing: boolean;
  };
  onCopyPrompt: () => void;
  onCopyDraft: () => void;
  /** The waiting time that a run started here gets (#550). */
  waitDays: number;
  onWaitDaysChange: (days: number) => void;
  onDispatch: () => void;
}

export function ExploreTargetPlaybookTactic({
  tactic,
  effectiveStatus,
  copiedPrompt,
  copiedDraft,
  isDispatching,
  dispatchError,
  runbook,
  onCopyPrompt,
  onCopyDraft,
  waitDays,
  onWaitDaysChange,
  onDispatch,
}: ExploreTargetPlaybookTacticProps) {
  const forecastId = useId();
  const waitDaysId = useId();
  return (
    <CardContent className="space-y-4">
      {/* Strategy section */}
      <div className="rounded-lg bg-background p-3.5 border space-y-2">
        <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
          <Lightbulb className="h-3.5 w-3.5 text-amber-500" />
          <span>{tactic.headline}</span>
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {tactic.strategy}
        </p>
      </div>

      {/* Action Steps */}
      <div className="space-y-2">
        <p className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
          Recommended Action Steps
        </p>
        <div className="space-y-1.5">
          {tactic.recommendedActions.map((action, idx) => (
            <div
              key={action}
              className="flex items-start gap-2.5 rounded-md bg-muted/40 px-3 py-2 text-xs text-foreground"
            >
              <Badge
                variant="secondary"
                className="h-4 w-4 shrink-0 rounded-full p-0 flex items-center justify-center text-[10px] font-bold"
              >
                {idx + 1}
              </Badge>
              <span className="leading-snug">{action}</span>
            </div>
          ))}
        </div>
      </div>

      {/* Suggested Draft: none for a connect goal whose persona gives no topic for a note */}
      {tactic.suggestedDraft && (
      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <p className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
            Suggested Angle / Copy
          </p>
          <Button
            variant="ghost"
            size="sm"
            onClick={onCopyDraft}
            className="h-6 px-2 text-[11px] gap-1 text-muted-foreground hover:text-foreground"
          >
            {copiedDraft ? (
              <>
                <Check className="h-3 w-3 text-emerald-500" />
                <span>Copied</span>
              </>
            ) : (
              <>
                <Copy className="h-3 w-3" />
                <span>Copy draft</span>
              </>
            )}
          </Button>
        </div>
        <div className="rounded-md border bg-muted/30 p-2.5 text-xs italic text-foreground/90">
          &ldquo;{tactic.suggestedDraft}&rdquo;
        </div>
      </div>
      )}

      {/* Agent Task Dispatch & Prompt Copy */}
      <div className="pt-1 space-y-2.5">
        {runbook?.forecast ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <p id={forecastId}>{runbook.forecast}</p>
            {runbook.onRefresh ? (
              <Button
                size="sm"
                className="text-xs"
                aria-disabled={runbook.isRefreshing}
                onClick={() => {
                  if (!runbook.isRefreshing) runbook.onRefresh?.();
                }}
              >
                {runbook.isRefreshing ? <Loader2 className="animate-spin" aria-hidden /> : null}
                Refresh the runbook first
              </Button>
            ) : null}
          </div>
        ) : null}
        <BoundedSlider
          id={waitDaysId}
          label={NURTURE_WAIT_LABEL}
          bounds={CONTACT_NURTURE_SLIDERS.waitDaysAfterTouch}
          value={waitDays}
          onChange={onWaitDaysChange}
          disabled={isDispatching}
          format={formatWaitDays}
          hint={NURTURE_WAIT_HINT}
        />
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            onClick={onDispatch}
            disabled={isDispatching}
            variant={runbook?.onRefresh ? "outline" : "default"}
            aria-describedby={runbook?.forecast ? forecastId : undefined}
            className={`flex-1 gap-2 text-xs font-medium ${
              runbook?.onRefresh
                ? ""
                : effectiveStatus === "achieved"
                ? "bg-emerald-600 hover:bg-emerald-700 text-white"
                : effectiveStatus === "in_progress"
                ? "bg-primary/90 hover:bg-primary text-primary-foreground"
                : ""
            }`}
          >
            {isDispatching ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>Dispatching to Nurture Agent...</span>
              </>
            ) : effectiveStatus === "achieved" ? (
              <>
                <Check className="h-3.5 w-3.5 text-white" />
                <span>Goal Achieved · Re-run Sequence</span>
              </>
            ) : effectiveStatus === "in_progress" ? (
              <>
                <Zap className="h-3.5 w-3.5 text-amber-300" />
                <span>In Progress · Re-dispatch Agent Task</span>
              </>
            ) : (
              <>
                <Zap className="h-3.5 w-3.5 text-amber-300" />
                <span>Dispatch to Nurture Agent</span>
              </>
            )}
          </Button>

          <Button
            variant="outline"
            size="sm"
            onClick={onCopyPrompt}
            className="h-9 px-2.5 text-xs gap-1.5 shrink-0"
            title="Copy raw agent instructions to clipboard"
          >
            {copiedPrompt ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-500" />
                <span className="hidden sm:inline">Copied</span>
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5 text-muted-foreground" />
                <span className="hidden sm:inline">Copy Prompt</span>
              </>
            )}
          </Button>
        </div>

        <p role="status" className="text-xs text-foreground empty:sr-only">
          {runbook?.report}
        </p>

        {effectiveStatus === "achieved" && (
          <div className="rounded-md border border-emerald-500/20 bg-emerald-500/[0.06] p-2.5 text-[11px] text-emerald-700 dark:text-emerald-300 space-y-1">
            <p className="font-semibold flex items-center gap-1.5">
              <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
              Relationship Goal Achieved!
            </p>
            <p className="text-muted-foreground leading-relaxed">
              The milestone for this contact was completed. You can select another goal above or review recorded touchpoints in the <strong>Activity</strong> tab.
            </p>
          </div>
        )}

        {effectiveStatus === "in_progress" && (
          <div className="rounded-md border border-primary/20 bg-primary/[0.04] p-2.5 text-[11px] text-foreground space-y-1">
            <p className="font-medium flex items-center gap-1.5 text-primary">
              <Zap className="h-3.5 w-3.5 text-amber-500" />
              Active Agent Nurture Task Staged
            </p>
            <p className="text-muted-foreground leading-relaxed">
              Dispatched to the <strong>Contact Relationship Nurture</strong> thread in RealTimeX. Check the <strong>Tasks</strong> tab to monitor task progress.
            </p>
          </div>
        )}

        {dispatchError && (
          <p role="alert" className="text-[11px] text-destructive">
            ✕ {dispatchError}
          </p>
        )}
      </div>
    </CardContent>
  );
}
