import type { ContactIdentity } from "@/lib/db/types";

import { usableFallbackAvatarUrl } from "./resolve-contact-avatar";

export type ContactProfile = {
  headline: string | null;
  bio: string | null;
  location: string | null;
  website: string | null;
};

const profileKeys = ["headline", "bio", "location", "website", "avatarUrl"] as const;
type ProfileValues = Partial<Record<typeof profileKeys[number], string | null>>;

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function metadataObject(metadata?: string | null) {
  try {
    return object(JSON.parse(metadata ?? "{}"));
  } catch {
    return {};
  }
}

export function readContactProfile(metadata?: string | null): ProfileValues {
  const stored = object(metadataObject(metadata).contactProfile);
  const profile: ProfileValues = {};
  for (const key of profileKeys) {
    const value = stored[key];
    if (typeof value === "string" && value.trim()) profile[key] = value;
  }
  return profile;
}

export function fillContactProfileMetadata(
  metadata: string | null | undefined,
  incoming: ProfileValues,
  current: ProfileValues = {},
): string | undefined {
  const root = metadataObject(metadata);
  const stored = object(root.contactProfile);
  const patch: ProfileValues = {};
  for (const key of profileKeys) {
    const value = key === "avatarUrl" ? usableFallbackAvatarUrl(incoming[key]) : incoming[key];
    const established = key === "avatarUrl" ? usableFallbackAvatarUrl(stored[key]) : stored[key];
    if (value?.trim() && !current[key] && !established) patch[key] = value;
  }
  if (Object.keys(patch).length === 0) return undefined;
  return JSON.stringify({ ...root, contactProfile: { ...stored, ...patch } });
}

export type ResolveContactProfileInput = {
  identities: ContactIdentity[];
  legacy?: Partial<ContactProfile>;
};

function pickPrimaryIdentity(identities: ContactIdentity[]): ContactIdentity | undefined {
  if (identities.length === 0) return undefined;
  const explicit = identities.find((identity) => identity.isPrimary);
  if (explicit) return explicit;
  return [...identities].sort((a, b) => {
    const syncA = a.lastSyncedAt ?? a.createdAt;
    const syncB = b.lastSyncedAt ?? b.createdAt;
    return syncB - syncA;
  })[0];
}

function pickIdentityField(
  identities: ContactIdentity[],
  read: (identity: ContactIdentity) => string | null | undefined,
): string | null {
  const primary = pickPrimaryIdentity(identities);
  const primaryValue = primary ? read(primary) : null;
  if (primaryValue) return primaryValue;

  const withValue = identities
    .map((identity) => ({ identity, value: read(identity) }))
    .filter((row): row is { identity: ContactIdentity; value: string } => Boolean(row.value))
    .sort((a, b) => {
      const syncA = a.identity.lastSyncedAt ?? a.identity.createdAt;
      const syncB = b.identity.lastSyncedAt ?? b.identity.createdAt;
      return syncB - syncA;
    });

  return withValue[0]?.value ?? null;
}

/** Profile resolution: primary identity → newest identity → legacy scalar shim. */
export function resolveContactProfile(input: ResolveContactProfileInput): ContactProfile {
  const legacy = input.legacy ?? {};
  return {
    headline:
      pickIdentityField(input.identities, (identity) => identity.headline) ??
      legacy.headline ??
      null,
    bio: pickIdentityField(input.identities, (identity) => identity.bio) ?? legacy.bio ?? null,
    location:
      pickIdentityField(input.identities, (identity) => identity.location) ??
      legacy.location ??
      null,
    website:
      pickIdentityField(input.identities, (identity) => identity.websiteUrl) ??
      legacy.website ??
      null,
  };
}
