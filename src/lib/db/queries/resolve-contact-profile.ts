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

function pickPrimaryIdentity(identities: ContactIdentity[]): ContactIdentity | undefined {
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
