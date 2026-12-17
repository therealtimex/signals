import { and, asc, eq, gt, isNotNull, isNull } from "drizzle-orm";
import { db, sqlite } from "@/lib/db/client";
import { engagements, interactions } from "@/lib/db/schema";

/** Copy parity columns from linked engagements onto interactions. */
export function backfillInteractionReadParity(): { updated: number } {
  const rows = db
    .select({
      interactionId: interactions.id,
      contentPostId: engagements.contentPostId,
      platform: engagements.platform,
      workflowRunId: engagements.workflowRunId,
    })
    .from(interactions)
    .innerJoin(engagements, eq(interactions.engagementId, engagements.id))
    .where(
      and(
        isNotNull(interactions.engagementId),
        isNull(interactions.contentPostId),
      ),
    )
    .all();

  let updated = 0;
  for (const row of rows) {
    db.update(interactions)
      .set({
        contentPostId: row.contentPostId,
        platform: row.platform,
        workflowRunId: row.workflowRunId,
      })
      .where(eq(interactions.id, row.interactionId))
      .run();
    updated++;
  }

  return { updated };
}

export async function backfillInteractionReadParityAtBoot(): Promise<{ updated: number }> {
  let cursor = "";
  let updated = 0;
  for (;;) {
    const rows = db.select({ interactionId: interactions.id, contentPostId: engagements.contentPostId,
      platform: engagements.platform, workflowRunId: engagements.workflowRunId })
      .from(interactions).innerJoin(engagements, eq(interactions.engagementId, engagements.id))
      .where(and(gt(interactions.id, cursor), isNotNull(interactions.engagementId), isNull(interactions.contentPostId)))
      .orderBy(asc(interactions.id)).limit(25).all();
    if (!rows.length) break;
    sqlite.transaction(() => { for (const row of rows) {
      db.update(interactions).set({ contentPostId: row.contentPostId, platform: row.platform,
        workflowRunId: row.workflowRunId }).where(eq(interactions.id, row.interactionId)).run();
      cursor = row.interactionId;
      updated++;
    } })();
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  return { updated };
}
