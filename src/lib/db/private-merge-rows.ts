import { sql } from "drizzle-orm";
import { withoutPrivateCandidates } from "@/lib/contacts/email-verification/candidates";
import { db } from "@/lib/db/client";
import type { MergeNodeType } from "@/lib/db/merge-node-references";
import { isSharedEmployment } from "@/lib/db/queries/contact-employments";
import { followsItsEnds } from "@/lib/db/queries/goal-members";
import { listPrivateIds } from "@/lib/db/queries/private-entries";
import { contactEmailCandidates, contactEmployments, graphEdges } from "@/lib/db/schema";

/** The tables whose rows are private by their own scope, with the column that names the contact or the company. */
const SCOPED = {
  contact: [
    ["contact_channels", "contact_id"], ["contact_personas", "contact_id"], ["contact_runbooks", "contact_id"],
    ["interactions", "contact_id"], ["org_activities", "contact_id"], ["orgs", "owner_contact_id"],
  ],
  org: [["interactions", "org_id"], ["org_activities", "org_id"]],
} as const;

/**
 * The ids of the private rows of these contacts or companies that a merge moves or drops: rows with that scope, jobs,
 * activities and address candidates that belong to a private company or job, attachments of a private file, and links that
 * are private with one of their ends.
 */
export function listPrivateRows(type: MergeNodeType, ids: string[]): Set<string> {
  const isOneOf = (column: unknown) => sql`${column} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`;
  const scoped = SCOPED[type].flatMap(([table, column]) =>
    db.all<{ id: string }>(sql`SELECT id FROM ${sql.identifier(table)} WHERE scope = 'local_only' AND ${isOneOf(sql.identifier(column))}`));

  const attached = db.all<{ id: string }>(sql`SELECT id FROM embeddings WHERE scope = 'local_only' AND node_type = ${type} AND ${isOneOf(sql`node_id`)}
    UNION ALL SELECT a.id FROM media_attachments a JOIN media_assets f ON f.id = a.media_asset_id
      WHERE f.scope = 'local_only' AND a.parent_type = ${type} AND ${isOneOf(sql`a.parent_id`)}
    UNION ALL SELECT a.id FROM org_activities a JOIN orgs o ON o.id = a.org_id
      WHERE o.scope = 'local_only' AND ${isOneOf(sql.identifier(`${type}_id`))}`);

  const jobs = db.select().from(contactEmployments)
    .where(isOneOf(type === "contact" ? contactEmployments.contactId : contactEmployments.orgId)).all();
  const candidates = db.select({ id: contactEmailCandidates.id, contactId: contactEmailCandidates.contactId, orgId: contactEmailCandidates.orgId })
    .from(contactEmailCandidates)
    .where(isOneOf(type === "contact" ? contactEmailCandidates.contactId : contactEmailCandidates.orgId)).all();
  const sharedCandidates = new Set(withoutPrivateCandidates(candidates));

  const links = db.select().from(graphEdges)
    .where(sql`(${graphEdges.srcType} = ${type} AND ${isOneOf(graphEdges.srcId)}) OR (${graphEdges.dstType} = ${type} AND ${isOneOf(graphEdges.dstId)})`).all();
  const ends = links.flatMap((link) => [[link.srcType, link.srcId], [link.dstType, link.dstId]] as const);
  const privateEnds = new Set((["niche", "org", "launch"] as const).flatMap((kind) =>
    [...listPrivateIds(kind, ends.flatMap(([endType, id]) => (endType === kind ? [id] : [])))].map((id) => `${kind} ${id}`)));
  const isPrivateLink = (link: typeof links[number]) => link.scope === "local_only"
    || (followsItsEnds(link) && (privateEnds.has(`${link.srcType} ${link.srcId}`) || privateEnds.has(`${link.dstType} ${link.dstId}`)));

  const privateRows = [
    ...scoped,
    ...attached,
    ...jobs.filter((job) => !isSharedEmployment(job)),
    ...candidates.filter((candidate) => !sharedCandidates.has(candidate)),
    ...links.filter(isPrivateLink),
  ];
  return new Set(privateRows.map(({ id }) => id));
}
