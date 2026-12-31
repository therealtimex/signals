/**
 * The polymorphic references (a node type plus an id, no foreign key) that both `mergeContacts`
 * and `mergeOrgs` move from a merged-away record to the survivor: embeddings and media
 * attachments. Graph edges stay in each merge, because each treats its own edge types.
 * `merge-references.test.ts` finds every such pair in the schema and fails on one no merge moves.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { embeddings, mediaAttachments } from "@/lib/db/schema";

export type MergeNodeType = "contact" | "org";

export type MergeCounters = {
  moved: Record<string, number>;
  dropped: Record<string, number>;
  /** The ids of rows that count neither as moved nor as dropped. */
  uncounted: Set<string>;
};

export function bump(counts: Record<string, number>, key: string, by: number): void {
  if (by <= 0) return;
  counts[key] = (counts[key] ?? 0) + by;
}

export function bumpRows(counters: MergeCounters, kind: "moved" | "dropped", key: string, ids: string[]): void {
  bump(counters[kind], key, ids.filter((id) => !counters.uncounted.has(id)).length);
}

/** Counts a row that goes because of an equal one. When that one is uncounted, the row counts as moved, and from then on the one that is left counts like any other. */
export function bumpDuplicate(counters: MergeCounters, key: string, id: string, keptId: string): void {
  if (counters.uncounted.has(id)) return;
  bump(counters.uncounted.delete(keptId) ? counters.moved : counters.dropped, key, 1);
}

function nowUnix(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * Embeddings are unique on (nodeType, nodeId, kind, model). The secondary's vector describes text
 * the merge folds away, so on collision the survivor's vector wins and the secondary's is dropped.
 */
export function mergeNodeEmbeddings(
  nodeType: MergeNodeType,
  primaryId: string,
  secondaryId: string,
  counters: MergeCounters,
): void {
  const primaryKeys = new Map(
    db
      .select({ id: embeddings.id, kind: embeddings.kind, model: embeddings.model })
      .from(embeddings)
      .where(and(eq(embeddings.nodeType, nodeType), eq(embeddings.nodeId, primaryId)))
      .all()
      .map((row) => [`${row.kind}:${row.model}`, row.id]),
  );

  const rows = db
    .select({ id: embeddings.id, kind: embeddings.kind, model: embeddings.model })
    .from(embeddings)
    .where(and(eq(embeddings.nodeType, nodeType), eq(embeddings.nodeId, secondaryId)))
    .all();

  const duplicates: string[] = [];
  const movable: string[] = [];
  for (const row of rows) {
    const key = `${row.kind}:${row.model}`;
    const keptId = primaryKeys.get(key);
    if (keptId) {
      duplicates.push(row.id);
      bumpDuplicate(counters, "embeddings", row.id, keptId);
    } else {
      primaryKeys.set(key, row.id);
      movable.push(row.id);
    }
  }

  if (duplicates.length > 0) {
    db.delete(embeddings).where(inArray(embeddings.id, duplicates)).run();
  }
  if (movable.length > 0) {
    db.update(embeddings)
      .set({ nodeId: primaryId, updatedAt: nowUnix() })
      .where(inArray(embeddings.id, movable))
      .run();
    bumpRows(counters, "moved", "embeddings", movable);
  }
}

/**
 * Attachments are unique on (mediaAssetId, parentType, parentId, role), and a record has at most
 * one avatar (`replaceAvatarAttachment`). So the secondary's attachment is dropped when the
 * survivor already holds that asset in that role. Its avatar is dropped when the survivor already
 * has an avatar attachment or, per `otherAvatarId`, shows a picture from another source: an
 * avatar attachment outranks every other source (`resolveContactAvatar`), so moving it would
 * replace the picture the survivor showed. Everything else moves. A dropped attachment's media
 * asset stays; only the link goes. `otherAvatarId` is in `uncounted` when that picture doesn't count.
 */
export function mergeNodeAttachments(
  parentType: MergeNodeType,
  primaryId: string,
  secondaryId: string,
  counters: MergeCounters,
  otherAvatarId?: string,
): void {
  const primaryRows = db
    .select({ id: mediaAttachments.id, mediaAssetId: mediaAttachments.mediaAssetId, role: mediaAttachments.role })
    .from(mediaAttachments)
    .where(and(eq(mediaAttachments.parentType, parentType), eq(mediaAttachments.parentId, primaryId)))
    .all();
  const primaryKeys = new Set(primaryRows.map((row) => `${row.mediaAssetId}:${row.role}`));
  const ownAvatarId = primaryRows.find((row) => row.role === "avatar")?.id;
  const isOtherCounted = otherAvatarId !== undefined && !counters.uncounted.has(otherAvatarId);
  let avatarId = isOtherCounted ? otherAvatarId : (ownAvatarId ?? otherAvatarId);

  const rows = db
    .select({ id: mediaAttachments.id, mediaAssetId: mediaAttachments.mediaAssetId, role: mediaAttachments.role })
    .from(mediaAttachments)
    .where(and(eq(mediaAttachments.parentType, parentType), eq(mediaAttachments.parentId, secondaryId)))
    .orderBy(sql`rowid`)
    .all();

  const drops: string[] = [];
  const movable: string[] = [];
  for (const row of rows) {
    const key = `${row.mediaAssetId}:${row.role}`;
    const isDuplicate = primaryKeys.has(key);
    if (isDuplicate || (row.role === "avatar" && avatarId)) {
      drops.push(row.id);
      if (avatarId && !isDuplicate) bumpDuplicate(counters, "mediaAttachments", row.id, avatarId);
      else bumpRows(counters, "dropped", "mediaAttachments", [row.id]);
      continue;
    }
    primaryKeys.add(key);
    if (row.role === "avatar") avatarId = row.id;
    movable.push(row.id);
  }

  if (drops.length > 0) {
    db.delete(mediaAttachments).where(inArray(mediaAttachments.id, drops)).run();
  }
  if (movable.length > 0) {
    db.update(mediaAttachments)
      .set({ parentId: primaryId, updatedAt: nowUnix() })
      .where(inArray(mediaAttachments.id, movable))
      .run();
    bumpRows(counters, "moved", "mediaAttachments", movable);
  }
}
