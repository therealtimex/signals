import { CheckCircle2, ExternalLink, ShieldAlert } from "lucide-react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { failureReasonLabel } from "@/app/dashboard/quarantine/quarantine-utils";
import type { SnowballRunCandidate } from "@/lib/workflows/snowball-candidates";
import { countOpenCandidates } from "@/lib/workflows/snowball-check-reasons";

function statusLabel({ status, checkFinished }: SnowballRunCandidate["person"]): string {
  if (status === "promoted") return "Promoted";
  if (status === "dismissed") return "Dismissed";
  if (status === "known") return "Already in contacts";
  return checkFinished ? "Needs verification" : "Not checked";
}

export function WorkflowRunCandidates({
  candidates,
}: {
  candidates: SnowballRunCandidate[];
}) {
  if (candidates.length === 0) return null;
  const { awaiting, unfinished } = countOpenCandidates(candidates.map(({ person }) => person));
  const checksPaused = candidates.some(({ failureReason }) => failureReason === "check_paused");
  const queue = awaiting === 0 && unfinished > 0 ? "&status=unfinished" : "";

  return (
    <section className="space-y-3" data-testid="snowball-candidate-quarantine">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-medium">Candidate quarantine</h2>
          <p className="text-xs text-muted-foreground">
            Preserved discoveries stay outside contacts and the relationship graph until verified.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={awaiting > 0 ? "outline" : "secondary"}>
            {awaiting} awaiting verification
          </Badge>
          {unfinished > 0 ? <Badge variant="outline">{unfinished} not checked</Badge> : null}
          <Button variant="outline" size="sm" asChild>
            <Link href={`/dashboard/quarantine?workflowRunId=${candidates[0].workflowRunId}${queue}`}>
              View queue
            </Link>
          </Button>
        </div>
      </div>

      {checksPaused ? (
        <p role="note" className="rounded-lg border border-warning/30 bg-warning/5 p-3 text-sm">
          Signals paused the LinkedIn checks of this run, because LinkedIn answered for several
          profiles in a row that there is no such page. A new run can check the rest.
        </p>
      ) : null}

      <Card className="divide-y">
        {candidates.map((candidate) => {
          const settled = candidate.person.status === "promoted" || candidate.person.status === "known";
          return (
            <article key={candidate.id} className="flex gap-3 p-4">
              <div className="mt-0.5 rounded-md bg-muted p-2">
                {settled ? (
                  <CheckCircle2 className="h-4 w-4 text-green-600" />
                ) : (
                  <ShieldAlert className="h-4 w-4 text-amber-600" />
                )}
              </div>
              <div className="min-w-0 flex-1 space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="font-medium">{candidate.proposedName}</p>
                  <Badge variant={settled ? "secondary" : "outline"}>
                    {statusLabel(candidate.person)}
                  </Badge>
                </div>
                {(candidate.proposedTitle || candidate.proposedCompany) && (
                  <p className="text-sm text-muted-foreground">
                    {[candidate.proposedTitle, candidate.proposedCompany]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                )}
                <p className="text-xs text-muted-foreground">
                  Gate: {failureReasonLabel(candidate.failureReason)} · {candidate.attemptCount}{" "}
                  {candidate.attemptCount === 1 ? "attempt" : "attempts"}
                </p>
                {candidate.seedValue && (
                  <p className="truncate text-xs text-muted-foreground">
                    Source: {candidate.seedValue}
                  </p>
                )}
              </div>
              <a
                href={candidate.profileUrl}
                target="_blank"
                rel="noreferrer"
                aria-label={`Open ${candidate.proposedName} on LinkedIn`}
                className="mt-1 text-muted-foreground hover:text-foreground"
              >
                <ExternalLink className="h-4 w-4" />
              </a>
            </article>
          );
        })}
      </Card>
      {unfinished > 0 ? (
        <p className="text-xs text-muted-foreground">
          Not checked means that the check could not finish. It says nothing about the person, and a
          new run can check them again.
        </p>
      ) : null}
      {awaiting + unfinished > 0 && (
        <p className="text-xs text-muted-foreground">
          Use list_snowball_candidates from an active enrichment or Network Snowball run to re-attest these leads.
        </p>
      )}
    </section>
  );
}
