import { backfillEmployments } from "@/lib/db/backfills/employments";
import { backfillOrgs } from "@/lib/db/backfills/orgs";
import { sqlite } from "@/lib/db/client";
import { projectWorksAtFromEmployments } from "@/lib/db/employment-works-at-projection";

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
  for (;;) {
    const rows = batch.all(cursor, cursor) as { contactId: string }[];
    if (!rows.length) break;
    sqlite.transaction(() => { for (const row of rows) {
      projectWorksAtFromEmployments(row.contactId, "backfill:contacts-company-title");
      cursor = row.contactId;
      processed++;
    } })();
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  return { upserted: 0, skipped: processed };
}
