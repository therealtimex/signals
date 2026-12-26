import { and, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { launches, niches, orgs } from "@/lib/db/schema";

const TABLES = { niche: niches, org: orgs, launch: launches };

/** Which of these niches, companies or launches are private. */
export function listPrivateIds(kind: keyof typeof TABLES, ids: string[]): Set<string> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Set();
  const table = TABLES[kind];
  // One parameter however many ids there are: a contact can be in more niches than SQLite takes.
  const rows = db
    .select({ id: table.id })
    .from(table)
    .where(and(eq(table.scope, "local_only"), sql`${table.id} IN (SELECT value FROM json_each(${JSON.stringify(unique)}))`))
    .all();
  return new Set(rows.map((row) => row.id));
}

/**
 * Which of these content items were made from a private launch, so they follow it. An item is made
 * from a launch when its own writing record names the launch or one of its variants, or when a variant
 * points at it, by its column or by an edge of the writing and publish flow. An item that a variant
 * only used as a source isn't made from it.
 */
export function listPrivateLaunchItemIds(itemIds: string[]): Set<string> {
  const unique = [...new Set(itemIds)];
  if (unique.length === 0) return new Set();
  const rows = db.all<{ id: string }>(sql`
    WITH items AS (
      SELECT id, CASE WHEN json_valid(platform_data) THEN platform_data END AS data
      FROM content_items WHERE id IN (SELECT value FROM json_each(${JSON.stringify(unique)}))
    ), made_from_variant(item_id, variant_id) AS (
      SELECT id, json_extract(data, '$.writing.variantId') FROM items
      UNION ALL SELECT id, json_extract(data, '$.writing.origin.variantId') FROM items
      UNION ALL SELECT i.id, v.id FROM items i JOIN variants v ON v.content_item_id = i.id
      UNION ALL SELECT i.id, e.src_id FROM items i JOIN graph_edges e
        ON e.dst_type = 'content' AND e.dst_id = i.id AND e.src_type = 'variant'
        AND e.edge_type IN ('materialized_as', 'published_as')
    ), made_from_launch(item_id, launch_id) AS (
      SELECT id, json_extract(data, '$.writing.launchId') FROM items
      UNION ALL SELECT id, json_extract(data, '$.writing.origin.launchId') FROM items
      UNION ALL SELECT m.item_id, v.launch_id FROM made_from_variant m JOIN variants v ON v.id = m.variant_id
    )
    SELECT DISTINCT m.item_id AS id FROM made_from_launch m JOIN launches l ON l.id = m.launch_id
    WHERE l.scope = 'local_only'`);
  return new Set(rows.map((row) => row.id));
}

function isEmpty(stored: unknown): boolean {
  return stored === null || stored === undefined || stored === "" || stored === "{}" || stored === "[]";
}

/**
 * A write by name or address that meets a private entry, from a caller who wasn't shown it: what is
 * empty is filled, what has a value is kept, and the entry stays private. `kept` names every sent
 * field that has a value already, also when the two are the same, so it doesn't tell which.
 */
export function fillPrivateEntry<T extends { scope: string }>(
  stored: T,
  sent: Partial<T>,
): { fields: Partial<T>; kept: string[] } {
  const fields: Partial<T> = {};
  const kept: string[] = [];
  for (const key of Object.keys(sent) as (keyof T & string)[]) {
    const value = sent[key];
    if (value === undefined || (key === "scope" && value === stored.scope)) continue;
    if (isEmpty(stored[key])) fields[key] = value;
    else kept.push(key);
  }
  return { fields, kept };
}
