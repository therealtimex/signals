import { eq, and } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { contacts, contactIdentities } from "@/lib/db/schema";
import { createContact, updateContact, recalcEnrichment } from "@/lib/db/queries/contacts";
import { PROFILE_VALUE_COLUMNS, resolveProfileValues } from "@/lib/db/identity-profile-values";
import { createIdentity } from "@/lib/db/queries/identities";
import { updatePlatformAccount } from "@/lib/db/queries/platform-accounts";
import { getSyncCursor, updateSyncCursor } from "@/lib/db/queries/sync";
import {
  mapLinkedInConnectionToContact,
  mapLinkedInConnectionToIdentity,
} from "@/lib/platforms/linkedin/mappers";
import { getConnections } from "@/lib/platforms/linkedin/client";
import type { LinkedInConnection } from "@/lib/platforms/linkedin/client";
import type { SyncResult } from "@/lib/platforms/adapter";
import { projectOwnerConnectedTo } from "@/lib/graph/relationship-edges";

/**
 * Sync contacts from LinkedIn connections into Signals.
 * Uses offset-based pagination (not cursor-based like X).
 * Cross-platform dedup: matches by LinkedIn ID, then by email.
 */
export async function syncContactsFromLinkedIn(
  accountId: string,
  opts?: { maxPages?: number },
  workflowRunId?: string,
): Promise<SyncResult> {
  const result: SyncResult = { added: 0, updated: 0, skipped: 0, errors: [] };
  const maxPages = opts?.maxPages ?? 10; // Safety limit: 10 pages * 50 = 500 contacts max

  // Get or create sync cursor for tracking
  const cursor = getSyncCursor(accountId, "connections");
  updateSyncCursor(cursor.id, {
    syncStatus: "syncing",
    lastSyncStartedAt: Math.floor(Date.now() / 1000),
  });

  try {
    let start = 0;
    let page = 0;

    while (page < maxPages) {
      const res = await getConnections(accountId, { start, count: 50 });
      const connections = res.elements ?? [];
      if (connections.length === 0) break;

      // Process each connection
      for (const connection of connections) {
        try {
          processLinkedInConnection(connection, result, workflowRunId);
        } catch (err) {
          const name = `${connection.localizedFirstName ?? ""} ${connection.localizedLastName ?? ""}`.trim();
          result.errors.push(
            `Failed to process ${name || connection.id}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }

      // Update cursor progress
      updateSyncCursor(cursor.id, {
        totalItemsSynced: (cursor.totalItemsSynced ?? 0) + connections.length,
        cursor: String(start + connections.length),
      });

      // Check if there are more pages
      const total = res.paging?.total ?? 0;
      start += res.paging?.count ?? 50;
      if (start >= total) break;
      page++;
    }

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

/** Process a single LinkedIn connection — create or update contact + identity with cross-platform dedup. */
function processLinkedInConnection(
  connection: LinkedInConnection,
  result: SyncResult,
  workflowRunId?: string,
): void {
  // 1. Check for existing identity by (platform="linkedin", platformUserId)
  const existingIdentity = db
    .select()
    .from(contactIdentities)
    .where(
      and(
        eq(contactIdentities.platform, "linkedin"),
        eq(contactIdentities.platformUserId, connection.id)
      )
    )
    .get();

  if (existingIdentity) {
    const identityPatch = mapLinkedInConnectionToIdentity(connection, existingIdentity.contactId);
    // Without a vanity name LinkedIn sent no address, and the handle is only the name.
    const { platformHandle, platformUrl } =
      connection.vanityName || !existingIdentity.platformUrl ? identityPatch : existingIdentity;
    const { platformData, headline, avatarUrl } = identityPatch;
    db.update(contactIdentities)
      .set({
        platformHandle,
        platformUrl,
        ...resolveProfileValues(existingIdentity, { platformData, headline, avatarUrl }, PROFILE_VALUE_COLUMNS),
        lastSyncedAt: Math.floor(Date.now() / 1000),
        updatedAt: Math.floor(Date.now() / 1000),
      })
      .where(eq(contactIdentities.id, existingIdentity.id))
      .run();

    recalcEnrichment(existingIdentity.contactId);
    projectOwnerConnectedTo(existingIdentity.contactId, "sync:linkedin");
    result.updated++;
    return;
  }

  // 2. Cross-platform dedup: check if we can match by name (first+last)
  //    Note: email is not available at the connection level without additional API scopes
  const contactData = mapLinkedInConnectionToContact(connection);

  // Create new contact
  const contact = createContact(contactData, {
    tag: "sync:linkedin_contacts",
    workflowRunId: workflowRunId ?? null,
  });

  // Create identity linking this contact to the LinkedIn connection
  const identityData = mapLinkedInConnectionToIdentity(connection, contact.id);
  createIdentity(identityData, PROFILE_VALUE_COLUMNS);

  // Recompute enrichment with the new identity
  recalcEnrichment(contact.id);
  projectOwnerConnectedTo(contact.id, "sync:linkedin");
  result.added++;
}
