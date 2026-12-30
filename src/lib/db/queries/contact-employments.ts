import { eq, and, desc, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db, type DbRunner } from "@/lib/db/client";
import { recalcContactEnrichment } from "@/lib/db/contact-enrichment-recalc";
import { noteAfterWrite, noteOfNewRow, noteOfOwnTitle } from "@/lib/db/import-notes";
import { projectWorksAtFromEmployments } from "@/lib/db/employment-works-at-projection";
import { pickCurrentEmployment, readEmploymentsAsStored } from "@/lib/db/queries/current-employment";
import { getOrgById } from "@/lib/db/queries/orgs";
import { contactEmployments, contacts } from "@/lib/db/schema";
import type { ContactEmployment, NewContactEmployment } from "@/lib/db/types";
import { restoreOrgInUse } from "@/lib/orgs/archive";

export type ContactEmploymentWithOrg = ContactEmployment & { orgName: string };

export type CreateContactEmploymentInput = {
  contactId: string;
  orgId: string;
  title?: string | null;
  startedAt?: number | null;
  endedAt?: number | null;
  isCurrent?: boolean;
  scope?: "shared" | "local_only";
  source: string;
  metadata?: Record<string, unknown>;
};

export type UpdateContactEmploymentInput = {
  orgId?: string;
  title?: string | null;
  startedAt?: number | null;
  endedAt?: number | null;
  isCurrent?: boolean;
  scope?: "shared" | "local_only";
  metadata?: Record<string, unknown>;
  /** The tag of the import that writes. Without it, the values count as decided here (`import-notes`). */
  source?: string;
};

function nowUnix(): number {
  return Math.floor(Date.now() / 1000);
}

export function afterEmploymentMutation(contactId: string): void {
  recalcContactEnrichment(contactId);
  projectWorksAtFromEmployments(contactId);
}

export type EmploymentVisibility = "shared" | "all";

export function isSharedEmployment(employment: ContactEmployment): boolean {
  if (employment.scope !== "shared") return false;
  const org = getOrgById(employment.orgId);
  return org?.scope === "shared";
}

function filterEmploymentsByVisibility(
  rows: ContactEmployment[],
  visibility: EmploymentVisibility,
): ContactEmployment[] {
  if (visibility === "all") return rows;
  return rows.filter(isSharedEmployment);
}

export function listContactEmployments(contactId: string): ContactEmployment[] {
  return db
    .select()
    .from(contactEmployments)
    .where(eq(contactEmployments.contactId, contactId))
    .orderBy(desc(contactEmployments.isCurrent), desc(contactEmployments.startedAt), desc(contactEmployments.createdAt))
    .all();
}

export function getContactEmploymentById(id: string): ContactEmployment | undefined {
  return db.select().from(contactEmployments).where(eq(contactEmployments.id, id)).get();
}

/** Career summary from structured employments (not scalar projection columns). */
export function resolveContactCareerSummary(
  contactId: string,
  opts?: { visibility?: EmploymentVisibility },
): {
  company: string | null;
  title: string | null;
} {
  const current = resolveCurrentEmployment(contactId, {
    visibility: opts?.visibility ?? "shared",
  });
  return {
    company: current?.orgName?.trim() || null,
    title: current?.title ?? null,
  };
}

/** The contact's current employment, the one `get_contact` shows (`pickCurrentEmployment`). */
export function resolveCurrentEmployment(
  contactId: string,
  opts?: { visibility?: EmploymentVisibility },
): ContactEmploymentWithOrg | undefined {
  const visibility = opts?.visibility ?? "all";
  const employment = pickCurrentEmployment(
    filterEmploymentsByVisibility(readEmploymentsAsStored([contactId]), visibility),
  );
  if (!employment) return undefined;

  const org = getOrgById(employment.orgId);
  return { ...employment, orgName: org?.name ?? "" };
}

/**
 * Among a contact's current `works_at` candidates, the one whose org is the current employment
 * by the career-summary rule (latest startedAt, then createdAt, shared scope), so a reader's org
 * agrees with `contact.company`. Falls back to the first candidate, in the caller's order, when
 * that employment has no candidate edge (a legacy edge without an employment row, say).
 */
export function pickCurrentEmployerCandidate<T>(
  contactId: string,
  candidates: T[],
  orgIdOf: (candidate: T) => string,
): T | undefined {
  if (candidates.length <= 1) return candidates[0];
  const preferred = resolveCurrentEmployment(contactId, { visibility: "shared" })?.orgId;
  return candidates.find((candidate) => orgIdOf(candidate) === preferred) ?? candidates[0];
}

export function createContactEmployment(input: CreateContactEmploymentInput): ContactEmployment {
  const contact = db.select().from(contacts).where(eq(contacts.id, input.contactId)).get();
  if (!contact) {
    throw new Error(`Contact not found: ${input.contactId}`);
  }

  const org = getOrgById(input.orgId);
  if (!org) {
    throw new Error(`Organization not found: ${input.orgId}`);
  }

  const id = nanoid();
  const now = nowUnix();

  db.insert(contactEmployments)
    .values({
      id,
      contactId: input.contactId,
      orgId: input.orgId,
      title: input.title ?? null,
      startedAt: input.startedAt ?? null,
      endedAt: input.endedAt ?? null,
      isCurrent: input.isCurrent ?? true,
      scope: input.scope ?? "shared",
      source: input.source,
      metadata: noteOfNewRow(input.metadata, { title: input.title ?? null, isPicked: input.isCurrent ?? true }, input.source),
      createdAt: now,
      updatedAt: now,
    } satisfies Omit<NewContactEmployment, "id"> & { id: string })
    .run();

  if ((input.scope ?? "shared") === "shared") restoreOrgInUse(input.orgId, "Somebody was linked", { source: input.source });
  afterEmploymentMutation(input.contactId);
  return getContactEmploymentById(id)!;
}

export function updateContactEmployment(
  id: string,
  input: UpdateContactEmploymentInput,
): ContactEmployment | undefined {
  const existing = getContactEmploymentById(id);
  if (!existing) return undefined;

  if (input.orgId !== undefined) {
    const org = getOrgById(input.orgId);
    if (!org) {
      throw new Error(`Organization not found: ${input.orgId}`);
    }
  }

  const updates: Partial<NewContactEmployment> = { updatedAt: nowUnix() };
  if (input.orgId !== undefined) updates.orgId = input.orgId;
  if (input.title !== undefined) updates.title = input.title;
  if (input.startedAt !== undefined) updates.startedAt = input.startedAt;
  if (input.endedAt !== undefined) updates.endedAt = input.endedAt;
  if (input.isCurrent !== undefined) updates.isCurrent = input.isCurrent;
  if (input.scope !== undefined) updates.scope = input.scope;
  const company = input.orgId === undefined || input.orgId === existing.orgId ? undefined : { before: existing.orgId, after: input.orgId };
  const isPicked = input.isCurrent === true || company !== undefined;
  updates.metadata = noteAfterWrite(company ? existing.metadata : noteOfOwnTitle(existing), input.metadata, { title: input.title, isPicked, wasPicked: existing.isCurrent, company }, input.source);

  db.update(contactEmployments).set(updates).where(eq(contactEmployments.id, id)).run();
  const { orgId, scope, source } = getContactEmploymentById(id)!;
  if (scope === "shared" && (company || existing.scope !== "shared")) restoreOrgInUse(orgId, "Somebody was linked", { source: input.source ?? source });
  afterEmploymentMutation(existing.contactId);
  return getContactEmploymentById(id);
}

export function deleteContactEmployment(id: string): boolean {
  const existing = getContactEmploymentById(id);
  if (!existing) return false;
  db.delete(contactEmployments).where(eq(contactEmployments.id, id)).run();
  afterEmploymentMutation(existing.contactId);
  return true;
}

/** The contact's current jobs at this company, in the order in which they were stored. */
export function listCurrentJobsAt(contactId: string, orgId: string): ContactEmployment[] {
  return readEmploymentsAsStored([contactId]).filter((job) => job.isCurrent && job.orgId === orgId);
}

/**
 * The job among `jobs` that a call to link the contact would only repeat (#628): it sends no title
 * and no start, or those that this job has.
 */
export function findRepeatedJob(
  jobs: ContactEmployment[],
  sent: { title?: string | null; startedAt?: number | null },
): ContactEmployment | undefined {
  const title = sent.title?.trim();
  return pickCurrentEmployment(jobs.filter((job) =>
    (!title || job.title?.trim() === title) && (sent.startedAt == null || job.startedAt === sent.startedAt)));
}

/** Find employment by natural key (contact, org, title, started_at). */
export function findEmploymentByNaturalKey(
  contactId: string,
  orgId: string,
  title: string | null | undefined,
  startedAt: number | null | undefined,
): ContactEmployment | undefined {
  return db
    .select()
    .from(contactEmployments)
    .where(
      and(
        eq(contactEmployments.contactId, contactId),
        eq(contactEmployments.orgId, orgId),
        title == null
          ? sql`${contactEmployments.title} IS NULL`
          : eq(contactEmployments.title, title),
        startedAt == null
          ? sql`${contactEmployments.startedAt} IS NULL`
          : eq(contactEmployments.startedAt, startedAt),
      ),
    )
    .get();
}

/** Delete all employments for a contact (legacy clear / full sync helper). */
export function deleteAllContactEmployments(contactId: string, runner: DbRunner = db): number {
  const rows = runner
    .select({ id: contactEmployments.id })
    .from(contactEmployments)
    .where(eq(contactEmployments.contactId, contactId))
    .all();

  for (const row of rows) {
    runner.delete(contactEmployments).where(eq(contactEmployments.id, row.id)).run();
  }
  return rows.length;
}
