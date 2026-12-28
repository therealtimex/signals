"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Loader2, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { OrgEnrichmentState } from "@/lib/orgs/enrichment";
import { COMPANY_ENRICHMENT_SILENT_SUMMARY } from "@/lib/rtx/workflow-run-watchdog-markers";
import { RUN_WAITS_TEXT } from "@/lib/workflows/run-waits-text";

const idle: OrgEnrichmentState = {
  status: "idle",
  workflowRunId: null,
  lastRunAt: null,
  fieldsUpdated: [],
  unresolvedFields: [],
  message: null,
};

export function EnrichCompanyButton({ orgId }: { orgId: string }) {
  const [state, setState] = useState<OrgEnrichmentState>(idle);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const response = await fetch(`/api/orgs/${orgId}/enrichment`);
    if (response.ok) setState((await response.json()) as OrgEnrichmentState);
  }, [orgId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (state.status !== "pending") return;
    const interval = window.setInterval(() => void refresh(), 5_000);
    return () => window.clearInterval(interval);
  }, [refresh, state.status]);

  async function start() {
    setError(null);
    setState((current) => ({ ...current, status: "pending" }));
    const response = await fetch(`/api/orgs/${orgId}/enrich`, { method: "POST" });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      setState((current) => ({ ...current, status: "failed" }));
      setError(typeof body.error === "string" ? body.error : "Could not start enrichment.");
      return;
    }
    await refresh();
  }

  const isWaiting = state.status === "pending" && state.waiting === true;
  const label = isWaiting
    ? "Waiting…"
    : state.status === "pending"
      ? "Enriching…"
      : state.status === "partial"
        ? "Continue enrichment"
        : state.status === "failed"
          ? "Retry enrichment"
          : "Enrich company";

  return (
    <div className="flex flex-col items-start gap-1">
      <Button variant="outline" size="sm" onClick={start} disabled={state.status === "pending"}>
        {state.status === "pending" ? (
          <Loader2 className="size-3.5 animate-spin" />
        ) : (
          <Sparkles className="size-3.5 text-primary" />
        )}
        {label}
      </Button>
      {isWaiting && state.workflowRunId ? (
        <p className="max-w-56 text-xs text-muted-foreground">
          {RUN_WAITS_TEXT}{" "}
          <Link className="font-medium underline underline-offset-2" href={`/dashboard/workflows/${state.workflowRunId}`}>
            Open the run
          </Link>
        </p>
      ) : null}
      {state.status === "partial" && state.unresolvedFields.length > 0 ? (
        <p className="max-w-56 text-xs text-warning">
          Still missing: {state.unresolvedFields.join(", ")}
        </p>
      ) : null}
      {/* Only this message: other failed runs hold what RealTimeX answered or whatever the agent wrote. */}
      {state.status === "failed" && !error && state.message === COMPANY_ENRICHMENT_SILENT_SUMMARY ? (
        <p className="max-w-56 text-xs text-muted-foreground">{state.message}</p>
      ) : null}
      {error ? <p className="max-w-56 text-xs text-destructive" role="alert">{error}</p> : null}
    </div>
  );
}
