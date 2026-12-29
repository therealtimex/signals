import type { ReactNode } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, ChevronRight } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { CONTACT_FIT_TIER_ENUM } from "@/lib/contact-fit";
import { CONTACT_GAP_LABELS, CONTACT_GAPS } from "@/lib/contacts/gaps";
import { FIT_TIER_LABELS } from "@/lib/contacts/list-filters";
import { EVIDENCE_KINDS, type EvidenceKind } from "@/lib/contacts/evidence-states";
import type { Platform } from "@/lib/db/platforms";
import { nicheCompaniesHref, nicheContactsHref } from "@/lib/niches/niche-page";
import { reportNiche } from "@/lib/niches/niche-report";
import { ORG_NICHE_LINK_LABELS, ORG_NICHE_LINKS } from "@/lib/orgs/org-list-filters";
import { PLATFORM_DISPLAY_NAMES, PLATFORM_SHORT_LABELS } from "@/lib/platforms/capabilities";

const EVIDENCE_LABELS: Record<EvidenceKind, string> = {
  identity: "Accounts", company: "Current companies", title: "Job titles", niche: "Memberships in this niche", org_profile: "Company profiles",
};

type CountProps = { label: string; count: number; href?: string };

/** One count, with an arrow and as a link when there is a list of the people or companies that it counts. */
function Count({ label, count, href }: CountProps) {
  const content = (
    <>
      <span className="min-w-0 break-words">{label}</span>
      <span className="ml-auto tabular-nums font-medium">{count.toLocaleString("en")}</span>
      {href ? <ChevronRight className={`size-4 shrink-0 text-muted-foreground ${count > 0 ? "" : "invisible"}`} aria-hidden /> : null}
    </>
  );
  const row = "flex items-center gap-2 rounded-md px-2 py-1.5 text-sm";
  return href && count > 0 ? (
    <Link href={href} prefetch={false} data-count={label} className={`${row} underline-offset-4 hover:bg-muted hover:underline`}>{content}</Link>
  ) : (
    <div data-count={label} className={count > 0 ? row : `${row} text-muted-foreground`}>{content}</div>
  );
}

function CountCard({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{title}</CardTitle>
        {description ? <CardDescription>{description}</CardDescription> : null}
      </CardHeader>
      <CardContent className="space-y-0.5">{children}</CardContent>
    </Card>
  );
}

export default async function NichePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // Private niches and memberships stay out, as in the lists behind the counts. There, private addresses and jobs count.
  const { niche, contacts, companies, tags, tagCount, memberships, evidence } = await reportNiche({ nicheId: id, privateValuesCount: true });
  if (!niche) notFound();
  const people = (filters?: Record<string, string>) => nicheContactsHref(id, filters);
  const { sources, sourceCount, withoutSource } = memberships;

  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <Link href={nicheCompaniesHref(id)} className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:underline">
          <ArrowLeft className="size-4" aria-hidden />
          Companies in this niche
        </Link>
        <h1 className="text-heading-1 break-words">{niche.name}</h1>
        <p className="text-muted-foreground">
          Who belongs to this niche, and what is missing. Press a line with an arrow to see the list behind it. Niches, memberships and companies marked as private don’t count here.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        <CountCard title="People" description="Members of the niche, without archived contacts">
          <Count label="All people" count={contacts.total} href={people()} />
          {CONTACT_FIT_TIER_ENUM.map((tier) => (
            <Count key={tier} label={`Fit: ${FIT_TIER_LABELS[tier]}`} count={contacts.fit[tier]} href={people({ fitTier: tier })} />
          ))}
        </CountCard>
        <CountCard title="What is missing" description="People without it, as on the Contacts page. A private address or job counts as there.">
          {CONTACT_GAPS.map((gap) => (
            <Count key={gap} label={`Missing: ${CONTACT_GAP_LABELS[gap]}`} count={contacts.missing[gap]} href={people({ missing: gap })} />
          ))}
        </CountCard>
        <CountCard title="Companies" description="Members of the niche, and companies where a member has a current job stored in Signals. A company can be both. A private job doesn’t count here.">
          <Count label="All companies" count={companies.total} href={nicheCompaniesHref(id)} />
          {ORG_NICHE_LINKS.map((link) => (
            <Count key={link} label={ORG_NICHE_LINK_LABELS[link]} count={companies[link]} href={nicheCompaniesHref(id, { link })} />
          ))}
          <Count label="Missing: Domain" count={companies.missing.domain} href={nicheCompaniesHref(id, { missing: "domain" })} />
        </CountCard>
        <CountCard title="Accounts" description="People with an account on each platform">
          {Object.entries(contacts.accounts).map(([platform, count]) => (
            <Count key={platform} label={PLATFORM_DISPLAY_NAMES[platform as Platform] ?? PLATFORM_SHORT_LABELS[platform as Platform] ?? platform} count={count} href={people({ platform })} />
          ))}
          {Object.keys(contacts.accounts).length === 0 ? <p className="px-2 text-sm text-muted-foreground">No accounts yet.</p> : null}
        </CountCard>
        <CountCard title="Tags" description="People with each tag">
          {tags.map(({ tag, contacts: count }) => <Count key={tag} label={tag} count={count} />)}
          {tagCount === 0 ? <p className="px-2 text-sm text-muted-foreground">No tags yet.</p> : null}
          {tagCount > tags.length ? <p className="px-2 pt-2 text-xs text-muted-foreground">The {tags.length} most frequent of {tagCount} tags.</p> : null}
        </CountCard>
        <CountCard title="Evidence" description="How many of these statements about the people have a web page as evidence. Private ones don’t count.">
          {EVIDENCE_KINDS.map((kind) => {
            const states = Object.values(evidence?.[kind] ?? {});
            const sum = (key: "total" | "withPage") => states.reduce((total, count) => total + count[key], 0).toLocaleString("en");
            return (
              <div key={kind} className="flex items-center justify-between gap-4 px-2 py-1.5 text-sm">
                <span>{EVIDENCE_LABELS[kind]}</span>
                <span className="tabular-nums">{sum("withPage")} of {sum("total")}</span>
              </div>
            );
          })}
        </CountCard>
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Where the memberships come from</CardTitle>
            <CardDescription>The source as it is stored with each membership</CardDescription>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow><TableHead>Source</TableHead><TableHead className="text-right">People</TableHead><TableHead className="text-right">Companies</TableHead></TableRow>
              </TableHeader>
              <TableBody>
                {[...sources, { source: null, ...withoutSource }].map(({ source, contacts: members, companies: orgs }) => (
                  <TableRow key={source === null ? "none" : `source:${source}`}>
                    <TableCell className="whitespace-normal break-all">{source ?? <span className="text-muted-foreground">No source stored</span>}</TableCell>
                    <TableCell className="text-right tabular-nums">{members.toLocaleString("en")}</TableCell>
                    <TableCell className="text-right tabular-nums">{orgs.toLocaleString("en")}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            {sourceCount > sources.length ? <p className="pt-2 text-xs text-muted-foreground">The {sources.length} most frequent of {sourceCount} sources.</p> : null}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
