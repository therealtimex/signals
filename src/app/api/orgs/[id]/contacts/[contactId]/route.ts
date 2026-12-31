import { and, eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db/client";
import { contactEmployments } from "@/lib/db/schema";
import {
  deleteContactEmployment,
  updateContactEmployment,
} from "@/lib/db/queries/contact-employments";
import { getOrgById, recalcOrgEnrichment } from "@/lib/db/queries/orgs";
import { listOrgEmployments, listOrgPeople } from "@/lib/db/queries/org-people";
import { logUnlinked, removeWorksAtEdges } from "@/lib/orgs/rejected-links";

const updateSchema = z.object({
  title: z.string().trim().max(500).nullable().optional(),
  isCurrent: z.boolean().optional(),
  endedAt: z.number().int().nullable().optional(),
});

function employments(orgId: string, contactId: string) {
  return db
    .select()
    .from(contactEmployments)
    .where(
      and(
        eq(contactEmployments.orgId, orgId),
        eq(contactEmployments.contactId, contactId),
      ),
    )
    .all();
}

/** The person comes from shared entries, and a private job with what the call sent, unless `includeLocalOnly=true`. */
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; contactId: string }> },
) {
  const { id, contactId } = await params;
  const org = getOrgById(id);
  if (!org) return NextResponse.json({ error: "Company not found" }, { status: 404 });
  const existing = employments(id, contactId).sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent))[0];
  if (!existing) return NextResponse.json({ error: "Employment not found" }, { status: 404 });
  const sent = updateSchema.parse(await req.json());
  updateContactEmployment(existing.id, sent);
  recalcOrgEnrichment(id);
  const includeLocalOnly = new URL(req.url).searchParams.get("includeLocalOnly") === "true";
  const person = listOrgPeople(id, {
    employment: "all", pageSize: Number.MAX_SAFE_INTEGER, includeLocalOnly, sharedEmailsOnly: true, alsoJobId: existing.id,
  }).data.find((row) => row.employment.id === existing.id);
  if (!person || includeLocalOnly || (existing.scope === "shared" && org.scope === "shared")) return NextResponse.json(person);
  const { worksAtTitle: _stored, ...shown } = person;
  return NextResponse.json({
    ...shown,
    ...(sent.title === undefined ? {} : { worksAtTitle: sent.title }),
    employment: { ...sent, id: existing.id, scope: existing.scope, redacted: true },
  });
}

/** Also removes a shared `works_at` link of somebody without a job there: the page lists that person, too. */
export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string; contactId: string }> },
) {
  const { id, contactId } = await params;
  const jobs = employments(id, contactId);
  const rows = jobs.length > 0 ? jobs : listOrgEmployments(id).filter((row) => row.contactId === contactId);
  if (rows.length === 0) return NextResponse.json({ error: "Employment not found" }, { status: 404 });
  for (const row of jobs) deleteContactEmployment(row.id);
  if (jobs.length === 0) removeWorksAtEdges({ contactId, orgId: id });
  recalcOrgEnrichment(id);
  logUnlinked({ orgId: id, contactId, mode: "remove", by: "person", jobs: rows });
  return new NextResponse(null, { status: 204 });
}
