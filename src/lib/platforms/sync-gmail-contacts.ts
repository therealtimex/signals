import { createContact, recalcEnrichment } from "@/lib/db/queries/contacts";
import { updatePlatformAccount } from "@/lib/db/queries/platform-accounts";
import { getSyncCursor, updateSyncCursor } from "@/lib/db/queries/sync";
import {
  mapGooglePersonToContact,
  mapGooglePersonToIdentity,
  mapGooglePersonToOwner,
} from "@/lib/platforms/gmail/mappers";
import { getGoogleContacts } from "@/lib/platforms/gmail/client";
import { createCardJobs, type CardJobs } from "@/lib/platforms/gmail/card-jobs";
import { createCardMatcher } from "@/lib/platforms/gmail/find-known-contact";
import { updateKnownContact } from "@/lib/platforms/gmail/update-known-contact";
import type { GooglePerson } from "@/lib/platforms/gmail/client";
import type { CardMatcher } from "@/lib/platforms/gmail/find-known-contact";
import type { SyncResult } from "@/lib/platforms/adapter";

/**
 * Sync contacts from Google People API into Signals.
 * Uses token-based pagination (pageToken, not offset-based like LinkedIn).
 * Dedup: remembered Google account → email address, both only when the name fits → create new.
 * All pages are read before the first card is matched, because which contact a card belongs to depends
 * on the other cards too. The cursor counts a page only when its cards are written.
 *
 * Gmail address-book contacts are not projected into the Explore audience graph
 * (no follow/connection semantics). See `src/lib/graph/relationship-edges.ts`.
 */
export async function syncContactsFromGmail(
  accountId: string,
  opts?: { maxPages?: number },
  workflowRunId?: string,
): Promise<SyncResult> {
  const result: SyncResult = { added: 0, updated: 0, skipped: 0, errors: [] };
  const maxPages = opts?.maxPages ?? 10; // Safety limit: 10 pages * 100 = 1000 contacts max

  // Get or create sync cursor for tracking
  const cursor = getSyncCursor(accountId, "google_contacts");
  updateSyncCursor(cursor.id, {
    syncStatus: "syncing",
    lastSyncStartedAt: Math.floor(Date.now() / 1000),
  });

  try {
    let pageToken: string | undefined = undefined;
    const pages: { people: GooglePerson[]; nextPageToken?: string }[] = [];
    let failure: { error: unknown } | undefined;

    while (pages.length < maxPages) {
      try {
        const res = await getGoogleContacts(accountId, { pageToken, pageSize: 100 });
        const people = res.connections ?? [];
        if (people.length === 0) {
          pageToken = res.nextPageToken;
          break;
        }
        pages.push({ people, nextPageToken: res.nextPageToken });
      } catch (error) {
        // The pages that came are still worked through, and the error is reported after them.
        failure = { error };
        break;
      }
      pageToken = pages.at(-1)!.nextPageToken;
      if (!pageToken) break;
    }

    const matcher = createCardMatcher();
    matcher.expect(pages.flatMap(({ people }) => people.map(mapGooglePersonToOwner)));
    const jobs = createCardJobs("sync:gmail_contacts", workflowRunId);
    for (const { people, nextPageToken } of pages) {
      for (const person of people) {
        try {
          processGooglePerson(person, matcher, jobs, result, workflowRunId);
        } catch (err) {
          jobs.miss();
          const name = person.names?.[0]?.displayName ?? person.resourceName;
          result.errors.push(
            `Failed to process ${name}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }

      // Update cursor progress
      updateSyncCursor(cursor.id, {
        totalItemsSynced: (cursor.totalItemsSynced ?? 0) + people.length,
        cursor: nextPageToken ?? null,
      });
    }
    // A page that failed or wasn't asked for can have more cards of these contacts. Its token is still here then.
    jobs.write(result, failure ? "failed" : pageToken ? "unread" : undefined);
    if (failure) throw failure.error;

    // Update sync timestamps — always set lastSyncCompletedAt (partial sync pattern)
    const now = Math.floor(Date.now() / 1000);
    updateSyncCursor(cursor.id, {
      syncStatus: "completed",
      lastSyncCompletedAt: now,
    });

    updatePlatformAccount(accountId, {
      lastSyncedAt: now,
    });
  } catch (err) {
    result.errors.push(
      `Sync failed: ${err instanceof Error ? err.message : String(err)}`
    );

    // Always set lastSyncCompletedAt even on error (partial sync pattern)
    updateSyncCursor(cursor.id, {
      syncStatus: "failed",
      lastSyncCompletedAt: Math.floor(Date.now() / 1000),
      lastError: err instanceof Error ? err.message : String(err),
    });
  }

  return result;
}

/** Process a single Google person — create or update contact + identity with cross-platform dedup. */
function processGooglePerson(
  person: GooglePerson,
  matcher: CardMatcher,
  jobs: CardJobs,
  result: SyncResult,
  workflowRunId?: string,
): void {
  const card = mapGooglePersonToOwner(person);
  const { company, title, ...contactData } = mapGooglePersonToContact(person);
  const found = matcher.find(card);
  if (found.kind === "unclear") {
    const hasName = contactData.name !== "Unknown";
    result.skipped++;
    (result.unclear ??= []).push(hasName ? contactData.name : card.emails[0]!);
    jobs.miss(found.fitting.map(({ id }) => id), Boolean(company || title));
    return;
  }

  let contactId: string;
  if (found.kind === "known") {
    contactId = found.contact.id;
    jobs.place(contactId);
    updateKnownContact(contactId, contactData, {
      source: "sync:gmail_contacts",
      seen: found.seen,
      isFromCard: found.isFromCard,
      keepsName: found.keepsName,
    });
  } else {
    contactId = createContact(contactData, {
      tag: "sync:gmail_contacts",
      workflowRunId: workflowRunId ?? null,
    }).id;
  }
  const { contactId: _contactId, platformUserId: _id, ...account } = mapGooglePersonToIdentity(person, contactId);
  matcher.remember(card, contactId, account, { isSync: true, isNew: found.kind === "new" });
  recalcEnrichment(contactId);
  jobs.add(contactId, person.names?.[0]?.displayName ?? person.resourceName, { company, title, email: contactData.email, phone: contactData.phone });
  if (found.kind === "known") {
    result.updated++;
    return;
  }
  result.added++;
  if (found.knownAddress) result.addedWithKnownAddress = (result.addedWithKnownAddress ?? 0) + 1;
}
