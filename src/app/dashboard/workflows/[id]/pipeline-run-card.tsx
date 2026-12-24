"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Loader2, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { readRunAnswer } from "@/app/dashboard/workflows/read-run-answer";
import type { PipelineRunContext } from "./pipeline-run-context";

function StopRunButton({ runId, isStopRequested }: { runId: string; isStopRequested: boolean }) {
  const router = useRouter();
  /** The run it was pressed for, so that the next batch does not start out as "Stopping…". */
  const [pressedRunId, setPressedRunId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const isStopping = pressedRunId === runId || isStopRequested;

  async function stop() {
    setPressedRunId(runId);
    setError(null);
    try {
      const response = await fetch(`/api/workflows/${runId}/stop`, { method: "POST" });
      const body = await readRunAnswer(response);
      if (!response.ok) throw new Error(body.error || `Could not stop the run (${response.status})`);
      // This batch had just ended, so the next one stops. Show that one.
      if (body.workflowRunId && body.workflowRunId !== runId) {
        router.push(`/dashboard/workflows/${body.workflowRunId}`);
      }
    } catch (caught) {
      setPressedRunId(null);
      setError(caught instanceof Error ? caught.message : "Could not stop the run");
    }
  }

  return (
    <div className="flex flex-col items-start gap-1 sm:items-end">
      <Button type="button" size="sm" variant="outline" disabled={isStopping} onClick={() => void stop()}>
        {isStopping ? <Loader2 className="animate-spin" /> : <Square />}
        {isStopping ? "Stopping…" : "Stop"}
      </Button>
      {isStopping ? (
        <p className="text-xs text-muted-foreground">The contact in progress is finished first.</p>
      ) : null}
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}

/** Progress of a pipeline run, the way to stop it, and what follows after it (#183). */
export function PipelineRunCard({
  runId,
  status,
  context,
}: {
  runId: string;
  status: string;
  context: PipelineRunContext;
}) {
  const { chain, result } = context;
  const isRunning = status === "running";
  const continuation = isRunning ? undefined : result?.continuation;
  const batch = chain && chain.batches > 1 ? `Batch ${chain.batch} of ${chain.batches} · ` : "";

  return (
    <Card className="p-4 text-sm" data-testid="pipeline-run-card">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-2">
          {isRunning ? (
            <p>
              {batch}Processing <strong>{context.selectedCount}</strong> of{" "}
              <strong>{context.backlogTotal}</strong>…
            </p>
          ) : result ? (
            <p>
              {batch}Processed <strong>{result.processed}</strong> · hydrated{" "}
              <strong>{result.profilesHydrated ?? 0}</strong> · avatars{" "}
              <strong>{result.avatarsUpdated}</strong> · personas{" "}
              <strong>{result.personasGenerated}</strong> ·{" "}
              <strong>{result.remainingBacklog}</strong> remaining
            </p>
          ) : (
            <p>
              {batch}This run was to process <strong>{context.selectedCount}</strong> of{" "}
              <strong>{context.backlogTotal}</strong>.
            </p>
          )}
          {continuation ? (
            <p data-testid="pipeline-run-continuation">
              {continuation.message}
              {continuation.nextRunId ? (
                <>
                  {" "}
                  <Link
                    href={`/dashboard/workflows/${continuation.nextRunId}`}
                    className="font-medium text-primary hover:underline"
                  >
                    Open the next batch
                  </Link>
                </>
              ) : null}
            </p>
          ) : null}
        </div>
        {isRunning ? <StopRunButton runId={runId} isStopRequested={context.isStopRequested} /> : null}
      </div>
    </Card>
  );
}
