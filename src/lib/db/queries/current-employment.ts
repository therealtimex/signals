import { asc, inArray, sql, type Placeholder } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { prepareOnce } from "@/lib/db/prepare-once";
import { contactEmployments } from "@/lib/db/schema";
import type { ContactEmployment } from "@/lib/db/types";

const employmentsOf = (contactIds: (string | Placeholder)[]) =>
  db
    .select()
    .from(contactEmployments)
    .where(inArray(contactEmployments.contactId, contactIds))
    .orderBy(asc(contactEmployments.isCurrent), sql`rowid`);
const employmentsOfOne = prepareOnce(() => employmentsOf([sql.placeholder("id")]).prepare());

/**
 * The employments of these contacts, in the order in which `pickCurrentEmployment` needs them: the
 * one stored first comes first (rowid). The key is stated because an index can return equal rows
 * in either direction.
 */
export function readEmploymentsAsStored(contactIds: string[]): ContactEmployment[] {
  return contactIds.length === 1 ? employmentsOfOne().all({ id: contactIds[0] }) : employmentsOf(contactIds).all();
}

/**
 * The one rule for a contact's current employment: latest started_at, then latest created_at
 * (ADR-092-2), then the one stored first. `get_contact` shows this job and a title is written to it,
 * so both must read their rows with `readEmploymentsAsStored`.
 */
export function pickCurrentEmployment<T extends ContactEmployment>(asStored: T[]): T | undefined {
  // The sort is stable: a tie keeps the order in which the rows were read.
  return asStored
    .filter((employment) => employment.isCurrent)
    .sort((a, b) => (b.startedAt ?? -1) - (a.startedAt ?? -1) || b.createdAt - a.createdAt)[0];
}
