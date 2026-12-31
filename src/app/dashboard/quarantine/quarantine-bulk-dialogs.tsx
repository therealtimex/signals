"use client";

import { useState } from "react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import {
  buildPromotePreview,
  countCandidates,
  PROMOTION_BLOCKER_LABELS,
  type PromotePreview,
} from "./quarantine-utils";
import type { QuarantineCandidateItem } from "./types";

type DialogControls = {
  busy: boolean;
  onCancel: () => void;
  /** Moves the focus to what the person needs next, since the button may be gone. */
  onClosed: () => void;
};

function BulkDialog({
  busy,
  onCancel,
  onClosed,
  className,
  children,
}: DialogControls & { className?: string; children: React.ReactNode }) {
  return (
    <AlertDialog open onOpenChange={(open) => {
      if (!open && !busy) onCancel();
    }}>
      <AlertDialogContent
        className={className}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          onClosed();
        }}
      >
        {children}
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function ReviewConfirmDialog({
  action,
  count,
  onConfirm,
  ...controls
}: DialogControls & {
  action: "dismiss" | "reopen";
  count: number;
  onConfirm: () => void;
}) {
  const dismiss = action === "dismiss";
  return (
    <BulkDialog {...controls}>
      <AlertDialogHeader>
        <AlertDialogTitle>
          {dismiss ? "Dismiss" : "Reopen"} {countCandidates(count)}?
        </AlertDialogTitle>
        <AlertDialogDescription>
          {dismiss
            ? "They leave the queue. You can reopen them from Dismissed at any time."
            : "They are no longer dismissed. Those who aren't in your contacts need verification again."}
        </AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel disabled={controls.busy}>Cancel</AlertDialogCancel>
        <Button disabled={controls.busy} onClick={onConfirm}>
          {controls.busy ? "Working…" : `${dismiss ? "Dismiss" : "Reopen"} ${countCandidates(count)}`}
        </Button>
      </AlertDialogFooter>
    </BulkDialog>
  );
}

function PromoteRow({ candidate, notes }: PromotePreview["ready"][number]) {
  return (
    <li className="space-y-0.5 p-3 text-sm">
      <p className="font-medium">{candidate.proposedName}</p>
      <p className="text-muted-foreground">{candidate.proposedCompany || "No company"}</p>
      <a
        href={candidate.profileUrl}
        target="_blank"
        rel="noreferrer"
        className="block break-all text-xs text-primary hover:underline"
      >
        {candidate.profileUrl}
      </a>
      {notes.map((note) => <p key={note} className="text-xs text-warning">{note}</p>)}
    </li>
  );
}

export function PromoteConfirmDialog({
  candidates,
  onConfirm,
  ...controls
}: DialogControls & {
  candidates: QuarantineCandidateItem[];
  onConfirm: (preview: PromotePreview) => void;
}) {
  const [confirmed, setConfirmed] = useState(false);
  const preview = buildPromotePreview(candidates);
  const count = preview.ready.length;
  return (
    <BulkDialog {...controls} className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
      <AlertDialogHeader>
        <AlertDialogTitle>Promote {countCandidates(count)}?</AlertDialogTitle>
        <AlertDialogDescription>
          {preview.summary}{count > 0 ? " This can't be undone from Quarantine." : null}
        </AlertDialogDescription>
      </AlertDialogHeader>
      {count > 0 ? (
        <ul aria-label="Candidates to promote" className="min-w-0 divide-y rounded-lg border">
          {preview.ready.map((row) => <PromoteRow key={row.candidate.id} {...row} />)}
        </ul>
      ) : null}
      {preview.leftOut.length > 0 ? (
        <section className="min-w-0 rounded-lg border border-warning/30 bg-warning/5 p-3 text-sm">
          <h3 className="font-medium">Left out: {countCandidates(preview.leftOut.length)}</h3>
          <ul aria-label="Candidates left out" className="mt-1 space-y-1 text-muted-foreground">
            {preview.leftOut.map(({ candidate, blocker }) => (
              <li key={candidate.id}>
                {candidate.proposedName}: {PROMOTION_BLOCKER_LABELS[blocker]}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {count > 0 ? (
        <Label htmlFor="quarantine-bulk-promote-confirm" className="items-start">
          <Checkbox
            id="quarantine-bulk-promote-confirm"
            checked={confirmed}
            disabled={controls.busy}
            onCheckedChange={(checked) => setConfirmed(checked === true)}
            className="mt-0.5"
          />
          <span className="text-sm font-normal leading-5">
            I opened each of these LinkedIn profiles and confirm these identities
          </span>
        </Label>
      ) : null}
      <AlertDialogFooter>
        <AlertDialogCancel disabled={controls.busy}>Cancel</AlertDialogCancel>
        <Button
          disabled={controls.busy || !confirmed || count === 0}
          onClick={() => onConfirm(preview)}
        >
          {controls.busy ? "Working…" : `Promote ${countCandidates(count)}`}
        </Button>
      </AlertDialogFooter>
    </BulkDialog>
  );
}
