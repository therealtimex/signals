"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  RELATIONSHIP_GOAL_ENUM,
  RELATIONSHIP_GOAL_ICONS,
  RELATIONSHIP_GOAL_LABELS,
  type RelationshipGoal,
  type RelationshipGoalStatus,
} from "@/lib/relationship-goals";
import {
  generateGoalTactic,
  resolveGoalTacticReadiness,
  type ContactGoalContext,
  type PersonaGoalContext,
} from "@/lib/personas/goal-tactics";
import { CONTACT_NURTURE_SLIDERS } from "@/lib/workflows/contact-relationship-nurture";
import { selectGoalTacticIdentity } from "@/lib/contact-identity-selection";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PrerequisiteState } from "@/components/explore/explore-target-playbook-prerequisite";
import { ExploreRunbookSection } from "@/components/explore/explore-runbook-section";
import { dispatchForecast, dispatchReport, isResearchOpen } from "@/components/explore/explore-runbook-format";
import { useContactRunbook } from "@/components/explore/use-contact-runbook";
import type { ContactRunbookUse } from "@/lib/runbook/hand-off";
import { RUN_WAITS_TEXT } from "@/lib/workflows/run-waits-text";
import { ExploreTargetPlaybookTactic } from "@/components/explore/explore-target-playbook-tactic";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Check, Target, ChevronRight } from "lucide-react";

const PLAYBOOK_PLATFORM_LABELS: Record<string, string> = { x: "X", linkedin: "LinkedIn", facebook: "Facebook" };

/**
 * Why the card has no tactic for this goal (#593). The goal selector stays, so the user can always
 * switch. Connect is a LinkedIn connection request: a playbook for another platform has none.
 */
function noTacticReason(contact: ContactGoalContext, goal: RelationshipGoal): string {
  if (goal !== "connect") return `There is no playbook for the ${RELATIONSHIP_GOAL_LABELS[goal] ?? goal} goal. Choose another goal.`;
  const name = contact.firstName || contact.name || "This contact";
  const platform = contact.platform?.toLowerCase();
  const where = platform
    ? `this playbook is for ${name}'s ${PLAYBOOK_PLATFORM_LABELS[platform] ?? contact.platform} identity`
    : `${name} has no LinkedIn identity`;
  return `Connect is LinkedIn-only, and ${where}, so there is no connect tactic. Choose another goal, such as ${RELATIONSHIP_GOAL_LABELS.follow_back}.`;
}

function validRelationshipGoal(value: unknown): RelationshipGoal | null {
  return typeof value === "string" && Object.hasOwn(RELATIONSHIP_GOAL_LABELS, value)
    ? value as RelationshipGoal
    : null;
}

/** What became of a dispatch. It belongs to the goal it was sent for, which may no longer be the one shown. */
type DispatchOutcome = { goal: RelationshipGoal; error: string | null; report?: string };

/** What the card reads from the answer of `POST /api/contacts/[id]/dispatch-goal-tactic`. */
type DispatchAnswer = {
  rtxDispatched?: boolean;
  /** The run waits until the agent of the workflow is done with another one (#556). */
  waiting?: unknown;
  task?: { status?: string };
  runbook?: ContactRunbookUse | null;
};

function noAgentMessage(answer: DispatchAnswer): string {
  const task = answer.task?.status === "blocked" ? " Its task is marked blocked." : "";
  return `No agent got this run, so nothing was started.${task} Check RealTimeX and dispatch again.`;
}

interface ExploreTargetPlaybookProps {
  contact: ContactGoalContext;
  persona?: PersonaGoalContext | null;
  /** The contact is known to be archived or merged. */
  archived?: boolean;
  /** Changes when the contact's data was loaded again, so the runbook's freshness is read again too. */
  revision?: unknown;
  /** Profile changes were confirmed, so the contact's values need loading again. */
  onProfileChange?: () => void;
  onGoalChange?: (goal: RelationshipGoal) => void;
  onDispatched?: (status?: RelationshipGoalStatus) => void;
}

export function ExploreTargetPlaybook({
  contact: storedContact,
  persona,
  archived = false,
  revision,
  onProfileChange,
  onGoalChange,
  onDispatched,
}: ExploreTargetPlaybookProps) {
  const router = useRouter();
  const [selectedGoalOverride, setSelectedGoalOverride] = useState<RelationshipGoal | null>(null);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [copiedDraft, setCopiedDraft] = useState(false);
  const [isDispatching, setIsDispatching] = useState(false);
  const [waitDays, setWaitDays] = useState<number>(CONTACT_NURTURE_SLIDERS.waitDaysAfterTouch.fallback);
  const [dispatchOutcome, setDispatchOutcome] = useState<DispatchOutcome | null>(null);

  const storedGoal = validRelationshipGoal(storedContact.relationshipGoal);
  const selectedGoal = selectedGoalOverride ?? storedGoal;
  const activeGoal = selectedGoal ?? "follow_back";
  // Chosen for the goal shown here, which can differ from the stored one: while a change is being
  // saved, after a failed save, and after a reload.
  const identity = selectGoalTacticIdentity(storedContact.identities, { goal: activeGoal });
  const runbook = useContactRunbook(storedContact.id, selectedGoal, revision);
  const contact = {
    ...storedContact,
    ...(identity ? { platform: identity.platform, platformHandle: identity.platformHandle } : {}),
    runbookFreshness: runbook.read?.freshness,
  };
  const readiness = resolveGoalTacticReadiness(contact, persona, selectedGoal);
  const outcome = dispatchOutcome?.goal === activeGoal ? dispatchOutcome : null;
  const effectiveStatus = ((outcome && !outcome.error ? "in_progress" : contact.relationshipGoalStatus) || "not_started") as RelationshipGoalStatus;
  const tactic = readiness === "ready" ? generateGoalTactic(contact, persona, activeGoal) : null;

  // Null once this playbook is gone, so a late answer can't mark another contact.
  const shownGoal = useRef<RelationshipGoal | null>(null);
  useEffect(() => {
    shownGoal.current = activeGoal;
    return () => {
      shownGoal.current = null;
    };
  }, [activeGoal]);

  const freshness = runbook.read?.freshness;
  const canRefresh = !archived && !isResearchOpen(runbook.read) && (freshness === "stale" || freshness === "expired");

  async function handleCopyPrompt() {
    if (!tactic) return;
    try {
      await navigator.clipboard.writeText(tactic.agentPrompt);
      setCopiedPrompt(true);
      setTimeout(() => setCopiedPrompt(false), 2000);
    } catch {
      // Fallback
    }
  }

  async function handleCopyDraft() {
    if (!tactic) return;
    try {
      await navigator.clipboard.writeText(tactic.suggestedDraft);
      setCopiedDraft(true);
      setTimeout(() => setCopiedDraft(false), 2000);
    } catch {
      // Fallback
    }
  }

  function handleSelectGoal(goal: RelationshipGoal) {
    setSelectedGoalOverride(goal);
    setDispatchOutcome(null);
    if (onGoalChange) {
      onGoalChange(goal);
    }
  }

  async function handleDispatchAgentTask() {
    if (!tactic || !contact.id) return;
    const goal = activeGoal;
    setIsDispatching(true);
    setDispatchOutcome(null);
    try {
      const res = await fetch(`/api/contacts/${contact.id}/dispatch-goal-tactic`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ goal, waitDaysAfterTouch: waitDays }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || "Failed to dispatch agent task");
      }
      const answer = (await res.json().catch(() => null)) as DispatchAnswer | null;
      if (answer?.rtxDispatched === false) {
        // Signals has already undone the goal, so nothing is in progress. This stays until the next try.
        setDispatchOutcome({ goal, error: noAgentMessage(answer) });
        router.refresh();
        return;
      }
      setDispatchOutcome({
        goal,
        error: null,
        report: answer?.waiting
          ? RUN_WAITS_TEXT
          : answer?.runbook === undefined ? undefined : dispatchReport(answer.runbook),
      });
      void runbook.reload();
      if (onDispatched && shownGoal.current === goal) {
        onDispatched("in_progress");
      }
      try {
        router.refresh();
      } catch {
        // Safe router refresh
      }
    } catch (err) {
      const failed = { goal, error: err instanceof Error ? err.message : "Failed to dispatch task" };
      setDispatchOutcome(failed);
      setTimeout(() => setDispatchOutcome((current) => (current === failed ? null : current)), 5000);
    } finally {
      setIsDispatching(false);
    }
  }

  return (
    <Card className="border-primary/20 bg-primary/[0.02] shadow-sm">
      <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0 pb-3">
        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 items-center justify-center rounded-md bg-primary/10 text-primary">
            <Target className="h-4 w-4" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <CardTitle className="text-base font-semibold">Target Playbook</CardTitle>
              {effectiveStatus === "achieved" && (
                <Badge className="bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20 text-[10px] font-semibold gap-1 py-0 h-4">
                  <Check className="h-2.5 w-2.5" /> Achieved
                </Badge>
              )}
              {effectiveStatus === "in_progress" && (
                <Badge className="bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20 text-[10px] font-medium gap-1 py-0 h-4">
                  <span className="h-1 w-1 rounded-full bg-amber-500 animate-pulse" /> In Progress
                </Badge>
              )}
            </div>
            <p className="text-xs text-muted-foreground">Persona-driven relationship tactics</p>
          </div>
        </div>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="sm" className="h-8 gap-1.5 text-xs font-medium">
              {selectedGoal ? <span>{RELATIONSHIP_GOAL_ICONS[activeGoal]}</span> : null}
              <span>{selectedGoal ? RELATIONSHIP_GOAL_LABELS[activeGoal] : "Choose goal"}</span>
              <ChevronRight className="h-3 w-3 opacity-50 rotate-90" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            {RELATIONSHIP_GOAL_ENUM.map((goal) => (
              <DropdownMenuItem
                key={goal}
                onClick={() => handleSelectGoal(goal)}
                className="flex items-center gap-2 cursor-pointer text-xs"
              >
                <span>{RELATIONSHIP_GOAL_ICONS[goal]}</span>
                <span className={selectedGoal === goal ? "font-semibold text-primary" : ""}>
                  {RELATIONSHIP_GOAL_LABELS[goal]}
                </span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </CardHeader>

      {selectedGoal ? (
        <CardContent>
          <ExploreRunbookSection
            name={contact.name}
            runbook={runbook}
            archived={archived}
            revision={revision}
            onProfileChange={() => {
              router.refresh();
              onProfileChange?.();
            }}
          />
        </CardContent>
      ) : null}

      {readiness !== "ready" ? (
        <CardContent>
          <PrerequisiteState readiness={readiness} contact={contact} persona={persona} />
        </CardContent>
      ) : !tactic ? (
        <CardContent>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {noTacticReason(contact, activeGoal)}
          </p>
        </CardContent>
      ) : (
        <ExploreTargetPlaybookTactic
          tactic={tactic}
          effectiveStatus={effectiveStatus}
          copiedPrompt={copiedPrompt}
          copiedDraft={copiedDraft}
          isDispatching={isDispatching}
          dispatchError={outcome?.error ?? null}
          runbook={{
            forecast: runbook.read || runbook.loadFailed ? dispatchForecast(runbook.overdue && isResearchOpen(runbook.read) ? null : runbook.read) : null,
            report: outcome?.report ?? null,
            onRefresh: canRefresh ? () => void runbook.start() : null,
            isRefreshing: runbook.starting,
          }}
          onCopyPrompt={handleCopyPrompt}
          onCopyDraft={handleCopyDraft}
          waitDays={waitDays}
          onWaitDaysChange={setWaitDays}
          onDispatch={handleDispatchAgentTask}
        />
      )}
    </Card>
  );
}
