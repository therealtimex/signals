import { eq, and } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { contactIdentities } from "@/lib/db/schema";
import { createContact, recalcEnrichment } from "@/lib/db/queries/contacts";
import { findContactByChannel } from "@/lib/db/queries/contact-channels";
import { ensureContactChannel } from "@/lib/db/queries/contact-channel-writes";
import { createIdentity } from "@/lib/db/queries/identities";
import { applyLegacyCompanyTitle } from "@/lib/db/queries/contact-employment-writes";
import { findContactByNameAndPhone } from "@/lib/platforms/gmail/find-known-contact";
import { updateKnownContact } from "@/lib/platforms/gmail/update-known-contact";
import type { SyncResult } from "@/lib/platforms/adapter";
import type { TakeoutContactRow } from "@/lib/platforms/gmail/takeout-parse";

function mapTakeoutRowToContact(row: TakeoutContactRow) {
  return {
    name: row.displayName,
    // Takeout parses an empty cell as null or "". That is no value, not "clear it": a re-import
    // never deletes a phone number, ends the current employment or clears a title (#584).
    firstName: row.firstName || undefined,
    lastName: row.lastName || undefined,
    email: row.email || undefined,
    phone: row.phone || undefined,
    company: row.company || undefined,
    title: row.title || undefined,
    location: row.location || undefined,
    bio: row.notes || undefined,
  };
}

function mapTakeoutRowToIdentity(row: TakeoutContactRow, contactId: string) {
  return {
    contactId,
    platform: "gmail" as const,
    platformUserId: row.resourceId,
    platformHandle: row.email ?? row.displayName,
    platformUrl: null,
    platformData: JSON.stringify({
      source: "gmail_takeout",
      email: row.email,
      company: row.company,
      title: row.title,
    }),
    isPrimary: 0,
    isActive: 1,
    lastSyncedAt: Math.floor(Date.now() / 1000),
  };
}

/** Keep every phone number the card is recognized by; the first one is written as the main number. */
function keepPhoneNumbers(contactId: string, row: TakeoutContactRow): void {
  for (const value of row.match?.phones ?? []) {
    ensureContactChannel({ contactId, channelType: "phone", value, source: "import:gmail_takeout" });
  }
}

function processTakeoutRow(
  row: TakeoutContactRow,
  result: SyncResult,
  workflowRunId?: string,
): void {
  const existingIdentity = db
    .select()
    .from(contactIdentities)
    .where(
      and(
        eq(contactIdentities.platform, "gmail"),
        eq(contactIdentities.platformUserId, row.resourceId)
      )
    )
    .get();

  const contactData = mapTakeoutRowToContact(row);

  if (existingIdentity) {
    updateKnownContact(existingIdentity.contactId, contactData);
    keepPhoneNumbers(existingIdentity.contactId, row);
    if (row.company) {
      applyLegacyCompanyTitle(
        existingIdentity.contactId,
        { company: row.company, title: row.title ?? undefined },
        "import:gmail_takeout"
      );
    }
    recalcEnrichment(existingIdentity.contactId);
    result.updated++;
    return;
  }

  const existingContact = row.email
    ? findContactByChannel("email", row.email)
    : row.match && findContactByNameAndPhone(row.match);
  if (existingContact) {
    updateKnownContact(existingContact.id, contactData);
    keepPhoneNumbers(existingContact.id, row);
    createIdentity(mapTakeoutRowToIdentity(row, existingContact.id));
    if (row.company) {
      applyLegacyCompanyTitle(
        existingContact.id,
        { company: row.company, title: row.title ?? undefined },
        "import:gmail_takeout"
      );
    }
    recalcEnrichment(existingContact.id);
    result.updated++;
    return;
  }

  const contact = createContact(contactData, {
    tag: "import:gmail_takeout",
    workflowRunId: workflowRunId ?? null,
  });
  keepPhoneNumbers(contact.id, row);
  createIdentity(mapTakeoutRowToIdentity(row, contact.id));
  if (row.company) {
    applyLegacyCompanyTitle(
      contact.id,
      { company: row.company, title: row.title ?? undefined },
      "import:gmail_takeout"
    );
  }
  recalcEnrichment(contact.id);
  result.added++;
}

/** Import parsed Takeout rows into Signals contacts with golden-record dedup. */
export function importTakeoutContacts(
  rows: TakeoutContactRow[],
  workflowRunId?: string,
): SyncResult {
  const result: SyncResult = { added: 0, updated: 0, skipped: 0, errors: [] };

  for (const row of rows) {
    try {
      if (!row.displayName && !row.email) {
        result.skipped++;
        continue;
      }
      processTakeoutRow(row, result, workflowRunId);
    } catch (err) {
      const label = row.displayName || row.email || row.resourceId;
      result.errors.push(
        `Failed to process ${label}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  return result;
}
