import { createContact, recalcEnrichment } from "@/lib/db/queries/contacts";
import { ensureContactChannel } from "@/lib/db/queries/contact-channel-writes";
import { applyLegacyCompanyTitle } from "@/lib/db/queries/contact-employment-writes";
import { createCardMatcher } from "@/lib/platforms/gmail/find-known-contact";
import { updateKnownContact } from "@/lib/platforms/gmail/update-known-contact";
import { fullNameOf } from "@/lib/platforms/gmail/same-person";
import type { SyncResult } from "@/lib/platforms/adapter";
import type { CardAccount, CardMatcher, CardOwner } from "@/lib/platforms/gmail/find-known-contact";
import type { TakeoutContactRow } from "@/lib/platforms/gmail/takeout-parse";

function mapTakeoutRowToContact(row: TakeoutContactRow) {
  return {
    name: fullNameOf({ name: row.displayName, firstName: row.firstName, lastName: row.lastName }) || row.displayName,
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

function mapTakeoutRowToOwner(row: TakeoutContactRow): CardOwner {
  return {
    id: row.resourceId,
    idIsAddress: !!row.email && row.resourceId === `takeout:${row.email.toLowerCase()}`,
    name: { name: row.displayName, firstName: row.firstName, lastName: row.lastName },
    emails: row.emails ?? (row.email ? [row.email] : []),
    phones: row.phone ? [row.phone] : [],
    match: row.match,
  };
}

function mapTakeoutRowToAccount(row: TakeoutContactRow): CardAccount {
  return {
    platform: "gmail" as const,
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
  matcher: CardMatcher,
  result: SyncResult,
  workflowRunId?: string,
): void {
  const card = mapTakeoutRowToOwner(row);
  const contactData = mapTakeoutRowToContact(row);
  const found = matcher.find(card);
  if (found.kind === "unclear") {
    result.skipped++;
    (result.unclear ??= []).push(row.displayName);
    return;
  }

  let contactId: string;
  if (found.kind === "known") {
    contactId = found.contact.id;
    updateKnownContact(contactId, contactData, { seen: found.seen, isFromCard: found.isFromCard });
  } else {
    contactId = createContact(contactData, {
      tag: "import:gmail_takeout",
      workflowRunId: workflowRunId ?? null,
    }).id;
  }
  keepPhoneNumbers(contactId, row);
  matcher.remember(card, contactId, mapTakeoutRowToAccount(row));
  if (row.company) {
    applyLegacyCompanyTitle(
      contactId,
      { company: row.company, title: row.title ?? undefined },
      "import:gmail_takeout"
    );
  }
  recalcEnrichment(contactId);
  if (found.kind === "known") {
    result.updated++;
    return;
  }
  result.added++;
  if (found.knownAddress) result.addedWithKnownAddress = (result.addedWithKnownAddress ?? 0) + 1;
}

/** Import parsed Takeout rows into Signals contacts with golden-record dedup. */
export function importTakeoutContacts(
  rows: TakeoutContactRow[],
  workflowRunId?: string,
): SyncResult {
  const result: SyncResult = { added: 0, updated: 0, skipped: 0, errors: [] };
  const matcher = createCardMatcher();
  matcher.expect(rows.map(mapTakeoutRowToOwner));

  for (const row of rows) {
    try {
      if (!row.displayName && !row.email) {
        result.skipped++;
        continue;
      }
      processTakeoutRow(row, matcher, result, workflowRunId);
    } catch (err) {
      const label = row.displayName || row.email || row.resourceId;
      result.errors.push(
        `Failed to process ${label}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  return result;
}
