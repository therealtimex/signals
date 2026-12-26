import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import {
  createContactEmployment,
  deleteContactEmployment,
  findEmploymentByNaturalKey,
  getContactEmploymentById,
  listContactEmployments,
  resolveCurrentEmployment,
  updateContactEmployment,
  type CreateContactEmploymentInput,
} from "@/lib/db/queries/contact-employments";
import { pickCurrentEmployment, readEmploymentsAsStored } from "@/lib/db/queries/current-employment";
import { ensureOrgByName, getOrgById } from "@/lib/db/queries/orgs";
import { listPrivateIds } from "@/lib/db/queries/private-entries";
import { contactEmployments } from "@/lib/db/schema";
import type { ContactEmployment } from "@/lib/db/types";
import type { CreationProvenance } from "@/lib/db/creation-provenance-input";

export class EmploymentWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmploymentWriteError";
  }
}

export type EmploymentInput = {
  id?: string;
  orgId?: string;
  orgName?: string;
  title?: string | null;
  startedAt?: number | null;
  endedAt?: number | null;
  isCurrent?: boolean;
  scope?: "shared" | "local_only";
};

function activeEmploymentInputs(employments: EmploymentInput[]): EmploymentInput[] {
  return employments.filter((employment) => employment.orgId?.trim() || employment.orgName?.trim());
}

function resolveOrgId(
  input: EmploymentInput,
  source: string,
  provenance?: CreationProvenance,
): string {
  if (input.orgId?.trim()) {
    const org = getOrgById(input.orgId.trim());
    if (!org) {
      throw new EmploymentWriteError(`Organization not found: ${input.orgId}`);
    }
    return org.id;
  }

  const orgName = input.orgName?.trim() ?? "";
  if (!orgName) {
    throw new EmploymentWriteError("orgId or orgName is required for an employment");
  }

  return ensureOrgByName(orgName, source, provenance).id;
}

/** Validate a full employment sync before any mutation. */
export function validateEmploymentSync(contactId: string, employments: EmploymentInput[]): void {
  const active = activeEmploymentInputs(employments);
  const incomingIds = new Set(
    active.map((employment) => employment.id).filter((id): id is string => Boolean(id)),
  );

  for (const id of incomingIds) {
    const row = getContactEmploymentById(id);
    if (!row) {
      throw new EmploymentWriteError(`Employment not found: ${id}`);
    }
    if (row.contactId !== contactId) {
      throw new EmploymentWriteError(`Employment ${id} does not belong to contact ${contactId}`);
    }
  }

  for (const employment of active) {
    if (employment.id) continue;
    if (employment.orgId?.trim()) {
      if (!getOrgById(employment.orgId.trim())) {
        throw new EmploymentWriteError(`Organization not found: ${employment.orgId}`);
      }
      continue;
    }
    if (!employment.orgName?.trim()) {
      throw new EmploymentWriteError("orgId or orgName is required for an employment");
    }
  }
}

export function ensureContactEmployment(
  input: CreateContactEmploymentInput,
): ContactEmployment {
  const existing = findEmploymentByNaturalKey(
    input.contactId,
    input.orgId,
    input.title,
    input.startedAt,
  );

  if (!existing) {
    return createContactEmployment(input);
  }

  const updates: Parameters<typeof updateContactEmployment>[1] = {};
  if (input.endedAt !== undefined) updates.endedAt = input.endedAt;
  if (input.isCurrent !== undefined) updates.isCurrent = input.isCurrent;
  if (input.scope !== undefined) updates.scope = input.scope;

  if (Object.keys(updates).length === 0) {
    return existing;
  }

  return updateContactEmployment(existing.id, updates) ?? existing;
}

function updateEmploymentInPlace(
  contactId: string,
  employment: EmploymentInput,
  source: string,
  provenance?: CreationProvenance,
): void {
  if (!employment.id) {
    throw new EmploymentWriteError("Employment id is required for in-place update");
  }

  const existing = getContactEmploymentById(employment.id);
  if (!existing) {
    throw new EmploymentWriteError(`Employment not found: ${employment.id}`);
  }
  if (existing.contactId !== contactId) {
    throw new EmploymentWriteError(
      `Employment ${employment.id} does not belong to contact ${contactId}`,
    );
  }

  const orgId =
    employment.orgId || employment.orgName
      ? resolveOrgId(employment, source, provenance)
      : existing.orgId;

  updateContactEmployment(employment.id, {
    orgId,
    title: employment.title,
    startedAt: employment.startedAt,
    endedAt: employment.endedAt,
    isCurrent: employment.isCurrent,
    scope: employment.scope,
  });
}

export function applyEmploymentInputs(
  contactId: string,
  employments: EmploymentInput[],
  source: string,
  provenance?: CreationProvenance,
  keepPrivate = false,
): void {
  for (const employment of employments) {
    if (!employment.orgId?.trim() && !employment.orgName?.trim()) continue;

    if (employment.id) {
      updateEmploymentInPlace(contactId, employment, source, provenance);
      continue;
    }

    const orgId = resolveOrgId(employment, source, provenance);
    const same = keepPrivate
      ? findEmploymentByNaturalKey(contactId, orgId, employment.title ?? null, employment.startedAt ?? null)
      : undefined;
    if (same?.scope === "local_only") continue;
    ensureContactEmployment({
      contactId,
      orgId,
      title: employment.title ?? null,
      startedAt: employment.startedAt ?? null,
      endedAt: employment.endedAt ?? null,
      isCurrent: employment.isCurrent ?? true,
      scope: employment.scope,
      source,
    });
  }
}

/**
 * Replace the contact's employment set with the provided inputs (full sync). With `keepPrivate`, the
 * private jobs that the inputs don't name by id stay: private rows, and jobs at a private company.
 */
export function syncEmploymentInputs(
  contactId: string,
  employments: EmploymentInput[],
  source: string,
  provenance?: CreationProvenance,
  keepPrivate = false,
): void {
  validateEmploymentSync(contactId, employments);

  const active = activeEmploymentInputs(employments);
  const incomingIds = new Set(
    active.map((employment) => employment.id).filter((id): id is string => Boolean(id)),
  );
  const existing = listContactEmployments(contactId);
  const privateOrgIds = keepPrivate ? listPrivateIds("org", existing.map((row) => row.orgId)) : new Set<string>();
  const isKept = (row: ContactEmployment) =>
    keepPrivate && (row.scope === "local_only" || privateOrgIds.has(row.orgId));

  db.transaction(() => {
    for (const row of existing) {
      if (!incomingIds.has(row.id) && !isKept(row)) {
        deleteContactEmployment(row.id);
      }
    }

    applyEmploymentInputs(contactId, active, source, provenance, keepPrivate);
  });
}

/**
 * Point the contact's current employment at `orgId` without destroying history: a legacy
 * `company` write ends every other current employment (`isCurrent: false`) and never deletes or
 * otherwise edits a past row. A current row at the same org is reused; otherwise a new current
 * row is created, even when a past stint at that org exists.
 */
function syncLegacySingleEmployment(
  contactId: string,
  orgId: string,
  title: string | null | undefined,
  source: string,
): void {
  const current = readEmploymentsAsStored([contactId]).filter((employment) => employment.isCurrent);
  // The others end below, so this is the job that `get_contact` shows afterwards.
  const currentAtOrg = pickCurrentEmployment(current.filter((employment) => employment.orgId === orgId));

  db.transaction(() => {
    const now = Math.floor(Date.now() / 1000);
    for (const employment of current) {
      if (employment.orgId !== orgId) {
        endLegacyEmployment(employment, now);
      }
    }

    if (currentAtOrg) {
      // The same employer again: a title that wasn't sent (or is whitespace) leaves the current
      // one as it is; an explicit null or "" still clears it.
      if (!isAbsentLegacyTitle(title)) {
        updateContactEmployment(currentAtOrg.id, { title: normalizeLegacyTitle(title) ?? null });
      }
      return;
    }

    createContactEmployment({
      contactId,
      orgId,
      title: normalizeLegacyTitle(title) ?? null,
      isCurrent: true,
      source,
    });
  });
}

/** Clearing a legacy `company` ends the current employments; past rows are kept as history. */
function endCurrentLegacyEmployments(contactId: string): void {
  const current = listContactEmployments(contactId).filter((employment) => employment.isCurrent);
  if (current.length === 0) return;
  const now = Math.floor(Date.now() / 1000);
  db.transaction(() => {
    for (const employment of current) {
      endLegacyEmployment(employment, now);
    }
  });
}

/**
 * Ends a current employment: it becomes past, and gets `endedAt = now` unless it already has an
 * end date, so the stint's end is kept (the org timeline bounds a former member by it).
 */
function endLegacyEmployment(employment: ContactEmployment, now: number): void {
  updateContactEmployment(employment.id, {
    isCurrent: false,
    ...(employment.endedAt == null ? { endedAt: now } : {}),
  });
}

/**
 * A title that wasn't sent, or is whitespace only such as "   ", is absent input. An explicit null
 * or an exact "" clears ("" is the only way an agent can, since update_contact's title is a string).
 */
function isAbsentLegacyTitle(title: string | null | undefined): boolean {
  return title === undefined || (typeof title === "string" && title !== "" && !title.trim());
}

/** A whitespace-only title is absent input, not a value to store. */
function normalizeLegacyTitle(title: string | null | undefined): string | null | undefined {
  if (typeof title !== "string") return title;
  return title.trim() || null;
}

export function applyLegacyCompanyTitle(
  contactId: string,
  fields: {
    company?: string | null;
    orgId?: string | null;
    title?: string | null;
  },
  source: string,
  provenance?: CreationProvenance,
): void {
  if (fields.company !== undefined || fields.orgId !== undefined) {
    const companyEmpty = fields.company === null || fields.company === "";
    const orgEmpty =
      fields.orgId === undefined || fields.orgId === null || fields.orgId === "";

    if (companyEmpty && orgEmpty) {
      endCurrentLegacyEmployments(contactId);
      return;
    }

    let orgId = fields.orgId?.trim() || undefined;
    if (!orgId) {
      const company = fields.company?.trim() ?? "";
      if (!company) return;
      orgId = ensureOrgByName(company, source, provenance).id;
    } else {
      const org = getOrgById(orgId);
      if (!org) {
        throw new EmploymentWriteError(`Organization not found: ${orgId}`);
      }
    }

    syncLegacySingleEmployment(contactId, orgId, fields.title, source);
    return;
  }

  if (isAbsentLegacyTitle(fields.title)) return;
  const title = normalizeLegacyTitle(fields.title) ?? null;

  // A title alone only ever lands on the current employment. With none, there is nothing to
  // write it onto: a past row is history and is never edited by a legacy write.
  const current = resolveCurrentEmployment(contactId);
  if (current) {
    updateContactEmployment(current.id, { title });
  }
}
