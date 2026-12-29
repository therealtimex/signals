import { usableAvatarUrl } from "@/lib/avatars/avatar-url";
import type { ContactIdentity } from "@/lib/db/types";

export type ContactProfile = {
  headline: string | null;
  bio: string | null;
  location: string | null;
  website: string | null;
};

export const CONTACT_PROFILE_FIELDS = ["headline", "location", "website", "bio"] as const;
export type ContactProfileField = (typeof CONTACT_PROFILE_FIELDS)[number];

/** The `contact_identities` column behind each profile field. */
export const CONTACT_PROFILE_COLUMNS = {
  headline: "headline",
  location: "location",
  website: "websiteUrl",
  bio: "bio",
} as const satisfies Record<ContactProfileField, keyof ContactIdentity>;

/** Text of only spaces is no value: it would show as blank and hide another account's (#754). */
export function profileValueOrNull(value: string | null | undefined): string | null {
  return value?.trim() ? value : null;
}

/** What a creation call can supply; kept in `metadata.contactProfile` (#561). */
const profileKeys = [...CONTACT_PROFILE_FIELDS, "avatarUrl"] as const;
type ProfileValues = Partial<Record<typeof profileKeys[number], string | null>>;

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

export function parseContactMetadata(metadata?: string | null, forUpdate = false): Record<string, unknown> | undefined {
  try {
    const root: unknown = JSON.parse(metadata ?? "{}");
    if (root === null || typeof root !== "object" || Array.isArray(root)) {
      throw new TypeError("Expected a contact metadata object");
    }
    return root as Record<string, unknown>;
  } catch (error) {
    if (forUpdate) console.warn("Skipping contact metadata update", error instanceof Error ? error.name : "UnknownError");
    return undefined;
  }
}

function storedValue(value: unknown): string | null {
  return typeof value === "string" ? profileValueOrNull(value) : null;
}

export function readContactProfile(metadata?: string | null): ProfileValues {
  const stored = object(parseContactMetadata(metadata)?.contactProfile);
  const profile: ProfileValues = {};
  for (const key of profileKeys) {
    profile[key] = storedValue(stored[key]);
  }
  return profile;
}

/**
 * Metadata that a caller sent, with `fields` of its `contactProfile` as they are stored, or without them when
 * nothing is stored. When it has no other field, the stored profile stays as a whole.
 */
export function keepContactProfileFields(
  sent: Record<string, unknown>,
  metadata: string | null,
  fields: readonly ContactProfileField[],
): Record<string, unknown> {
  if (fields.length === 0 || !Object.hasOwn(sent, "contactProfile")) return sent;
  const isKept = ([key]: [string, unknown]) => fields.some((field) => field === key);
  const { contactProfile, ...rest } = sent;
  const others = Object.entries(object(contactProfile)).filter((entry) => !isKept(entry));
  if (others.length === 0) return rest;
  const kept = Object.entries(object(parseContactMetadata(metadata)?.contactProfile)).filter(isKept);
  return { ...rest, contactProfile: Object.fromEntries([...others, ...kept]) };
}

export function fillContactProfileMetadata(
  root: Record<string, unknown>,
  incoming: ProfileValues,
  current: ProfileValues = {},
): string | undefined {
  const stored = object(root.contactProfile);
  const patch: ProfileValues = {};
  for (const key of profileKeys) {
    const value = key === "avatarUrl" ? usableAvatarUrl(incoming[key]) : profileValueOrNull(incoming[key]);
    const established = key === "avatarUrl" ? usableAvatarUrl(stored[key]) : storedValue(stored[key]);
    if (value && !current[key] && !established) patch[key] = value;
  }
  if (Object.keys(patch).length === 0) return undefined;
  return JSON.stringify({ ...root, contactProfile: { ...stored, ...patch } });
}

/** The metadata without the creation-time copy of `fields`; undefined when it holds none of them. */
export function dropContactProfileMetadata(
  metadata: string | null,
  fields: ContactProfileField[],
): string | undefined {
  const root = parseContactMetadata(metadata);
  const stored = object(root?.contactProfile);
  if (!root || !fields.some((field) => field in stored)) return undefined;
  const kept = Object.entries(stored).filter(([key]) => !fields.some((field) => field === key));
  const { contactProfile: _contactProfile, ...rest } = root;
  return JSON.stringify(
    kept.length > 0 ? { ...rest, contactProfile: Object.fromEntries(kept) } : rest,
  );
}

export type ResolveContactProfileInput = {
  identities: ContactIdentity[];
  legacy?: Partial<ContactProfile>;
};

function pickMostRecentlySynced(identities: ContactIdentity[]): ContactIdentity | undefined {
  return [...identities].sort((a, b) => {
    const syncA = a.lastSyncedAt ?? a.createdAt;
    const syncB = b.lastSyncedAt ?? b.createdAt;
    return syncB - syncA;
  })[0];
}

/** The identity marked primary, else the most recently synced one. */
export function pickPrimaryIdentity(identities: ContactIdentity[]): ContactIdentity | undefined {
  return identities.find((identity) => identity.isPrimary) ?? pickMostRecentlySynced(identities);
}

/**
 * The identity a profile field is read from: the primary identity when it has a value, else the
 * most recently synced one that has. When none has, the primary, which is where a new value goes.
 * Reads and edits share this, so an edit lands where the value is shown from (#754).
 */
export function pickProfileFieldIdentity(
  identities: ContactIdentity[],
  field: ContactProfileField,
): ContactIdentity | undefined {
  const column = CONTACT_PROFILE_COLUMNS[field];
  const primary = pickPrimaryIdentity(identities);
  const hasValue = (identity: ContactIdentity) => profileValueOrNull(identity[column]) !== null;
  if (primary && hasValue(primary)) return primary;
  return pickMostRecentlySynced(identities.filter(hasValue)) ?? primary;
}

function readProfileField(
  identities: ContactIdentity[],
  field: ContactProfileField,
): string | null {
  return profileValueOrNull(
    pickProfileFieldIdentity(identities, field)?.[CONTACT_PROFILE_COLUMNS[field]],
  );
}

/** Profile resolution: primary identity → newest identity → legacy scalar shim. */
export function resolveContactProfile(input: ResolveContactProfileInput): ContactProfile {
  const legacy = input.legacy ?? {};
  return {
    headline: readProfileField(input.identities, "headline") ?? legacy.headline ?? null,
    bio: readProfileField(input.identities, "bio") ?? legacy.bio ?? null,
    location: readProfileField(input.identities, "location") ?? legacy.location ?? null,
    website: readProfileField(input.identities, "website") ?? legacy.website ?? null,
  };
}
