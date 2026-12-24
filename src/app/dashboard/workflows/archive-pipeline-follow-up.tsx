"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, Play } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PipelineRunNotes } from "@/app/dashboard/workflows/pipeline-run-notes";
import { readRunAnswer } from "@/app/dashboard/workflows/read-run-answer";
import { PROFILE_PIPELINE_MAX_BATCH } from "@/lib/workflows/pipeline/types";

const CONTACT_PROFILE_PIPELINE_TEMPLATE_NAME = "Contact profile pipeline";
/** The contacts an X archive brings: they come with a number only, so with a low score. */
const ARCHIVE_FILTERS = { platform: "x", maxEnrichmentScore: 40 };

type Backlog = {
  templateId: string;
  backlogTotal: number;
  batchSize: number;
  hasXAccount: boolean;
};

async function loadBacklog(signal: AbortSignal): Promise<Backlog> {
  const templates = await fetch("/api/workflows/templates?isSystem=true&pageSize=50", { signal });
  if (!templates.ok) throw new Error(`Could not load workflow templates (${templates.status}).`);
  const { data } = (await templates.json()) as { data?: Array<{ id: string; name: string }> };
  const template = data?.find((row) => row.name === CONTACT_PROFILE_PIPELINE_TEMPLATE_NAME);
  if (!template) {
    throw new Error("Contact profile pipeline template not found. Open Workflows → Templates.");
  }
  const query = new URLSearchParams({
    platform: ARCHIVE_FILTERS.platform,
    maxEnrichmentScore: String(ARCHIVE_FILTERS.maxEnrichmentScore),
  });
  const backlog = await fetch(`/api/workflows/templates/${template.id}/backlog?${query}`, { signal });
  if (!backlog.ok) {
    throw new Error("Could not count the contacts that need profile work. Run the Contact profile pipeline from Workflows → Templates.");
  }
  const preview = (await backlog.json()) as Omit<Backlog, "templateId">;
  // A template may be set to more, but no batch takes more than this.
  const batchSize = Math.min(preview.batchSize, PROFILE_PIPELINE_MAX_BATCH);
  return { ...preview, batchSize, templateId: template.id };
}

export function ArchivePipelineFollowUpPanel({
  backlog,
  starting,
  onRun,
}: {
  backlog: Omit<Backlog, "templateId">;
  starting: "all" | "first" | null;
  onRun: (scope: "all" | "first") => void;
}) {
  const { backlogTotal, batchSize, hasXAccount } = backlog;
  const isMoreThanOneBatch = backlogTotal > batchSize;
  return (
    <div
      className="rounded-lg border border-primary/30 bg-primary/5 p-3 text-sm space-y-3"
      data-testid="archive-pipeline-follow-up"
    >
      <div className="space-y-1">
        <p>
          <span className="font-medium">{backlogTotal}</span>{" "}
          {backlogTotal === 1 ? "X contact needs" : "X contacts need"} profile work: names,
          pictures and personas.
          {backlogTotal > PROFILE_PIPELINE_MAX_BATCH
            ? ` Signals takes them in batches of ${PROFILE_PIPELINE_MAX_BATCH}, one after the other.`
            : ""}
        </p>
        <PipelineRunNotes
          contactCount={backlogTotal}
          hasXAccount={hasXAccount}
          isWholeBacklog
        />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={starting !== null} onClick={() => onRun("all")}>
          {starting === "all" ? (
            <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
          ) : (
            <Play className="mr-1.5 h-3.5 w-3.5" />
          )}
          {backlogTotal === 1 ? "Work on this contact" : `Work through all ${backlogTotal}`}
        </Button>
        {isMoreThanOneBatch && (
          <Button size="sm" variant="outline" disabled={starting !== null} onClick={() => onRun("first")}>
            {starting === "first" && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}
            Only the first {batchSize}
          </Button>
        )}
      </div>
    </div>
  );
}

/** Offers the Contact profile pipeline for the contacts of an X archive that was just imported. */
export function ArchivePipelineFollowUp({
  importCount,
  onError,
}: {
  /** Goes up with each import, so that the contacts are counted anew. */
  importCount: number;
  onError: (message: string) => void;
}) {
  const router = useRouter();
  const [backlog, setBacklog] = useState<Backlog | null>(null);
  const [starting, setStarting] = useState<"all" | "first" | null>(null);

  // react-doctor-disable-next-line react-doctor/no-fetch-in-effect -- counted anew after each import; an older count is aborted
  useEffect(() => {
    const controller = new AbortController();
    loadBacklog(controller.signal).then(setBacklog).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      onError(error instanceof Error ? error.message : "Could not count the contacts that need profile work.");
    });
    return () => controller.abort();
  }, [importCount, onError]);

  if (!backlog || backlog.backlogTotal === 0) return null;

  async function run(scope: "all" | "first") {
    if (!backlog) return;
    setStarting(scope);
    try {
      const response = await fetch(`/api/workflows/templates/${backlog.templateId}/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          config: scope === "all"
            ? {
              filters: ARCHIVE_FILTERS,
              batchSize: PROFILE_PIPELINE_MAX_BATCH,
              scheduleDrain: true,
              // The number on the button. More contacts may be due by now.
              maxContacts: backlog.backlogTotal,
            }
            : {
              filters: ARCHIVE_FILTERS,
              // The number on the button. The template may have another one by now.
              batchSize: backlog.batchSize,
              // Said plainly, or the template's own setting would queue the rest where a scheduler runs.
              scheduleDrain: false,
            },
        }),
      });
      const body = await readRunAnswer(response);
      if (!response.ok || !body.workflowRunId) {
        onError(body.error || "Could not start profile pipeline");
        return;
      }
      router.push(`/dashboard/workflows/${body.workflowRunId}`);
    } catch {
      onError("Could not start profile pipeline");
    } finally {
      setStarting(null);
    }
  }

  return (
    <ArchivePipelineFollowUpPanel
      backlog={backlog}
      starting={starting}
      onRun={(scope) => void run(scope)}
    />
  );
}
