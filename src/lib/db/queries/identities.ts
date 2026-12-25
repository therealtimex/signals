import { eq, and, asc, sql, type SQL } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import { assertPlatformAccountUnclaimed, PlatformAccountConflictError } from "@/lib/db/identity-claims";
import { contactIdentities } from "@/lib/db/schema";
import { liftIdentityStatsFromPlatformData } from "@/lib/db/identity-stats";
import {
  PROFILE_VALUE_COLUMNS,
  resolveProfileValues,
  type ProfileValueColumn,
} from "@/lib/db/identity-profile-values";
import { normalizePlatformHandle } from "@/lib/contact-identity-handle";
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
 */
export function updateIdentity(
  id: string,
  data: Partial<Omit<NewContactIdentity, "id">>,
  fromPlatform?: readonly ProfileValueColumn[],
  ifUnchanged?: ContactIdentity,
): ContactIdentity | undefined {
  const existing = getIdentityById(id);
  if (!existing) return undefined;

  const nextPlatform = data.platform ?? existing.platform;
  const nextPlatformUserId = data.platformUserId ?? existing.platformUserId;
  guardContactIdentityClaim(nextPlatform, nextPlatformUserId);

  const lifted =
    data.platformData !== undefined
      ? liftStats(data.platformData, data.lastSyncedAt ?? existing.lastSyncedAt ?? undefined)
      : {};

  const written = db.update(contactIdentities)
    .set({
      ...resolveProfileValues(existing, data, fromPlatform),
      ...(data.platformHandle === undefined
        ? {}
        : { platformHandle: normalizeHandleForWrite(nextPlatform, data.platformHandle) }),
      ...lifted,
      updatedAt: Math.floor(Date.now() / 1000),
    })
    .where(and(eq(contactIdentities.id, id), ifUnchanged && isUnchanged(ifUnchanged)))
    .run();
  if (written.changes === 0) return undefined;

  return getIdentityById(id);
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
