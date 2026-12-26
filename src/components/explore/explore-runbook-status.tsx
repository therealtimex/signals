import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  CANNOT_RESEARCH_ARCHIVED,
  CONTACT_GONE,
  describeResearchFailure,
  formatClock,
  isResearchOpen,
} from "@/components/explore/explore-runbook-format";
import type { ContactRunbookController } from "@/components/explore/use-contact-runbook";

type ExploreRunbookStatusProps = { name: string; runbook: ContactRunbookController; archived: boolean };

/** Where the research for the goal stands, when it isn't simply done. */
export function ExploreRunbookStatus({ name, runbook, archived }: ExploreRunbookStatusProps) {
  const { read, loadFailed, gone, overdue } = runbook;
  const job = read?.job;
  if (gone) return <p className="text-xs text-muted-foreground">{CONTACT_GONE}</p>;
  if (overdue && isResearchOpen(read)) {
    return (
      <p className="text-xs text-muted-foreground">
        The research should be over by now, but Signals could not load its state. It tries again every minute.
      </p>
    );
  }
  if (job && isResearchOpen(read)) {
    return (
      <div className="flex items-start gap-2 text-xs leading-relaxed text-muted-foreground">
        <Loader2 className="mt-0.5 size-3.5 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />
        <p>
          <span className="font-medium text-foreground">Researching {name}.</span> A RealTimeX agent is reading public
          pages. This usually takes about 3 minutes and ends by {formatClock(job.deadlineAt)}. You can leave this page.
          {job.dispatchState === "uncertain" ? " RealTimeX has not confirmed that the agent got the request." : null}
        </p>
      </div>
    );
  }
  if (!read) {
    return loadFailed ? (
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <p>Signals could not load the runbook. This does not stop a dispatch.</p>
        <Button size="xs" variant="outline" onClick={() => void runbook.reload()}>
          Load the runbook again
        </Button>
      </div>
    ) : (
      <p className="text-xs text-muted-foreground">Checking for a runbook…</p>
    );
  }
  const failedJob = job && job.status !== "completed" ? job : null;
  return (
    <div className="space-y-1 text-xs leading-relaxed text-muted-foreground">
      {failedJob ? (
        <p className="break-words">
          <span className="font-medium text-foreground">The research did not finish.</span> {describeResearchFailure(failedJob)}
        </p>
      ) : null}
      {archived ? <p>{CANNOT_RESEARCH_ARCHIVED}</p> : null}
      {!read.runbook && !failedJob && !archived ? (
        <p>
          No runbook for this goal yet. A RealTimeX agent can read what {name} published recently on public pages and
          suggest a plan with its sources. It takes about 3 minutes, 10 at most.
        </p>
      ) : null}
    </div>
  );
}
