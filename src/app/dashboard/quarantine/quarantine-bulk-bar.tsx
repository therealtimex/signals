"use client";

import { useRef } from "react";
import { RotateCcw, UserCheck, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import type { SnowballCandidateRef } from "@/lib/workflows/snowball-candidates";
import type { BulkAction, BulkResult } from "./quarantine-bulk-api";
import { PromoteConfirmDialog, ReviewConfirmDialog } from "./quarantine-bulk-dialogs";
import { QuarantineBulkReport } from "./quarantine-bulk-report";
import { countCandidates, type PromotePreview } from "./quarantine-utils";
import type { QuarantineBulk } from "./use-quarantine-bulk";

const MAX_PROMOTE = 100;

function leftOutResults(preview: PromotePreview): BulkResult[] {
  return preview.leftOut.map(({ candidate, blocker }) => ({
    id: candidate.id,
    name: candidate.proposedName,
    status: candidate.status,
    outcome: "left_out",
    blocker,
  }));
}

function promoteHint(selectedAll: boolean, count: number): string | null {
  if (selectedAll) return "To promote, clear the selection and tick each person yourself.";
  if (count > MAX_PROMOTE) return `You can promote up to ${MAX_PROMOTE} candidates at a time.`;
  return null;
}

function BulkActions({
  open,
  dismissed,
  hint,
  busy,
  onAction,
}: {
  open: number;
  dismissed: number;
  hint: string | null;
  busy: boolean;
  onAction: (action: BulkAction) => void;
}) {
  return (
    <>
      {open > 0 ? (
        <>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => onAction("dismiss")}>
            Dismiss {open.toLocaleString("en-US")}
          </Button>
          <Button
            size="sm"
            disabled={busy || hint !== null}
            aria-describedby={hint ? "quarantine-promote-hint" : undefined}
            onClick={() => onAction("promote")}
          >
            <UserCheck /> Promote{hint ? "" : ` ${open}`}
          </Button>
        </>
      ) : null}
      {dismissed > 0 ? (
        <Button size="sm" variant="outline" disabled={busy} onClick={() => onAction("reopen")}>
          <RotateCcw /> Reopen {dismissed.toLocaleString("en-US")}
        </Button>
      ) : null}
    </>
  );
}

function BulkConfirmation({
  bulk,
  open,
  dismissed,
  onClosed,
}: {
  bulk: QuarantineBulk;
  open: SnowballCandidateRef[];
  dismissed: SnowballCandidateRef[];
  onClosed: () => void;
}) {
  const { state, dispatch, run } = bulk;
  const controls = {
    busy: state.busy,
    onCancel: () => dispatch({ type: "confirm", action: null }),
    onClosed,
  };
  if (state.confirming === "promote") {
    return (
      <PromoteConfirmDialog
        {...controls}
        candidates={[...state.picked.values()].filter(({ status }) =>
          status === "identity_unverified"
        )}
        onConfirm={(preview) => void run(
          "promote",
          preview.ready.map(({ candidate }) => candidate),
          leftOutResults(preview),
        )}
      />
    );
  }
  if (state.confirming === null) return null;
  const action = state.confirming;
  const rows = action === "dismiss" ? open : dismissed;
  return (
    <ReviewConfirmDialog
      {...controls}
      action={action}
      count={rows.length}
      onConfirm={() => void run(action, rows)}
    />
  );
}

export function QuarantineBulkBar({
  bulk,
  selectableTotal,
}: {
  bulk: QuarantineBulk;
  selectableTotal: number;
}) {
  const { state, dispatch, selectAllMatching } = bulk;
  const reportRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const selected = [...state.rows.values()];
  const open = selected.filter(({ status }) => status === "identity_unverified");
  const dismissed = selected.filter(({ status }) => status === "dismissed");
  const hint = open.length > 0 ? promoteHint(state.selectedAll, open.length) : null;
  if (selectableTotal === 0 && selected.length === 0 && !state.report) return null;

  return (
    <div className="space-y-3">
      <Card
        ref={barRef}
        tabIndex={-1}
        role="region"
        aria-label="Selected candidates"
        className="gap-2 p-3 outline-none"
      >
        <div className="flex flex-wrap items-center gap-2">
          <p aria-live="polite" className="mr-auto text-sm">
            {selected.length === 0
              ? "No candidates selected"
              : `${countCandidates(selected.length)} selected`}
          </p>
          {selectableTotal > 0 && !state.selectedAll ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={state.busy}
              onClick={() => void selectAllMatching()}
            >
              Select all {selectableTotal.toLocaleString("en-US")} that match
            </Button>
          ) : null}
          {selected.length > 0 ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={state.busy}
              onClick={() => {
                dispatch({ type: "clear" });
                barRef.current?.focus();
              }}
            >
              <X /> Clear selection
            </Button>
          ) : null}
          <BulkActions
            open={open.length}
            dismissed={dismissed.length}
            hint={hint}
            busy={state.busy}
            onAction={(action) => dispatch({ type: "confirm", action })}
          />
        </div>
        {hint ? (
          <p id="quarantine-promote-hint" className="text-xs text-muted-foreground">{hint}</p>
        ) : null}
        {state.error ? (
          <p role="alert" className="text-sm text-destructive">{state.error}</p>
        ) : null}
      </Card>
      {state.report ? (
        <QuarantineBulkReport
          ref={reportRef}
          report={state.report}
          onClose={() => {
            dispatch({ type: "close-report" });
            barRef.current?.focus();
          }}
        />
      ) : null}
      <BulkConfirmation
        bulk={bulk}
        open={open}
        dismissed={dismissed}
        onClosed={() => (reportRef.current ?? barRef.current)?.focus()}
      />
    </div>
  );
}
