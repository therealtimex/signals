import { backfillEmployments } from "@/lib/db/backfills/employments";
import { backfillOrgs } from "@/lib/db/backfills/orgs";
import { sqlite } from "@/lib/db/client";
import { projectWorksAtFromEmployments, projectWorksAtFromEmploymentsAtBoot } from "@/lib/db/employment-works-at-projection";

/** Reconcile `works_at` edges from contact employments (employment is source of truth). */
export function backfillWorksAt(): { upserted: number; skipped: number } {
  backfillOrgs();
  const result = backfillEmployments();
  return { upserted: result.inserted, skipped: result.skipped };
}

/**
 * Boot path: legacy migration has already run; reconcile in bounded event-loop turns.
 * Visits only contacts with an employment row, as the synchronous path does. A `works_at` edge of
 * any other contact has no source of truth to reconcile against: it may be the only record of that
 * company and title, so start-up must never read it as stale.
 * `upserted` counts the edges created, updated or removed, `skipped` the contacts left as they were.
 */
export async function backfillWorksAtAtBoot(): Promise<{ upserted: number; skipped: number }> {
  const batch = sqlite.prepare(`SELECT DISTINCT contact_id AS contactId FROM contact_employments
    WHERE contact_id > ? ORDER BY contact_id LIMIT 25`);
  // Only edges are written here, so SQLite's change counter around each turn counts them.
  const totalChanges = sqlite.prepare("SELECT total_changes() AS count");
  const changes = () => (totalChanges.get() as { count: number }).count;
  let cursor = "";
  let upserted = 0;
  let skipped = 0;
  const largeContact = sqlite.prepare(`SELECT
    (SELECT count(*) FROM contact_employments WHERE contact_id = ?) +
    (SELECT count(*) FROM graph_edges WHERE src_type = 'contact' AND src_id = ? AND edge_type = 'works_at') AS count`);
  for (;;) {
    const rows = batch.all(cursor) as { contactId: string }[];
    if (!rows.length) break;
    let yieldedDuringPage = false;
    for (const row of rows) {
      const count = (largeContact.get(row.contactId, row.contactId) as { count: number }).count;
      if (count > 25) {
        // react-doctor-disable-next-line react-doctor/async-await-in-loop -- one contact at a time, so requests run in between
        const changed = await projectWorksAtFromEmploymentsAtBoot(row.contactId, "backfill:contacts-company-title");
        upserted += changed;
        if (!changed) skipped++;
        yieldedDuringPage = true;
      } else {
        const before = changes();
        sqlite.transaction(() => projectWorksAtFromEmployments(row.contactId, "backfill:contacts-company-title"))();
        const changed = changes() - before;
        upserted += changed;
        if (!changed) skipped++;
      }
      cursor = row.contactId;
      if (yieldedDuringPage) break; // Re-read the next page after the helper's yields.
    }
    if (!yieldedDuringPage) await new Promise<void>(resolve => setImmediate(resolve));
  }
  return { upserted, skipped };
}
