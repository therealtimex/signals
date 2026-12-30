"use client";

import { useId, useState } from "react";
import Link from "next/link";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { formatWebsiteLabel } from "@/lib/contact-detail-format";
import { formatDay, formatEmploymentPeriod } from "@/lib/employment-period";
import type { NotLinkedAgain } from "@/hooks/use-link-again";
import type { RejectedOnPage } from "@/lib/orgs/rejected-links";

/** How many are shown before "Show all". */
const FIRST = 3;

type LinkAgainProps = {
  /** While it is, the buttons do nothing. They keep the focus. */
  isBusy: boolean;
  onLinkAgain?: (company: RejectedOnPage) => void;
};

function RejectedCompanyRow({ company, isBusy, onLinkAgain }: LinkAgainProps & { company: RejectedOnPage }) {
  const { orgId, orgName, reason, pages, rejectedAt, isByAgent, isPrivate, jobs } = company;
  return (
    <li className="flex flex-wrap items-start justify-between gap-3 py-3 first:pt-0 last:pb-0">
      <div className="min-w-0 flex-1 basis-60 space-y-1 text-sm wrap-anywhere">
        <p>
          <Link href={`/dashboard/organizations/${orgId}`} className="font-medium text-primary hover:underline">{orgName}</Link>
          {isPrivate ? <Badge variant="outline" className="ml-2">Private</Badge> : null}
        </p>
        <p className="text-xs text-muted-foreground">Rejected {isByAgent ? "by an agent " : ""}on {formatDay(rejectedAt)}</p>
        <p className="whitespace-pre-wrap">Reason: {reason}</p>
        {jobs.map((job) => (
          <p key={JSON.stringify(job)} className="text-muted-foreground">
            Removed: {job.title || "Role not recorded"} · {formatEmploymentPeriod(job)}
            {job.scope === "local_only" && !isPrivate ? <Badge variant="outline" className="ml-2">Private</Badge> : null}
          </p>
        ))}
        {pages.length > 0 ? (
          <p className="text-muted-foreground">
            Pages:{" "}
            {pages.map((page, index) => (
              <span key={page}>
                {index > 0 ? ", " : ""}
                <a href={page} target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">{formatWebsiteLabel(page)}</a>
              </span>
            ))}
          </p>
        ) : null}
      </div>
      {onLinkAgain ? (
        <Button
          variant="outline"
          size="sm"
          className="aria-disabled:opacity-50"
          aria-label={`Link again: ${orgName}`}
          aria-disabled={isBusy}
          onClick={() => { if (!isBusy) onLinkAgain(company); }}
        >
          Link again
        </Button>
      ) : null}
    </li>
  );
}

/** The companies that are rejected for a contact (#747). Without `onLinkAgain` they can only be read. */
export function ContactRejectedCompanies({ contactName, companies, error, isBusy, onLinkAgain }: LinkAgainProps & {
  contactName: string;
  companies: RejectedOnPage[];
  error: NotLinkedAgain | null;
}) {
  const listId = useId();
  const [isOpen, setIsOpen] = useState(false);
  if (companies.length === 0) return null;
  return (
    <Card data-contact-detail-section="rejected-companies">
      <CardHeader>
        <CardTitle>Rejected companies</CardTitle>
        <CardDescription>
          Signals normally doesn&apos;t add these to {contactName} again, unless research finds a page that isn&apos;t listed here.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <ul id={listId} className="divide-y">
          {(isOpen ? companies : companies.slice(0, FIRST)).map((company) => (
            <RejectedCompanyRow key={company.orgId} company={company} isBusy={isBusy} onLinkAgain={onLinkAgain} />
          ))}
        </ul>
        {companies.length > FIRST ? (
          <Button variant="outline" size="sm" aria-expanded={isOpen} aria-controls={listId} onClick={() => setIsOpen(!isOpen)}>
            {isOpen ? "Show less" : `Show all ${companies.length}`}
          </Button>
        ) : null}
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error.text}
            {error.keptContactId ? (
              <>{" "}<Link href={`/dashboard/contacts/${error.keptContactId}`} className="font-medium underline">Open the contact that was kept</Link></>
            ) : null}
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}
