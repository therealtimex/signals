"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Loader2, Play } from "lucide-react";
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
import type { Continuation } from "@/lib/workflows/continuation";

function RunLink({ id, children }: { id: string; children: string }) {
  return (
    <Link href={`/dashboard/workflows/${id}`} className="font-medium text-primary hover:underline">
      {children}
    </Link>
  );
}

function Refused({ reason, underWayRunId }: { reason: string; underWayRunId?: string }) {
  return (
    <>
      {reason}
      {underWayRunId ? <> <RunLink id={underWayRunId}>Open that run</RunLink></> : null}
    </>
  );
}

function ContinueButton({ runId }: { runId: string }) {
  const router = useRouter();
  const [isAsking, setIsAsking] = useState(false);
  const [isStarting, setIsStarting] = useState(false);
  const [refusal, setRefusal] = useState<{ reason: string; underWayRunId?: string } | null>(null);

  async function start() {
    setIsStarting(true);
    setRefusal(null);
    try {
      const response = await fetch(`/api/workflows/${runId}/continue`, { method: "POST" });
      const body = await readRunAnswer(response);
      if (response.ok && body.workflowRunId) {
        router.push(`/dashboard/workflows/${body.workflowRunId}`);
        return;
      }
      setRefusal({
        reason: body.error || `Could not continue the run (${response.status})`,
        underWayRunId: body.underWayRunId,
      });
    } catch {
      setRefusal({ reason: "Could not reach Signals. Try again: the run is continued only once." });
    }
    setIsStarting(false);
  }

  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
      <div className="space-y-2">
        <p>This run ended before it was complete.</p>
        {refusal ? <p role="alert" className="text-xs text-destructive"><Refused {...refusal} /></p> : null}
      </div>
      <AlertDialog open={isAsking} onOpenChange={(open) => setIsAsking(open && !isStarting)}>
        <AlertDialogTrigger asChild>
          {/* Not `disabled`: the focus comes back to it when the question closes. */}
          <Button type="button" size="sm" variant="outline" aria-disabled={isStarting} className="aria-disabled:opacity-50">
            {isStarting ? <Loader2 className="animate-spin" /> : <Play />}
            {isStarting ? "Starting…" : "Continue"}
          </Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Continue this run?</AlertDialogTitle>
            <AlertDialogDescription>
              Signals starts a new run with the same input, normally in the same conversation. It normally tells
              the agent which contacts and shared companies this run has created, and that a limit you set holds for all
              these runs together. If the agent is busy, the new run waits for its turn.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Back</AlertDialogCancel>
            <AlertDialogAction onClick={() => void start()}>Continue</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/** Continues a run that ended early, and names the run before and after this one (#850). */
export function ContinueRunCard({ runId, continuation }: { runId: string; continuation: Continuation | null }) {
  if (!continuation) return null;
  const { earlier, next, offer } = continuation;
  if (!earlier && !next && !offer) return null;
  return (
    <Card className="gap-2 p-4 text-sm" data-testid="continue-run-card">
      {earlier ? (
        <p>This run continues an earlier one, which {earlier.end}. <RunLink id={earlier.id}>Open the earlier run</RunLink></p>
      ) : null}
      {next ? (
        <p>A later run continues this one. It {next.end}. <RunLink id={next.id}>Open the later run</RunLink></p>
      ) : null}
      {offer?.canContinue ? <ContinueButton runId={runId} /> : null}
      {offer && !offer.canContinue ? <p><Refused {...offer} /></p> : null}
    </Card>
  );
}
