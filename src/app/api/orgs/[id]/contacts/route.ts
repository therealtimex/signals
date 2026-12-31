import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getOrgById, recalcOrgEnrichment } from "@/lib/db/queries/orgs";
import { getContactById } from "@/lib/db/queries/contacts";
import { createContactEmployment, findRepeatedJob, listCurrentJobsAt } from "@/lib/db/queries/contact-employments";
import { listOrgPeople } from "@/lib/db/queries/org-people";
import { logOrgActivity } from "@/lib/db/queries/org-activities";
import { checkRejection, describeRejection } from "@/lib/orgs/rejected-links";

const linkSchema = z.object({
  contactId: z.string().min(1),
  title: z.string().trim().max(500).nullable().optional(),
  isCurrent: z.boolean().optional(),
  startedAt: z.number().int().nullable().optional(),
  /** Sent by the form: a person's hand brings a rejected company back (#747). */
  createdVia: z.literal("manual").optional().catch(undefined),
});

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const org = getOrgById(id);
  if (!org) {
    return NextResponse.json({ error: "Organization not found" }, { status: 404 });
  }

  const search = new URL(req.url).searchParams;
  const includeLocalOnly = search.get("includeLocalOnly") === "true";
  if (org.scope === "local_only" && !includeLocalOnly) return NextResponse.json({ data: [], total: 0, redacted: true });
  const result = listOrgPeople(id, {
    q: search.get("q") ?? undefined,
    employment: (search.get("employment") as "current" | "former" | "all") ?? undefined,
    band: (search.get("band") as "unknown" | "weak" | "moderate" | "strong") ?? undefined,
    sort: (search.get("sort") as "name" | "strength" | "lastInteraction" | "title") ?? undefined,
    dir: (search.get("dir") as "asc" | "desc") ?? undefined,
    page: Number(search.get("page") ?? 1),
    pageSize: Number(search.get("pageSize") ?? 25),
    includeLocalOnly,
    sharedEmailsOnly: true,
  });
  return NextResponse.json(result);
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  if (!getOrgById(id)) return NextResponse.json({ error: "Company not found" }, { status: 404 });
  const body = linkSchema.parse(await req.json());
  // The company page asks for private addresses, too: it is the user's own screen.
  const sharedEmailsOnly = new URL(req.url).searchParams.get("includeLocalOnly") !== "true";
  if (!getContactById(body.contactId)) {
    return NextResponse.json({ error: "Contact not found" }, { status: 404 });
  }
  const pair = { contactId: body.contactId, orgId: id };
  const isByHand = body.createdVia === "manual";
  const rejectedCompany = checkRejection(pair, { showPrivate: isByHand, isByHand });
  if (rejectedCompany) {
    return NextResponse.json({ changed: false, rejectedCompany, message: describeRejection(rejectedCompany) });
  }
  const current = listCurrentJobsAt(body.contactId, id);
  if (current.length > 0 && (body.isCurrent ?? true)) {
    const job = findRepeatedJob(current.filter(({ scope }) => scope === "shared"), body);
    const row = job && listOrgPeople(id, { pageSize: Number.MAX_SAFE_INTEGER, sharedEmailsOnly }).data
      .find((person) => person.employment.id === job.id);
    if (row) return NextResponse.json(row);
    return NextResponse.json(
      { error: "A current employment already exists", code: "CONFLICT" },
      { status: 409 },
    );
  }
  const created = createContactEmployment({
    contactId: body.contactId,
    orgId: id,
    title: body.title,
    startedAt: body.startedAt,
    isCurrent: body.isCurrent ?? true,
    source: isByHand ? "manual:link_contact_to_org" : "api:link_contact_to_org",
  });
  recalcOrgEnrichment(id);
  logOrgActivity({
    orgId: id,
    contactId: body.contactId,
    activityType: "contact_linked",
    title: "Person linked to company",
    source: "manual:link_contact_to_org",
    dedupeKey: `contact_linked:${id}:${body.contactId}:${Date.now()}`,
  });
  const person = listOrgPeople(id, { employment: "all", pageSize: Number.MAX_SAFE_INTEGER, sharedEmailsOnly }).data.find(
    (row) => row.employment.id === created.id,
  );
  return NextResponse.json(person, { status: 201 });
}
