import { eq, and, asc, sql, type SQL } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import { assertPlatformAccountUnclaimed, PlatformAccountConflictError } from "@/lib/db/identity-claims";
import { contactIdentities } from "@/lib/db/schema";
import { liftIdentityStatsFromPlatformData } from "@/lib/db/identity-stats";
import {
  PROFILE_VALUE_COLUMNS,
  readFormerAccounts,
  resolveProfileValues,
  withFormerAccounts,
  withoutOldPicture,
  withoutSentBackPictures,
  type ProfileValueColumn,
} from "@/lib/db/identity-profile-values";
import {
  canBringBack, leaveAccount, linkPicture, setNoPictureTime, suppliedPictureUrl,
} from "@/lib/db/queries/account-picture";
import { requestAvatarCacheSweep } from "@/lib/db/queries/avatar-sweep-job";
import { accountPictureUrls, isAnotherAccount } from "@/lib/avatars/account-pictures";
import { normalizePlatformHandle } from "@/lib/contact-identity-handle";
import { LINKEDIN_ACCOUNT_LEFT_KEY, noteOnContact } from "@/lib/contacts/contact-notes";
import type { ContactIdentity, NewContactIdentity } from "@/lib/db/types";

/**
 * `platform_handle` stores the bare identifier; the `@` on an X handle is presentation and is
 * added by `formatPlatformHandle` at render time. Normalizing here is what keeps migration 0029
 * from silently undoing itself.
 *
 * Covered by this choke point: the identities API route, both agent-tools upserts, the Go
 * importer (which POSTs to `/api/agent-tools/invoke`), and the two manual forms.
 *
 * **Not covered:** `sync-gmail-contacts.ts` and `sync-linkedin-contacts.ts` set
 * `platform_handle` with raw drizzle. That is safe only because both are non-X and
 * `normalizePlatformHandle` is trim-only off X. **A new X writer must go through
 * create/update, not copy those two** — a raw-drizzle X write would reintroduce exactly the
 * drift this exists to stop.
 */
function normalizeHandleForWrite(
  platform: string,
  handle: string | null | undefined,
): string | null | undefined {
  if (handle === undefined || handle === null) return handle;
  return normalizePlatformHandle(platform, handle) || null;
}

/** The stats in `platform_data`. The profile values in it go through `resolveProfileValues`. */
function liftStats(platformData: string | null | undefined, statsUpdatedAt: number | undefined) {
  const lifted = liftIdentityStatsFromPlatformData(platformData, { statsUpdatedAt });
  for (const column of PROFILE_VALUE_COLUMNS) delete lifted[column];
  return lifted;
}

function guardContactIdentityClaim(
  platform: string,
  platformUserId: string,
): void {
  assertPlatformAccountUnclaimed(platform, platformUserId, { claimant: "contact" });
}

export function listIdentitiesByContact(contactId: string): ContactIdentity[] {
  return db
    .select()
    .from(contactIdentities)
    .where(eq(contactIdentities.contactId, contactId))
    .all();
}

export function getIdentityById(id: string): ContactIdentity | undefined {
  return db.select().from(contactIdentities).where(eq(contactIdentities.id, id)).get();
}

/** `fromPlatform` names the profile columns of `data` that the platform sent; the others are set here. */
export function createIdentity(
  data: Omit<NewContactIdentity, "id">,
  fromPlatform?: readonly ProfileValueColumn[],
): ContactIdentity {
  guardContactIdentityClaim(data.platform, data.platformUserId);
  const id = nanoid();
  const lifted = liftStats(data.platformData, data.lastSyncedAt ?? undefined);
  db.insert(contactIdentities)
    .values({
      ...resolveProfileValues(undefined, data, fromPlatform),
      platformHandle: normalizeHandleForWrite(data.platform, data.platformHandle),
      ...lifted,
      id,
    })
    .run();
  return getIdentityById(id)!;
}

/** Still the same account, with the same picture and the same data that the notes are kept in. */
function isUnchanged(identity: ContactIdentity): SQL {
  return and(
    ...(["platform", "platformUserId", "platformHandle", "avatarUrl", "platformData"] as const).map(
      (column) => sql`${contactIdentities[column]} IS ${identity[column]}`,
    ),
  )!;
}

/**
 * `fromPlatform` names the profile columns of `data` that the platform sent. Those, and the values
 * in `data.platformData`, never replace one that was typed or cleared here (#754).
 *
 * With `ifUnchanged`, an account as it was read before, nothing is written once somebody else has
 * changed it since. The answer is then undefined.
 *
 * A change that makes this another account takes the picture of the old one along (#814): the
 * address that Signals found for it, the one in the platform's data, and the stored picture. What a
 * person or an agent decided stays.
 */
export function updateIdentity(
  id: string,
  data: Partial<Omit<NewContactIdentity, "id">>,
  fromPlatform?: readonly ProfileValueColumn[],
  ifUnchanged?: ContactIdentity,
): ContactIdentity | undefined {
  // Compared and written in one go, so that a second change can't come between.
  return db.transaction(
    () => applyIdentityUpdate(id, data, fromPlatform, ifUnchanged),
    { behavior: "immediate" },
  );
}

function applyIdentityUpdate(
  id: string,
  data: Partial<Omit<NewContactIdentity, "id">>,
  fromPlatform: readonly ProfileValueColumn[] | undefined,
  ifUnchanged: ContactIdentity | undefined,
): ContactIdentity | undefined {
  const stored = getIdentityById(id);
  if (!stored) return undefined;

  const platform = data.platform ?? stored.platform;
  const platformUserId = data.platformUserId ?? stored.platformUserId;
  guardContactIdentityClaim(platform, platformUserId);
  const platformHandle = data.platformHandle === undefined
    ? stored.platformHandle : normalizeHandleForWrite(platform, data.platformHandle) ?? null;

  const isAnother = isAnotherAccount(stored, { platform, platformUserId, platformHandle });
  let existing = stored;
  if (isAnother) {
    // An agent that corrects an account can send back everything it read, the old picture too.
    const isSentBack = !!data.avatarUrl && data.avatarUrl.trim() === stored.avatarUrl?.trim();
    const isDecidedHere = data.avatarUrl !== undefined && !isSentBack && !fromPlatform?.includes("avatarUrl");
    existing = withoutOldPicture(stored, accountPictureUrls(stored), isDecidedHere);
    // The address that was supplied for the contact itself doesn't belong to the old account.
    if (stored.avatarUrl && stored.avatarUrl.trim() === suppliedPictureUrl(stored.contactId)) {
      existing = { ...existing, avatarUrl: stored.avatarUrl };
    }
    data = {
      ...data,
      ...(isSentBack && !existing.avatarUrl ? { avatarUrl: undefined } : {}),
      ...(data.platformData ? { platformData: withoutSentBackPictures(data.platformData, stored.platformData) } : {}),
    };
  }

  const lifted =
    data.platformData !== undefined
      ? liftStats(data.platformData, data.lastSyncedAt ?? stored.lastSyncedAt ?? undefined)
      : {};

  const values = resolveProfileValues(existing, data, fromPlatform);
  if (isAnother) {
    if (values.avatarUrl === undefined) values.avatarUrl = existing.avatarUrl;
    if (values.platformData === undefined) values.platformData = existing.platformData;
  }
  const written = db.update(contactIdentities)
    .set({
      ...values,
      ...(data.platformHandle === undefined ? {} : { platformHandle }),
      ...lifted,
      updatedAt: Math.floor(Date.now() / 1000),
    })
    .where(and(eq(contactIdentities.id, id), ifUnchanged && isUnchanged(ifUnchanged)))
    .run();
  if (written.changes === 0) return undefined;

  const changed = getIdentityById(id)!;
  if (stored.platform === "linkedin" && (changed.platform !== "linkedin" || changed.contactId !== stored.contactId)) {
    noteOnContact(stored.contactId, LINKEDIN_ACCOUNT_LEFT_KEY);
  }
  return isAnother ? moveToAccount(stored, changed) : changed;
}

/**
 * Takes the picture off with the old account and notes both on the account. When the new one was
 * here before and the contact has no other picture, its picture normally comes back from the note, and
 * nobody is asked again: an account whose name goes back and forth costs one request for each name. A
 * picture that a person removed is no longer linked when its account leaves, so it isn't noted and
 * stays away.
 */
function moveToAccount(old: ContactIdentity, changed: ContactIdentity): ContactIdentity {
  const { id, contactId } = changed;
  const left = leaveAccount(old, changed);
  const noted = readFormerAccounts(changed.platformData);
  const back = changed.isActive ? noted.filter((one) => !isAnotherAccount(one, changed)).at(-1) : undefined;
  // The old account is noted as it leaves now, or not at all.
  const others = noted.filter((one) => one !== back && isAnotherAccount(one, old));
  if (left || others.length < noted.length) {
    const platformData = withFormerAccounts(changed.platformData, left ? [...others, left] : others);
    db.update(contactIdentities).set({ platformData }).where(eq(contactIdentities.id, id)).run();
  }

  if (back?.exhaustedAt !== undefined) setNoPictureTime(contactId, back.exhaustedAt);
  const address = changed.avatarUrl?.trim();
  if (back?.picture && (!address || address === back.picture.url) && canBringBack(contactId, back.picture)) {
    const { mediaAssetId, url } = back.picture;
    const shown = address ? changed : applyIdentityUpdate(id, { avatarUrl: url }, ["avatarUrl"], undefined);
    // An address that was cleared here stays cleared, and then the picture doesn't come back either.
    if (shown?.avatarUrl?.trim() === url) linkPicture(contactId, mediaAssetId);
  } else if (left) {
    // The regular sweep has no next time once its list is empty. One that waits already keeps its time.
    requestAvatarCacheSweep(Math.floor(Date.now() / 1000));
  }
  return getIdentityById(id)!;
}

export type RemovedContactIdentity = {
  removed: ContactIdentity;
  /** The identity made primary because the removed one was; null otherwise. */
  promoted: ContactIdentity | null;
  /**
   * An active identity that was already primary alongside the removed one (legacy contacts can
   * hold two, since `upsert_contact_identity {isPrimary: true}` never cleared the others). When
   * set, nothing is promoted.
   */
  remainingPrimary: ContactIdentity | null;
};

/**
 * Delete one of a contact's identities (#569). Deleting the row is what releases its
 * `(platform, platformUserId)` claim, which `idx_identity_platform_user` holds, and what takes it
 * out of every lookup (claims, `query_contacts`, import dedupe, `get_contact`, research).
 * Identity metrics cascade, and channels and unverified-candidate links are set null.
 *
 * When the removed identity was primary, the contact's earliest-created remaining **active**
 * identity becomes primary, so readers that trust `isPrimary` (research's primary-identity
 * resolution, the profile resolver) keep agreeing. With no active identity left, none is primary.
 * If another active identity is still primary (a legacy contact with two), nothing is promoted:
 * promoting would leave the contact with two primaries again.
 *
 * Returns null when the identity doesn't exist or belongs to another contact.
 */
export function removeIdentityForContact(
  contactId: string,
  identityId: string,
): RemovedContactIdentity | null {
  return db.transaction(() => {
    const existing = db
      .select()
      .from(contactIdentities)
      .where(and(eq(contactIdentities.id, identityId), eq(contactIdentities.contactId, contactId)))
      .get();
    if (!existing) return null;

    db.delete(contactIdentities).where(eq(contactIdentities.id, identityId)).run();
    if (existing.platform === "linkedin") noteOnContact(contactId, LINKEDIN_ACCOUNT_LEFT_KEY);

    let promoted: ContactIdentity | null = null;
    let remainingPrimary: ContactIdentity | null = null;
    if (existing.isPrimary) {
      remainingPrimary =
        db
          .select()
          .from(contactIdentities)
          .where(
            and(
              eq(contactIdentities.contactId, contactId),
              eq(contactIdentities.isActive, 1),
              eq(contactIdentities.isPrimary, 1),
            ),
          )
          .orderBy(asc(contactIdentities.createdAt), asc(contactIdentities.id))
          .limit(1)
          .get() ?? null;
    }
    if (existing.isPrimary && !remainingPrimary) {
      const next = db
        .select()
        .from(contactIdentities)
        .where(and(eq(contactIdentities.contactId, contactId), eq(contactIdentities.isActive, 1)))
        .orderBy(asc(contactIdentities.createdAt), asc(contactIdentities.id))
        .limit(1)
        .get();
      if (next) {
        db.update(contactIdentities)
          .set({ isPrimary: 1, updatedAt: Math.floor(Date.now() / 1000) })
          .where(eq(contactIdentities.id, next.id))
          .run();
        promoted = getIdentityById(next.id) ?? null;
      }
    }
    return { removed: existing, promoted, remainingPrimary };
  });
}

export function deleteIdentityForContact(contactId: string, identityId: string): boolean {
  return removeIdentityForContact(contactId, identityId) !== null;
}
