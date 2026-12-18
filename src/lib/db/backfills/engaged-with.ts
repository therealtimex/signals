import { and, eq, isNotNull } from "drizzle-orm";
import { db, sqlite } from "@/lib/db/client";
import { interactions } from "@/lib/db/schema";
import { upsertGraphEdge } from "@/lib/db/queries/graph";

const SOURCE = "backfill:engagements";

/** Aggregate interaction rows into `engaged_with` edges (contact → content). */
export function backfillEngagedWithEdges(): { upserted: number } {
  const rows = db
    .select({
      contactId: interactions.contactId,
      contentItemId: interactions.contentItemId,
    })
    .from(interactions)
    .where(
      and(
        isNotNull(interactions.contentItemId),
        eq(interactions.scope, "shared"),
      ),
    )
    .all();

  const counts = new Map<string, { contactId: string; contentItemId: string; count: number }>();

  for (const row of rows) {
    if (!row.contentItemId || !row.contactId) continue;
    const key = `${row.contactId}:${row.contentItemId}`;
    const existing = counts.get(key);
    if (existing) {
      existing.count++;
    } else {
      counts.set(key, {
        contactId: row.contactId,
        contentItemId: row.contentItemId,
        count: 1,
      });
    }
  }

  let upserted = 0;
  for (const { contactId, contentItemId, count } of counts.values()) {
    upsertGraphEdge({
      srcType: "contact",
      srcId: contactId,
      dstType: "content",
      dstId: contentItemId,
      edgeType: "engaged_with",
      properties: JSON.stringify({ count, engagement_type: "aggregated" }),
      scope: "shared",
      source: SOURCE,
      backfill: true,
    });
    upserted++;
  }

  return { upserted };
}

export async function backfillEngagedWithEdgesAtBoot(): Promise<{ upserted: number }> {
  const pageSize = 25;
  const contacts = sqlite.prepare(`SELECT DISTINCT contact_id AS contactId FROM interactions
    WHERE contact_id > ? AND content_item_id IS NOT NULL AND scope = 'shared'
    ORDER BY contact_id LIMIT 25`);
  const groups = sqlite.prepare(`SELECT contact_id AS contactId, content_item_id AS contentItemId, count(*) AS count
    FROM interactions WHERE contact_id IN (${Array(pageSize).fill("?").join(",")})
    AND content_item_id IS NOT NULL AND scope = 'shared'
    GROUP BY contact_id, content_item_id`);
  let cursor = "";
  let upserted = 0;
  for (;;) {
    const next = sqlite.transaction(() => {
      const ids = (contacts.all(cursor) as { contactId: string }[]).map(row => row.contactId);
      if (!ids.length) return null;
      const rows = groups.all(...ids, ...Array(pageSize - ids.length).fill(null)) as
        { contactId: string; contentItemId: string; count: number }[];
      for (const row of rows) {
        upsertGraphEdge({ srcType: "contact", srcId: row.contactId, dstType: "content", dstId: row.contentItemId,
          edgeType: "engaged_with", properties: JSON.stringify({ count: row.count, engagement_type: "aggregated" }),
          scope: "shared", source: SOURCE, backfill: true });
        upserted++;
      }
      return ids[ids.length - 1]!;
    })();
    if (next === null) break;
    cursor = next;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  return { upserted };
}
