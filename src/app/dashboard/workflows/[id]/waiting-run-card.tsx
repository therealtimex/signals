"use client";

import { useState } from "react";
import Link from "next/link";
import { Ban, Loader2 } from "lucide-react";
import { readRunAnswer } from "@/app/dashboard/workflows/read-run-answer";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { isWaitingRun, readWaitingRunRecord } from "@/lib/rtx/waiting-run-record";

function CancelButton({ runId }: { runId: string }) {
  const [isCancelling, setIsCancelling] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function cancel() {
    setIsCancelling(true);
    setError(null);
    try {
      const response = await fetch(`/api/workflows/${runId}/stop`, { method: "POST" });
      const body = await readRunAnswer(response);
      if (!response.ok) throw new Error(body.error || `Could not cancel the run (${response.status})`);
      // The page asks for the run every two seconds and then shows it as cancelled.
    } catch (caught) {
      setIsCancelling(false);
      setError(caught instanceof Error ? caught.message : "Could not cancel the run");
    }
  }

  return (
    <div className="flex flex-col items-start gap-1 sm:items-end">
      <Button type="button" size="sm" variant="outline" disabled={isCancelling} onClick={() => void cancel()}>
        {isCancelling ? <Loader2 className="animate-spin" /> : <Ban />}
        {isCancelling ? "Cancelling…" : "Cancel run"}
      </Button>
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}

/** Why a run hasn't started yet, or that its wait ended without knowing whether the agent was idle (#556). */
export function WaitingRunCard({ run }: { run: { id: string; status: string; config: string | null } }) {
  const record = readWaitingRunRecord(run.config);
  if (!record) return null;
  if (!isWaitingRun(run)) {
    return record.sentUnsure ? (
      <Card className="p-4 text-sm text-muted-foreground" data-testid="waiting-run-sent-unsure">
        This run waited for the agent of an earlier one. RealTimeX couldn&apos;t tell whether that agent was
        done. Signals stopped waiting after there had been no sign of the earlier one for a while.
      </Card>
    ) : null;
  }
  return (
    <Card className="p-4 text-sm" data-testid="waiting-run-card">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-2">
          <p>
            This run waits for its turn. Runs of one workflow go one after the other.
            {record.behindRunId ? (
              <>
                {" "}
                <Link
                  href={`/dashboard/workflows/${record.behindRunId}`}
                  className="font-medium text-primary hover:underline"
                >
                  Open the run ahead
                </Link>
              </>
            ) : null}
          </p>
          <p className="text-xs text-muted-foreground">
            Signals normally starts it when the agent is done with the run ahead and, if the run needs your
            signed-in browser, that is free. If RealTimeX can&apos;t tell whether the agent is done, Signals normally starts it after
            there has been no sign of that run for a while. After 24 hours of waiting, the run is cancelled.
          </p>
        </div>
        <CancelButton runId={run.id} />
      </div>
    </Card>
  );
}
