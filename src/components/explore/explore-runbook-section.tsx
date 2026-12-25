"use client";

import { useEffect, useId, useRef } from "react";
import Link from "next/link";
import { Loader2, Lock } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ExploreProfileChanges } from "@/components/explore/explore-profile-changes";
import { ExploreRunbookDetails } from "@/components/explore/explore-runbook-details";
import { CONTACT_GONE, isResearchOpen, type RunbookRead } from "@/components/explore/explore-runbook-format";
import { ExploreRunbookStatus } from "@/components/explore/explore-runbook-status";
import type { ContactRunbookController } from "@/components/explore/use-contact-runbook";

const FRESHNESS_LABELS: Record<RunbookRead["freshness"], string> = {
  fresh: "Fresh",
  stale: "Out of date",
  expired: "Expired",
  missing: "None",
};

type ExploreRunbookSectionProps = {
  name: string;
  runbook: ContactRunbookController;
  /** The contact is known to be archived or merged: its runbook is shown, and no research is offered. */
  archived: boolean;
  /** Changes when the contact's data was loaded again. */
  revision?: unknown;
  /** The person confirmed profile changes, saved or refused: load the contact's values again. */
  onProfileChange: () => void;
};

/** The runbook for the goal that is shown: its research, its freshness, the plan and its sources. */
export function ExploreRunbookSection({ name, runbook, archived, revision, onProfileChange }: ExploreRunbookSectionProps) {
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const { read, starting, refusal } = runbook;
  const researching = isResearchOpen(read);
  const content = read?.runbook ?? null;

  // The button that started the research goes away with it, and would take the keyboard's place along.
  const wasStarting = useRef(false);
  useEffect(() => {
    const active = document.activeElement;
    if (wasStarting.current && !starting && (!active || active === document.body)) headingRef.current?.focus();
    wasStarting.current = starting;
  }, [starting]);

  return (
    <section aria-labelledby={headingId} className="space-y-3 rounded-lg border bg-background p-3.5">
      <div className="flex flex-wrap items-center gap-2">
        <h3 id={headingId} ref={headingRef} tabIndex={-1} className="text-sm font-semibold outline-none">
          Runbook
        </h3>
        {read && content ? (
          <Badge variant={read.freshness === "fresh" ? "secondary" : "destructive"}>{FRESHNESS_LABELS[read.freshness]}</Badge>
        ) : null}
        {read?.private ? (
          <Badge variant="outline">
            <Lock aria-hidden /> Private
          </Badge>
        ) : null}
        {read && !researching && !archived ? (
          <Button
            size="sm"
            variant={content && read.freshness === "fresh" ? "outline" : "default"}
            className="ml-auto text-xs"
            // Not `disabled`: that would drop the keyboard focus while the start is under way.
            aria-disabled={starting}
            onClick={() => {
              if (!starting) void runbook.start();
            }}
          >
            {starting ? <Loader2 className="animate-spin" aria-hidden /> : null}
            {researchLabel(read)}
          </Button>
        ) : null}
      </div>

      <p role="status" className="sr-only">
        {announcement(runbook, name)}
      </p>

      <ExploreRunbookStatus name={name} runbook={runbook} archived={archived} />

      {refusal ? (
        <p role="alert" className="text-xs text-destructive">
          {refusal.message}{" "}
          {refusal.contactId ? (
            <Link className="font-medium underline underline-offset-2" href={`/dashboard/contacts/${encodeURIComponent(refusal.contactId)}`}>
              Open that contact
            </Link>
          ) : null}
        </p>
      ) : null}

      {read && content ? <ExploreRunbookDetails read={read} content={content} /> : null}

      {read?.runbookId && content && content.profileDeltas.length > 0 ? (
        <div className="text-xs leading-relaxed [overflow-wrap:anywhere]">
          <ExploreProfileChanges
            key={read.runbookId}
            contactId={read.contactId}
            runbookId={read.runbookId}
            deltas={content.profileDeltas}
            archived={archived}
            revision={revision}
            onSettled={() => {
              void runbook.reload();
              onProfileChange();
            }}
          />
        </div>
      ) : null}
    </section>
  );
}

function researchLabel(read: RunbookRead): string {
  if (read.job && read.job.status !== "completed") return "Try again";
  if (read.freshness === "missing") return "Research this contact";
  return read.freshness === "fresh" ? "Research again" : "Refresh";
}

/** Changes only when the research starts or ends, so a screen reader isn't told about every poll. */
function announcement({ read, starting, watchedJobId, gone, overdue }: ContactRunbookController, name: string): string {
  if (gone) return CONTACT_GONE;
  if (overdue && isResearchOpen(read)) return "Signals could not load the state of the research.";
  if (isResearchOpen(read)) return `Researching ${name}.`;
  if (starting) return "Starting the research.";
  if (!read?.job || read.job.jobId !== watchedJobId) return "";
  if (read.job.status !== "completed") return "The research did not finish.";
  return read.runbook?.liveHooks.length === 0
    ? "The research is finished. It found nothing recent."
    : "The research is finished. The runbook is ready.";
}
