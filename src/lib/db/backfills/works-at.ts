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

/** Boot path: legacy migration has already run; reconcile in bounded event-loop turns. */
export async function backfillWorksAtAtBoot(): Promise<{ upserted: number; skipped: number }> {
  const batch = sqlite.prepare(`SELECT contactId FROM (
    SELECT contact_id AS contactId FROM contact_employments WHERE contact_id > ?
    UNION SELECT src_id AS contactId FROM graph_edges
      WHERE edge_type = 'works_at' AND src_type = 'contact' AND src_id > ?
    ) ORDER BY contactId LIMIT 25`);
  let cursor = "";
  let processed = 0;
  const largeContact = sqlite.prepare(`SELECT
    (SELECT count(*) FROM contact_employments WHERE contact_id = ?) +
    (SELECT count(*) FROM graph_edges WHERE src_type = 'contact' AND src_id = ? AND edge_type = 'works_at') AS count`);
  for (;;) {
    const rows = batch.all(cursor, cursor) as { contactId: string }[];
    if (!rows.length) break;
    let yieldedDuringPage = false;
    for (const row of rows) {
      const count = (largeContact.get(row.contactId, row.contactId) as { count: number }).count;
      if (count > 25) {
        await projectWorksAtFromEmploymentsAtBoot(row.contactId, "backfill:contacts-company-title");
        yieldedDuringPage = true;
      } else {
        sqlite.transaction(() => projectWorksAtFromEmployments(row.contactId, "backfill:contacts-company-title"))();
      }
      cursor = row.contactId;
      processed++;
      if (yieldedDuringPage) break; // Re-read the next page after the helper's yields.
    }
    if (!yieldedDuringPage) await new Promise<void>(resolve => setImmediate(resolve));
  }
  return { upserted: 0, skipped: processed };
}
