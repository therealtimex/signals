"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import Link from "next/link";
import { AlertTriangle, ArrowRight, Check, Loader2, Search, Users } from "lucide-react";
import {
  counted,
  DEDUPE_TIER_PRESETS,
  describeLeftOut,
  findOutdatedGroups,
  GROUP_CHANGED,
  needsOwnDecision,
  tiersFromPreset,
  type DedupeTierPreset,
} from "@/lib/workflows/dedupe-template";
import type { DedupeReview, DedupeReviewGroup, DedupeReviewMember } from "@/lib/contacts/dedupe/review";
import { formatEmploymentPeriod } from "@/lib/employment-period";
import type { MergeContactsResult } from "@/lib/contacts/dedupe/merge";
import type { RunDedupeMergeResult } from "@/lib/contacts/dedupe/run-merge";

interface DedupeReviewDialogProps {
  open: boolean;
  onClose: () => void;
  templateId: string;
  templateName: string;
}

type MergeOutcome = {
  /** "changed": the server found that the contacts aren't there any more, or can be other people since the scan. */
  status: "merged" | "failed" | "changed";
  detail: string;
  /** Of a merge that didn't keep every job (#747). */
  leftOut?: Pick<MergeContactsResult, "primaryContactId" | "primaryContactName"> & { jobs: LeftOutJob[] };
};

type LeftOutJob = NonNullable<MergeContactsResult["leftOutJobs"]>[number];

/** The server's error message when it sent one, without a non-JSON body masking it. */
async function readError(res: Response, fallback: string): Promise<Error> {
  const body = (await res.json().catch(() => null)) as { error?: string } | null;
  return new Error(body?.error || `${fallback} (${res.status})`);
}

/** Groups keep their identity across a merge by primary id — one merge per group. */
function groupKey(group: DedupeReviewGroup): string {
  return `${group.primaryContactId}:${group.secondaryContactIds.join(",")}`;
}

const ERROR_ID = "dedupe-error";
const resultId = (key: string) => `dedupe-result-${key}`;

function describeMerge(result: MergeContactsResult): string {
  const merged = result.merged.filter((m) => m.status === "merged").length;
  const already = result.merged.filter((m) => m.status === "already_merged").length;
  const moved = Object.values(result.moved).reduce((sum, count) => sum + count, 0);

  if (merged === 0 && already > 0) return "Already merged";
  const parts = [`${merged} record${merged === 1 ? "" : "s"} merged`];
  if (moved > 0) parts.push(`${moved} row${moved === 1 ? "" : "s"} re-pointed`);
  parts.push(`score ${result.enrichmentScore}`);
  return parts.join(" · ");
}

function describeLeftOutJob(job: LeftOutJob): string {
  const { orgName, ...rejected } = job.rejectedCompany;
  const why = "redacted" in rejected ? "The reason is private." : `Reason: ${rejected.reason}`;
  return `${job.title ? `${job.title} at ` : ""}${orgName} · ${formatEmploymentPeriod(job)}. ${why}`;
}

/** The jobs that a merge didn't keep, with the values that they had, and where they can be brought back. */
function LeftOutJobs({ id, leftOut: { primaryContactId, primaryContactName, jobs } }: { id: string; leftOut: NonNullable<MergeOutcome["leftOut"]> }) {
  return (
    <div id={id} className="mt-3 space-y-1 border-t pt-2 text-xs wrap-anywhere">
      <p className="font-medium">Not kept, because the company was rejected for this person:</p>
      <ul className="space-y-1">
        {[...new Set(jobs.map(describeLeftOutJob))].map((job) => <li key={job}>{job}</li>)}
      </ul>
      <p>
        To bring a job back, choose Link again or Edit on the page of{" "}
        <Link href={`/dashboard/contacts/${primaryContactId}`} className="font-medium text-primary underline">{primaryContactName}</Link>.
      </p>
    </div>
  );
}

/** "13,811 contacts compared. 444 groups found, the first 50 are shown." */
function describeSearch({ groups, found, searched }: DedupeReview): string {
  const compared = `${counted(searched, "contact")} compared.`;
  if (found === 0) return `${compared} No duplicate groups found.`;
  const shown = found > groups.length ? `, the first ${groups.length} are shown` : "";
  return `${compared} ${counted(found, "group")} found${shown}.`;
}

function readLeftOut({ primaryContactId, primaryContactName, leftOutJobs }: MergeContactsResult): MergeOutcome["leftOut"] {
  return leftOutJobs?.length ? { primaryContactId, primaryContactName, jobs: leftOutJobs } : undefined;
}

function MemberRow({ member }: { member: DedupeReviewMember }) {
  const facts = [
    member.email,
    member.company ? [member.title, member.company].filter(Boolean).join(" · ") : member.title,
    ...member.handles,
  ].filter(Boolean) as string[];

  return (
    <div className="flex items-start gap-2 text-xs">
      <Badge
        variant={member.isPrimary ? "default" : "outline"}
        className="mt-0.5 shrink-0 px-1.5 py-0 text-[10px]"
      >
        {member.isPrimary ? "keep" : "merge"}
      </Badge>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="truncate font-medium">{member.name}</span>
          {member.isSelf && (
            <Badge variant="secondary" className="px-1 py-0 text-[10px]">
              You
            </Badge>
          )}
          <span className="shrink-0 text-muted-foreground">score {member.enrichmentScore}</span>
        </div>
        {facts.length > 0 && (
          <div className="truncate text-muted-foreground">{facts.join(" · ")}</div>
        )}
      </div>
    </div>
  );
}

export function DedupeReviewDialog({
  open,
  onClose,
  templateId,
  templateName,
}: DedupeReviewDialogProps) {
  const [preset, setPreset] = useState<DedupeTierPreset>("1");
  const [review, setReview] = useState<(DedupeReview & { tiers: number[] }) | null>(null);
  const groups = review?.groups ?? null;
  const scannedTiers = review?.tiers;
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingKeys, setPendingKeys] = useState<string[]>([]);
  const [outcomes, setOutcomes] = useState<Record<string, MergeOutcome>>({});
  const [threadPath, setThreadPath] = useState<string | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  /**
   * The pressed button and the id of the result that it waits for. The button is off meanwhile and then goes, so the
   * result gets the focus, unless the person went on to something else.
   */
  const awaited = useRef<{ id: string; button: Element | null } | null>(null);
  useEffect(() => {
    if (pendingKeys.length > 0 || !awaited.current) return;
    const { id, button } = awaited.current;
    awaited.current = null;
    const at = document.activeElement;
    const isWaiting = !at || at === document.body || at === button || at.matches("[role=dialog]");
    if (isWaiting) (document.getElementById(ERROR_ID) ?? document.getElementById(id))?.focus();
  }, [pendingKeys]);

  // The search ends when the dialog is closed, because nobody sees its result any more.
  const search = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!open) return;
    return () => search.current?.abort();
  }, [open]);

  const scan = useCallback(async () => {
    const { signal } = (search.current = new AbortController());
    setScanning(true);
    setError(null);
    setOutcomes({});
    const tiers = tiersFromPreset(preset);
    try {
      const res = await fetch("/api/contacts/dedupe/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tiers }),
        signal,
      });
      if (!res.ok) throw await readError(res, "Scan failed");
      setReview({ ...((await res.json()) as DedupeReview), tiers });
    } catch (err) {
      if (signal.aborted) return;
      setError(err instanceof Error ? err.message : "Scan failed");
      setReview(null);
    } finally {
      setScanning(false);
    }
  }, [preset]);

  const mergeGroups = useCallback(
    async (batch: DedupeReviewGroup[]) => {
      if (batch.length === 0) return;
      const keys = batch.map(groupKey);
      setPendingKeys(keys);
      awaited.current = { id: resultId(keys[0]), button: document.activeElement };
      setError(null);
      try {
        const res = await fetch("/api/contacts/dedupe/merge", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            templateId,
            tiers: scannedTiers,
            groups: batch.map((group) => ({
              primaryContactId: group.primaryContactId,
              secondaryContactIds: group.secondaryContactIds,
              state: group.state,
              isClear: !needsOwnDecision(group),
            })),
          }),
        });
        if (!res.ok) throw await readError(res, "Merge failed");
        const data = (await res.json()) as RunDedupeMergeResult;

        // The server merges in request order, so results line up with the batch.
        setOutcomes((prev) => {
          const next = { ...prev };
          data.groups.forEach((result, index) => {
            next[keys[index]] = result.ok
              ? { status: "merged", detail: describeMerge(result.result), leftOut: readLeftOut(result.result) }
              : { status: result.errorCode === GROUP_CHANGED ? "changed" : "failed", detail: result.error };
          });
          return next;
        });
        setThreadPath(data.threadPath ?? null);
        setRunId(data.workflowRunId ?? null);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Merge failed");
      } finally {
        setPendingKeys([]);
      }
    },
    [templateId, scannedTiers]
  );

  const pendingKeySet = new Set(pendingKeys);
  const isMerged = (group: DedupeReviewGroup) => outcomes[groupKey(group)]?.status === "merged";
  const isChanged = (group: DedupeReviewGroup) => outcomes[groupKey(group)]?.status === "changed";
  const outdatedGroups = new Set(findOutdatedGroups(groups ?? [], isMerged, isChanged));
  const mergeableTogether = (groups ?? []).filter(
    (group) => !isMerged(group) && !outdatedGroups.has(group) && !needsOwnDecision(group)
  );
  const busy = scanning || pendingKeys.length > 0;
  const needsReview = preset !== "1";

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <Users className="h-4 w-4" />
            {templateName}
          </DialogTitle>
          <DialogDescription className="text-xs">
            Detection and merging run directly against the contact graph — no agent, no model
            cost. Nothing is archived until you merge a group.
          </DialogDescription>
        </DialogHeader>

        <div className="min-w-0 space-y-4">
          <div className="flex flex-wrap items-end gap-2">
            <div className="flex-1 space-y-1.5">
              <Label htmlFor="review-tiers" className="text-xs">
                Detection tiers
              </Label>
              <Select
                value={preset}
                onValueChange={(value) => setPreset(value as DedupeTierPreset)}
                disabled={busy}
              >
                <SelectTrigger id="review-tiers" className="h-8 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {DEDUPE_TIER_PRESETS.map((option) => (
                    <SelectItem key={option.value} value={option.value} className="text-xs">
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <Button size="sm" className="h-8" onClick={scan} disabled={busy}>
              {scanning ? (
                <Loader2 className="mr-1.5 h-3 w-3 animate-spin" />
              ) : (
                <Search className="mr-1.5 h-3 w-3" />
              )}
              Scan for duplicates
            </Button>
          </div>

          {needsReview && (
            <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
              <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
              Tier 2 and 3 are inferred from names and graph overlap — read each group before
              merging it.
            </p>
          )}

          {groups?.some(needsOwnDecision) && (
            <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
              <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
              Contacts that share an email address can be two people. Groups at tier 1 with a
              confidence below 1 are merged one at a time, never by Merge all.
            </p>
          )}

          {error && (
            <p id={ERROR_ID} role="alert" tabIndex={-1} className="rounded-md bg-destructive/10 p-2 text-xs text-destructive">{error}</p>
          )}

          {runId && (
            <div className="space-y-1 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-100">
              <p>Recorded as a workflow run — no agent was launched.</p>
              <Link
                href={`/dashboard/workflows/${runId}`}
                className="font-medium underline"
              >
                View run details
              </Link>
              {threadPath && <p className="truncate font-mono">{threadPath}</p>}
            </div>
          )}

          {review !== null && groups !== null && (
            <>
              <Separator />
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span>
                  {describeSearch(review)} {describeLeftOut(review.leftOut)}
                </span>
                {mergeableTogether.length > 1 && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 shrink-0 text-xs"
                    onClick={() => mergeGroups(mergeableTogether)}
                    disabled={busy}
                  >
                    {pendingKeys.length > 1 && (
                      <Loader2 className="mr-1.5 h-3 w-3 animate-spin" />
                    )}
                    Merge all {mergeableTogether.length}
                  </Button>
                )}
              </div>

              <div className="space-y-2">
                {groups.map((group) => {
                  const key = groupKey(group);
                  const outcome = outcomes[key];
                  const merged = isMerged(group);
                  const outdated = outdatedGroups.has(group);

                  return (
                    <div key={key} className="min-w-0 rounded-md border p-3">
                      <div className={merged ? "opacity-60" : ""}>
                        <div className="mb-2 flex min-w-0 items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5">
                            <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                              Tier {group.tier}
                            </Badge>
                            <span className="text-xs text-muted-foreground">
                              confidence {group.confidence.toFixed(2)}
                            </span>
                          </div>
                          {merged ? (
                            <span
                              id={resultId(key)}
                              tabIndex={-1}
                              aria-describedby={outcome.leftOut ? `${resultId(key)}-left-out` : undefined}
                              className="flex items-center gap-1 text-xs text-success"
                            >
                              <Check className="h-3 w-3" />
                              {outcome.detail}
                            </span>
                          ) : (
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 text-xs"
                              onClick={() => mergeGroups([group])}
                              disabled={busy || outdated}
                            >
                              {pendingKeySet.has(key) ? (
                                <Loader2 className="mr-1.5 h-3 w-3 animate-spin" />
                              ) : (
                                <ArrowRight className="mr-1.5 h-3 w-3" />
                              )}
                              Merge
                            </Button>
                          )}
                        </div>

                        <div className="space-y-1.5">
                          {group.members.map((member) => (
                            <MemberRow key={member.contactId} member={member} />
                          ))}
                        </div>

                        <p className="mt-2 text-[11px] text-muted-foreground">
                          {group.reason}
                        </p>

                        {outdated && !isChanged(group) && (
                          <p className="mt-1 text-[11px] text-muted-foreground">
                            One of these contacts was just merged, or its group has changed. Scan again to
                            decide about the rest.
                          </p>
                        )}

                        {outcome && !merged && (
                          <p id={resultId(key)} tabIndex={-1} className="mt-1 text-[11px] text-destructive">{outcome.detail}</p>
                        )}
                      </div>
                      {outcome?.leftOut ? <LeftOutJobs id={`${resultId(key)}-left-out`} leftOut={outcome.leftOut} /> : null}
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
