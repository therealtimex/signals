import { eq, ne, and, desc, count } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db, type DbRunner } from "@/lib/db/client";
import { type Platform, assertPlatform } from "@/lib/db/platforms";
import { assertInteractionType } from "@/lib/db/interaction-types";
import { markConnectGoalAchieved } from "@/lib/db/queries/connect-goal";
import { touchContactLastInteraction } from "@/lib/db/queries/contact-interaction-projection";
import { touchRelationshipLastMeaningfulInteraction } from "@/lib/db/queries/contact-relationship";
import { PROPOSAL_METADATA_KEY, isProposedInteraction } from "@/lib/db/queries/interaction-proposals";
import { interactions, mediaAssets, mediaAttachments } from "@/lib/db/schema";
import { SEEN_POST_INTERACTION_TYPE } from "@/lib/db/queries/seen-posts";
import type { Interaction, NewInteraction } from "@/lib/db/types";
import { pageOffset } from "@/lib/pagination";

export class InteractionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InteractionError";
  }
}

export type LogInteractionInput = {
  contactId: string;
  interactionType: string;
  url?: string;
  platform?: Platform;
  occurredAt?: number;
  orgId?: string | null;
  direction?: "inbound" | "outbound" | "mutual" | null;
  summary?: string | null;
  isMeaningful?: boolean;
  scope?: "shared" | "local_only";
  source?: string;
  contentItemId?: string | null;
  attachmentIds?: string[];
  metadata?: Record<string, unknown>;
  /** Only proposed, nothing happened with the person (#553). */
  proposal?: boolean;
};

function attachMediaToInteraction(
  runner: DbRunner,
  interactionId: string,
  attachmentIds: string[],
  source: string,
): number {
  const uniqueIds = [...new Set(attachmentIds)];
  let sortOrder = 0;

  for (const assetId of uniqueIds) {
    const asset = runner
      .select({ id: mediaAssets.id })
      .from(mediaAssets)
      .where(eq(mediaAssets.id, assetId))
      .get();
    if (!asset) {
      throw new InteractionError(`Media asset not found: ${assetId}`);
    }

    const existing = runner
      .select({ id: mediaAttachments.id })
      .from(mediaAttachments)
      .where(
        and(
          eq(mediaAttachments.mediaAssetId, assetId),
          eq(mediaAttachments.parentType, "interaction"),
          eq(mediaAttachments.parentId, interactionId),
          eq(mediaAttachments.role, "attachment"),
        ),
      )
      .get();
    if (existing) continue;

    const now = Math.floor(Date.now() / 1000);
    runner
      .insert(mediaAttachments)
      .values({
        id: nanoid(),
        mediaAssetId: assetId,
        parentType: "interaction",
        parentId: interactionId,
        role: "attachment",
        sortOrder,
        source,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    sortOrder++;
  }

  return sortOrder;
}

export function logInteraction(input: LogInteractionInput): Interaction {
  const interactionType = assertInteractionType(input.interactionType);
  let url: string | undefined;
  if (input.url !== undefined) {
    const parsed = new URL(input.url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new InteractionError("url must be an http(s) link");
    }
    url = parsed.href;
  }
  const platform = input.platform === undefined ? null : assertPlatform(input.platform);
  const id = nanoid();
  const now = Math.floor(Date.now() / 1000);

  const values: NewInteraction = {
    id,
    contactId: input.contactId,
    orgId: input.orgId ?? null,
    interactionType,
    direction: input.direction ?? null,
    summary: input.summary ?? null,
    isMeaningful: input.isMeaningful ?? false,
    occurredAt: input.occurredAt ?? now,
    scope: input.scope ?? "local_only",
    source: input.source ?? "agent",
    engagementId: null,
    contentItemId: input.contentItemId ?? null,
    platform,
    metadata: JSON.stringify({
      ...input.metadata,
      ...(url === undefined ? {} : { url }),
      ...(input.proposal ? { [PROPOSAL_METADATA_KEY]: true } : {}),
    }),
  };

  return db.transaction((tx) => {
    // The database sets the time when it stores the entry, after any wait for another writer.
    const { createdAt } = tx.insert(interactions).values(values).returning({ createdAt: interactions.createdAt }).get();
    const proposed = isProposedInteraction(values.metadata ?? null);
    // A logged accepted connection is what achieves a `connect` goal (#593): same transaction, same time.
    if (interactionType === "connection_accepted" && !proposed) markConnectGoalAchieved(input.contactId, createdAt, tx);
    if (input.attachmentIds && input.attachmentIds.length > 0) {
      attachMediaToInteraction(
        tx,
        id,
        input.attachmentIds,
        input.source ?? "agent",
      );
    }
    const interaction = tx.select().from(interactions).where(eq(interactions.id, id)).get()!;
    if (proposed) return interaction;
    touchContactLastInteraction(input.contactId, interaction.occurredAt, tx);
    if (interaction.isMeaningful) {
      touchRelationshipLastMeaningfulInteraction(input.contactId, interaction.occurredAt, tx);
    }
    return interaction;
  });
}

/** List sync-derived and manual interactions for a content post. */
export function listInteractionsByContentPost(contentPostId: string): Interaction[] {
  return db
    .select()
    .from(interactions)
    .where(eq(interactions.contentPostId, contentPostId))
    .orderBy(desc(interactions.occurredAt))
    .all();
}

export function countInteractionAttachments(interactionId: string): number {
  return db
    .select()
    .from(mediaAttachments)
    .where(
      and(
        eq(mediaAttachments.parentType, "interaction"),
        eq(mediaAttachments.parentId, interactionId),
      ),
    )
    .all().length;
}

/** Contact-scoped, paginated reader. Private interactions require an explicit opt-in. */
export function listInteractions(input: {
  contactId: string;
  interactionType?: string;
  page?: number;
  pageSize?: number;
  includeLocalOnly?: boolean;
}) {
  const page = input.page ?? 1;
  const pageSize = input.pageSize ?? 25;
  const where = and(
    eq(interactions.contactId, input.contactId),
    ne(interactions.interactionType, SEEN_POST_INTERACTION_TYPE),
    input.interactionType ? eq(interactions.interactionType, input.interactionType) : undefined,
    input.includeLocalOnly ? undefined : eq(interactions.scope, "shared"),
  );
  return {
    total: db.select({ count: count() }).from(interactions).where(where).get()!.count,
    interactions: db.select().from(interactions).where(where)
      .orderBy(desc(interactions.occurredAt), desc(interactions.id))
      .limit(pageSize).offset(pageOffset(page, pageSize)).all(),
  };
}

/** Older interactions may have arbitrary metadata; expose only a validated link. */
export function interactionUrl(interaction: Interaction): string | null {
  try {
    const metadata = JSON.parse(interaction.metadata ?? "{}");
    if (typeof metadata?.url !== "string") return null;
    const url = new URL(metadata.url);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}
