"use client";

import type { Ref } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import type { BulkAction, BulkReport, BulkResult } from "./quarantine-bulk-api";
import {
  countCandidates,
  describeAlsoPromoted,
  PROMOTION_BLOCKER_LABELS,
} from "./quarantine-utils";

const NAMED_ROWS = 20;

const DONE_OUTCOME = {
  dismiss: "dismissed",
  reopen: "reopened",
  promote: "promoted",
} as const satisfies Record<BulkAction, BulkResult["outcome"]>;

function describeResult(result: BulkResult, action: BulkAction): string {
  switch (result.outcome) {
    case "dismissed":
      return "dismissed";
    case "reopened":
      return "reopened";
    case "unchanged":
      return action === "dismiss" ? "was already dismissed" : "was already open";
    case "already_promoted":
      return "not changed; it was already promoted";
    case "changed":
      return "not changed; the row changed after you selected it";
    case "not_found":
      return "not changed; the row no longer exists";
    case "promoted":
      return result.alsoPromoted?.length
        ? `promoted, and with it ${describeAlsoPromoted(result.alsoPromoted)}`
        : "promoted";
    case "promoted_together":
      return `promoted together with ${result.togetherWith}; same LinkedIn profile, one contact`;
    case "left_out":
      return `left out; ${result.blocker ? PROMOTION_BLOCKER_LABELS[result.blocker] : "it can't be promoted"}`;
    case "failed":
      return `not promoted; ${result.message}`;
  }
}

function ResultRow({ result, action }: { result: BulkResult; action: BulkAction }) {
  const contactId = "contactId" in result ? result.contactId : null;
  return (
    <li>
      <span className="font-medium text-foreground">{result.name ?? "Unknown candidate"}</span>
      {": "}
      {describeResult(result, action)}
      {contactId ? (
        <>
          {" "}
          <Link
            href={`/dashboard/contacts/${contactId}`}
            aria-label={`View contact for ${result.name}`}
            className="text-primary hover:underline"
          >
            View contact
          </Link>
        </>
      ) : null}
    </li>
  );
}

/** What happened to each row. It stays until the person closes it, changes the filter or starts another bulk action. */
export function QuarantineBulkReport({
  report,
  onClose,
  ref,
}: {
  report: BulkReport;
  onClose: () => void;
  ref: Ref<HTMLDivElement>;
}) {
  const { action, results, error, unconfirmed } = report;
  const isDone = ({ outcome }: BulkResult) =>
    outcome === DONE_OUTCOME[action] || outcome === "promoted_together";
  const done = results.filter(isDone);
  const others = results.filter((result) => !isDone(result));
  // A promotion makes contacts, so every row is listed. The others only name what wasn't done.
  const listed = action === "promote" ? results : others.slice(0, NAMED_ROWS);
  const hidden = action === "promote" ? 0 : others.length - listed.length;
  return (
    <Card
      ref={ref}
      tabIndex={-1}
      role="region"
      aria-label="Result of the last bulk action"
      className="gap-2 p-4 text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
    >
      <div className="flex items-start justify-between gap-3">
        <p className="font-medium">
          {countCandidates(done.length)} {DONE_OUTCOME[action]}
          {others.length > 0
            ? `, ${others.length.toLocaleString("en-US")} left as ${others.length === 1 ? "it was" : "they were"}`
            : ""}
        </p>
        <Button size="sm" variant="ghost" onClick={onClose}>Close result</Button>
      </div>
      {error ? (
        <p role="alert" className="text-destructive">
          {countCandidates(unconfirmed)} not confirmed ({error}). Check the
          list before you try again.
        </p>
      ) : null}
      {listed.length > 0 ? (
        <ul className="space-y-1 text-muted-foreground">
          {listed.map((result) => <ResultRow key={result.id} result={result} action={action} />)}
        </ul>
      ) : null}
      {hidden > 0 ? (
        <p className="text-muted-foreground">and {hidden.toLocaleString("en-US")} more</p>
      ) : null}
    </Card>
  );
}
