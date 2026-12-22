import { asc, eq, gt } from "drizzle-orm";
import { db, sqlite } from "@/lib/db/client";
import { contentActivities, engagements, interactions } from "@/lib/db/schema";
import { syncInteractionFromEngagement } from "@/lib/db/engagement-interaction-sync";

const SOURCE = "backfill:engagements";

/** Copy `engagements` rows into `interactions` or `content_activities` via routed sync. */
export function backfillInteractions(): { inserted: number; skipped: number } {
  const rows = db.select().from(engagements).all();

  let inserted = 0;
  let skipped = 0;

  for (const engagement of rows) {
    const beforeInteraction = db
      .select({ id: interactions.id })
      .from(interactions)
      .where(eq(interactions.engagementId, engagement.id))
      .get();
    const beforeActivity = db
      .select({ id: contentActivities.id })
      .from(contentActivities)
      .where(eq(contentActivities.engagementId, engagement.id))
      .get();

    syncInteractionFromEngagement(engagement, { source: SOURCE });

    if (beforeInteraction || beforeActivity) {
      skipped++;
    } else {
      inserted++;
    }
  }

  return { inserted, skipped };
}

export async function backfillInteractionsAtBoot(): Promise<{ inserted: number; skipped: number }> {
  let cursor = "";
  let inserted = 0;
  let skipped = 0;
  for (;;) {
    const rows = db.select().from(engagements).where(gt(engagements.id, cursor))
      .orderBy(asc(engagements.id)).limit(25).all();
    if (!rows.length) break;
    sqlite.transaction(() => { for (const engagement of rows) {
      const beforeInteraction = db.select({ id: interactions.id }).from(interactions)
        .where(eq(interactions.engagementId, engagement.id)).get();
      const beforeActivity = db.select({ id: contentActivities.id }).from(contentActivities)
        .where(eq(contentActivities.engagementId, engagement.id)).get();
      syncInteractionFromEngagement(engagement, { source: SOURCE });
      if (beforeInteraction || beforeActivity) skipped++; else inserted++;
      cursor = engagement.id;
    } })();
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  return { inserted, skipped };
}
