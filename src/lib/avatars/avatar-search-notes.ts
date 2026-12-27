/** What Signals notes on a contact about the search for its picture (`metadata.avatarEnrich`). */
export type AvatarEnrichMetadata = {
  /**
   * An agent asked for a picture. Each request has its own ID, so that a search ends only the one it
   * began with. Stays until a picture is stored or no source has one.
   */
  autoRequested?: string;
  /** The Bluesky profiles that had no picture, for as long as the same request is open. */
  blueskyAnswered?: string[];
  /** LinkedIn photos of the person who was signed in during a Snowball check: never this contact. */
  excludedLinkedInAssetIds?: string[];
  gravatarVerifiedAt?: number;
  gravatarMissAt?: number;
  exhaustedAt?: number;
  /** Last transient failure (throttling, 5xx, network). Backs the contact off so the queue moves. */
  throttledAt?: number;
  /** X has not said who this contact is. From this time on a pipeline run may ask X again. */
  xProfileDueAt?: number;
};

export function readMetadataObject(metadata: string | null): Record<string, unknown> {
  try {
    const root: unknown = JSON.parse(metadata ?? "{}");
    return root && typeof root === "object" && !Array.isArray(root) ? root as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** Whether the metadata is a JSON list, text or number: that has no place for a note and isn't replaced by one. */
export function isOtherJson(metadata: string | null): boolean {
  try {
    const root: unknown = JSON.parse(metadata ?? "{}");
    return root !== null && (typeof root !== "object" || Array.isArray(root));
  } catch {
    return false;
  }
}

const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;
const time = (value: unknown): number | undefined => typeof value === "number" ? value : undefined;

export function readAvatarEnrich(metadata: string | null): AvatarEnrichMetadata {
  const enrich = readMetadataObject(metadata).avatarEnrich;
  if (!enrich || typeof enrich !== "object" || Array.isArray(enrich)) return {};
  const record = enrich as Record<string, unknown>;
  return {
    autoRequested: typeof record.autoRequested === "string" ? record.autoRequested : undefined,
    blueskyAnswered: strings(record.blueskyAnswered),
    excludedLinkedInAssetIds: strings(record.excludedLinkedInAssetIds),
    gravatarVerifiedAt: time(record.gravatarVerifiedAt),
    gravatarMissAt: time(record.gravatarMissAt),
    exhaustedAt: time(record.exhaustedAt),
    throttledAt: time(record.throttledAt),
    xProfileDueAt: time(record.xProfileDueAt),
  };
}

/**
 * The notes of a contact that another one is merged into; undefined when they stay as they are. The
 * photos that can't be the merged one come along, and so does an open request, unless there is a
 * picture now. Its ID is new to this contact, so a search that runs here doesn't end it.
 */
export function mergeAvatarNotes(
  kept: AvatarEnrichMetadata,
  merged: AvatarEnrichMetadata,
  hasPicture: boolean,
): AvatarEnrichMetadata | undefined {
  const excluded = [...new Set([
    ...(kept.excludedLinkedInAssetIds ?? []),
    ...(merged.excludedLinkedInAssetIds ?? []),
  ])];
  const blueskyAnswered = [...(kept.blueskyAnswered ?? []), ...(merged.blueskyAnswered ?? [])];
  const isRequestBrought = !hasPicture && merged.autoRequested !== undefined;
  if (
    excluded.length === (kept.excludedLinkedInAssetIds ?? []).length &&
    !isRequestBrought &&
    !(hasPicture && kept.autoRequested !== undefined)
  ) return undefined;
  return {
    ...kept,
    excludedLinkedInAssetIds: excluded.length > 0 ? excluded : undefined,
    autoRequested: hasPicture ? undefined : merged.autoRequested ?? kept.autoRequested,
    blueskyAnswered: hasPicture || blueskyAnswered.length === 0 ? undefined : blueskyAnswered,
    ...(isRequestBrought
      ? {
          exhaustedAt: undefined,
          throttledAt: Math.max(kept.throttledAt ?? 0, merged.throttledAt ?? 0) || undefined,
        }
      : {}),
  };
}
