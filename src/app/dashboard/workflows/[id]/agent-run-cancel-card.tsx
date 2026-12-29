"use client";

import { useState } from "react";
import { Ban, Loader2 } from "lucide-react";
import { readRunAnswer } from "@/app/dashboard/workflows/read-run-answer";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import type { WorkflowStep } from "@/lib/db/types";
import { isWithAgent, readCancelledAgent, readHandOverStart, type CancelledAgent } from "@/lib/rtx/cancelled-agent";
import { isWaitingRun } from "@/lib/rtx/waiting-run-record";

const OUTCOMES: Record<CancelledAgent, string> = {
  ended: "This run was cancelled, and the agent's session was ended.",
  unknown:
    "This run was cancelled. Signals doesn't know whether the agent has stopped, so it may still work and store results. Open the conversation and stop it there, or try again.",
  shared:
    "This run was cancelled. Another unfinished run uses the same conversation, so Signals doesn't end the session there while that run goes on. An agent may still work on this run and store results. You can tell it in the conversation to stop working on this run, or try again when the other run has ended.",
  no_session:
    "This run was cancelled. Signals didn't know which session the agent has, so it ended none. An agent may still work on this run and store results. Open the conversation and stop it there.",
};

function draftsSentence(count: number): string {
  return count === 1
    ? "1 draft of this run waits for your approval and stays."
    : `${count} drafts of this run wait for your approval and stay.`;
}

type CancelCardRun = { id: string; status: string; config: string | null; errors: string | null };

/** Cancels a run that an agent works on, and says afterwards what became of the agent (#850). */
export function AgentRunCancelCard({
  run,
  steps,
  draftsWaiting,
}: {
  run: CancelCardRun;
  steps: WorkflowStep[];
  draftsWaiting: number;
}) {
  const [isCancelling, setIsCancelling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The page stops asking for the run once it is cancelled, which can be before this is stored.
  const [answered, setAnswered] = useState<CancelledAgent | null>(null);

  const isAtWork =
    (run.status === "running" || run.status === "pending") && !isWaitingRun(run) && readHandOverStart(run.config) !== null;
  const outcome = answered ?? readCancelledAgent(run, steps);
  if (!isAtWork && outcome === null) return null;

  async function cancel() {
    setIsCancelling(true);
    setError(null);
    try {
      const response = await fetch(`/api/workflows/${run.id}/stop`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ endAgentSession: true }),
      });
      const body = await readRunAnswer(response);
      if (!response.ok) throw new Error(body.error || `Could not cancel the run (${response.status})`);
      setAnswered(body.agent && body.agent in OUTCOMES ? (body.agent as CancelledAgent) : "unknown");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not cancel the run");
    } finally {
      setIsCancelling(false);
    }
  }

  const label = outcome === null ? "Cancel run" : "Try again";
  const beforeCancelling = isWithAgent(run.config)
    ? "An agent has this run."
    : "Signals is handing this run to an agent, or doesn't know yet whether one has it.";
  const status = outcome === null ? beforeCancelling : OUTCOMES[outcome];
  return (
    <Card className="p-4 text-sm" data-testid="agent-run-cancel-card">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-2">
          <p role="status">{isCancelling ? "Cancelling the run and ending the agent's session…" : status}</p>
          {outcome !== null && draftsWaiting > 0 ? (
            <p className="text-xs text-muted-foreground">{draftsSentence(draftsWaiting)}</p>
          ) : null}
          {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
        </div>
        {outcome === "ended" || outcome === "no_session" ? null : (
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button type="button" size="sm" variant="outline" disabled={isCancelling}>
                {isCancelling ? <Loader2 className="animate-spin" /> : <Ban />}
                {isCancelling ? "Cancelling…" : label}
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  {outcome === null ? "Cancel this run?" : "Try again to end the agent's session?"}
                </AlertDialogTitle>
                <AlertDialogDescription>
                  Signals asks RealTimeX to end the agent&apos;s session in this run&apos;s conversation, also if you are writing with
                  the agent there. It doesn&apos;t end it while another unfinished run uses the conversation. What the
                  agent has stored stays. Something that is being sent or published right now may still go out.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Back</AlertDialogCancel>
                <AlertDialogAction onClick={() => void cancel()}>{label}</AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        )}
      </div>
    </Card>
  );
}
