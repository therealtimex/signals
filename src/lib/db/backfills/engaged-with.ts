import { and, eq, isNotNull } from "drizzle-orm";
import { db, sqlite } from "@/lib/db/client";
import { interactions } from "@/lib/db/schema";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import { isNotProposed, notProposedSql } from "@/lib/db/queries/interaction-proposals";

const SOURCE = "backfill:engagements";
/** Shared entries about a content item that really happened (#553). */
const ENGAGED = `content_item_id IS NOT NULL AND scope = 'shared' AND ${notProposedSql("metadata")}`;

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
        isNotProposed(),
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
    WHERE contact_id > ? AND ${ENGAGED}
    ORDER BY contact_id LIMIT ${pageSize}`);
  const groupCount = sqlite.prepare(`SELECT count(DISTINCT content_item_id) AS count FROM interactions
    WHERE contact_id = ? AND ${ENGAGED}`);
  const groups = sqlite.prepare(`SELECT contact_id AS contactId, content_item_id AS contentItemId, count(*) AS count
    FROM interactions WHERE contact_id IN (${Array(pageSize).fill("?").join(",")})
    AND ${ENGAGED}
    GROUP BY contact_id, content_item_id`);
  const wideGroups = sqlite.prepare(`SELECT content_item_id AS contentItemId, count(*) AS count FROM interactions
    WHERE contact_id = ? AND ${ENGAGED} AND content_item_id > ?
    GROUP BY content_item_id ORDER BY content_item_id LIMIT ${pageSize}`);
  let cursor = "";
  let wideContact: string | null = null;
  let contentCursor = "";
  let upserted = 0;
  const upsert = (row: { contactId: string; contentItemId: string; count: number }) => {
    upsertGraphEdge({ srcType: "contact", srcId: row.contactId, dstType: "content", dstId: row.contentItemId,
      edgeType: "engaged_with", properties: JSON.stringify({ count: row.count, engagement_type: "aggregated" }),
      scope: "shared", source: SOURCE, backfill: true });
    upserted++;
  };
  for (;;) {
    const page = sqlite.transaction(() => {
      if (wideContact !== null) {
        const contactId = wideContact;
        const rows = wideGroups.all(contactId, contentCursor) as { contentItemId: string; count: number }[];
        for (const row of rows) upsert({ contactId, ...row });
        const finished = rows.length < pageSize;
        return {
          cursor: finished ? contactId : cursor,
          wideContact: finished ? null : contactId,
          contentCursor: finished ? "" : rows[rows.length - 1]!.contentItemId,
          wrote: rows.length > 0,
        };
      }
      const ids = (contacts.all(cursor) as { contactId: string }[]).map(row => row.contactId);
      if (!ids.length) return null;
      const selected: string[] = [];
      let selectedGroups = 0;
      for (const contactId of ids) {
        const count = (groupCount.get(contactId) as { count: number }).count;
        if (count > pageSize) {
          if (selected.length === 0) {
            const rows = wideGroups.all(contactId, "") as { contentItemId: string; count: number }[];
            for (const row of rows) upsert({ contactId, ...row });
            const finished = rows.length < pageSize;
            return {
              cursor: finished ? contactId : cursor,
              wideContact: finished ? null : contactId,
              contentCursor: finished ? "" : rows[rows.length - 1]!.contentItemId,
              wrote: rows.length > 0,
            };
          }
          break;
        }
        if (selectedGroups + count > pageSize) break;
        selected.push(contactId);
        selectedGroups += count;
      }
      const rows = groups.all(...selected, ...Array(pageSize - selected.length).fill(null)) as
        { contactId: string; contentItemId: string; count: number }[];
      for (const row of rows) upsert(row);
      return { cursor: selected[selected.length - 1]!, wideContact: null, contentCursor: "", wrote: rows.length > 0 };
    })();
    if (page === null) break;
    cursor = page.cursor;
    wideContact = page.wideContact;
    contentCursor = page.contentCursor;
    if (page.wrote) await new Promise<void>(resolve => setImmediate(resolve));
  }
  return { upserted };
}
