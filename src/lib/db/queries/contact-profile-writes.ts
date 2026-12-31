import { eq } from "drizzle-orm";
import { shownAvatarUrl, usableAvatarUrl } from "@/lib/avatars/avatar-url";
import { db } from "@/lib/db/client";
import { contactIdentities } from "@/lib/db/schema";
import type { ContactIdentity } from "@/lib/db/types";
import type { ContactDTO } from "@/lib/db/queries/contact-dto";
import {
  getContactById,
  recalcEnrichment,
  updateContact,
  type ContactUpdateInput,
} from "@/lib/db/queries/contacts";
import { findUnstorableEmployments } from "@/lib/db/queries/contact-employment-writes";
import { leaveOutRejected, type RejectedField } from "@/lib/orgs/rejected-links";
import { isTextFromPlatform, resolveProfileValues } from "@/lib/db/identity-profile-values";
import { getIdentityById, removeIdentityForContact } from "@/lib/db/queries/identities";
import {
  CONTACT_PROFILE_COLUMNS,
  CONTACT_PROFILE_FIELDS,
  dropContactProfileMetadata,
  parseContactMetadata,
  pickProfileFieldIdentity,
  profileValueOrNull,
  type ContactProfileField,
} from "@/lib/db/queries/resolve-contact-profile";

/** Read from the uploaded photo, the accounts or the avatar given at creation; no one place to store an edit. */
const DERIVED_FIELDS = ["avatarUrl", "photoUrl", "profileUrl"] as const;

/**
 * - `no_account`: the field is kept on one of the contact's accounts, and the contact has none.
 * - `derived_field`: the field is worked out from the sources above. Set it there.
 * - `no_company`: these entries of the list have no company, and no id of a job of this contact.
 * - `invalid_address`: a new contact takes a picture address, but this one can't be used (`POST /api/contacts`).
 * - `rejected_company`: the company was rejected for this contact, and no person sent it (#747).
 */
export type NotStoredField =
  | { field: ContactProfileField; reason: "no_account" }
  | { field: (typeof DERIVED_FIELDS)[number]; reason: "derived_field" }
  | { field: "employments"; reason: "no_company"; entries: number[] }
  | { field: "avatarUrl"; reason: "invalid_address" }
  | RejectedField;

export type ContactEditResult = { contact: ContactDTO; notStored: NotStoredField[] };

/**
 * `updateContact` for a person's or an agent's edit of one contact (#754): it also stores
 * headline, location, website and bio on the account each is shown from, and names every changed
 * value it did not store.
 *
 * `updateContact` itself keeps dropping these fields. Imports send them through it, and must not
 * overwrite an account's profile.
 *
 * A company that was rejected for the contact is left out, unless a person sends it (`isByHand`, #747).
 */
export function updateContactWithProfile(
  id: string,
  data: ContactUpdateInput,
  source: string,
  { isByHand = false }: { isByHand?: boolean } = {},
): ContactEditResult | undefined {
  if (data.company === undefined && data.orgId === undefined && data.employments === undefined) {
    return writeContactWithProfile(id, data, source);
  }
  return db.transaction(() => {
    const kept = leaveOutRejected(id, data, { showPrivate: isByHand || data.keepPrivateRows === false, isByHand });
    const result = writeContactWithProfile(id, kept.data, source);
    if (!result || kept.left.length === 0) return result;
    // An entry that was emptied there counts as one without a company here.
    const emptied = new Set(kept.left.flatMap((left) => (left.field === "employments" ? left.entries.filter((entry) => !data.employments![entry].id) : [])));
    const notStored = result.notStored.flatMap((left): NotStoredField[] => {
      if (left.field !== "employments") return [left];
      const entries = left.entries.filter((entry) => !emptied.has(entry));
      return entries.length > 0 ? [{ ...left, entries }] : [];
    });
    return { contact: result.contact, notStored: [...notStored, ...kept.left] };
  }, { behavior: "immediate" });
}

function writeContactWithProfile(id: string, data: ContactUpdateInput, source: string): ContactEditResult | undefined {
  const sendsProfile = [...CONTACT_PROFILE_FIELDS, ...DERIVED_FIELDS].some(
    (field) => data[field] !== undefined,
  );
  const leftOut = findUnstorableEmployments(id, data.employments ?? [], data.keepPrivateRows);
  const jobsNotStored: NotStoredField[] =
    leftOut.length > 0 ? [{ field: "employments", reason: "no_company", entries: leftOut }] : [];
  if (!sendsProfile) {
    const contact = updateContact(id, data, source);
    return contact && { contact, notStored: jobsNotStored };
  }

  // One transaction, so a refused update stores no profile value either. Immediate, because it
  // reads before it writes.
  return db.transaction(
    () => {
      const before = getContactById(id);
      if (!before) return undefined;
      const contact = updateContact(id, data, source);
      if (!contact) return undefined;

      const notStored: NotStoredField[] = [...jobsNotStored];
      const stored: ContactProfileField[] = [];
      for (const field of CONTACT_PROFILE_FIELDS) {
        if (data[field] === undefined) continue;
        const value = profileValueOrNull(data[field]);
        if (value === before[field]) continue;
        const identity = pickProfileFieldIdentity(before.identities, field);
        if (!identity) {
          notStored.push({ field, reason: "no_account" });
          continue;
        }
        // Not `updateIdentity`: its claim guard refuses an account an organization also holds.
        db.update(contactIdentities)
          .set({
            ...resolveProfileValues(getIdentityById(identity.id), { [CONTACT_PROFILE_COLUMNS[field]]: value }),
            updatedAt: Math.floor(Date.now() / 1000),
          })
          .where(eq(contactIdentities.id, identity.id))
          .run();
        stored.push(field);
      }
      for (const field of DERIVED_FIELDS) {
        if (data[field] === undefined || (data[field] || null) === before[field]) continue;
        notStored.push({ field, reason: "derived_field" });
      }

      if (stored.length === 0) return { contact, notStored };
      // The value given when the contact was created ends here, or a clear would show it again (#561).
      const metadata = dropContactProfileMetadata(contact.metadata, stored);
      if (metadata !== undefined) updateContact(id, { metadata }, source);
      recalcEnrichment(id);
      return { contact: getContactById(id)!, notStored };
    },
    { behavior: "immediate" },
  );
}

/**
 * Take an account off a contact because it is somebody else's (#766). What was typed or filled in on
 * it was about this contact, so it stays here: on the account an edit would go to now, or with the
 * contact, like a value given at creation, when there is no such account or one has its own value.
 * A text that the platform sent is about the other person and goes with the account (#754).
 */
export function takeAccountOffContact(account: ContactIdentity, source: string): void {
  db.transaction(
    () => {
      const id = account.contactId;
      if (!removeIdentityForContact(id, account.id)) return;
      const contact = getContactById(id)!;
      const onAccount: Partial<Record<ContactProfileField, string>> = {};
      const withContact: Partial<Record<ContactProfileField | "avatarUrl", string>> = {};
      for (const field of CONTACT_PROFILE_FIELDS) {
        const column = CONTACT_PROFILE_COLUMNS[field];
        const value = profileValueOrNull(account[column]);
        if (value === null || isTextFromPlatform(account, column)) continue;
        const next = pickProfileFieldIdentity(contact.identities, field);
        (next && profileValueOrNull(next[column]) === null ? onAccount : withContact)[field] = value;
      }
      // A contact's own picture is always a web address. An account can also show one without a scheme (`//host/…`),
      // which gets one here, and an uploaded or embedded picture, which has no place on the contact and goes with it.
      const shown = shownAvatarUrl(account.avatarUrl);
      const avatarUrl = usableAvatarUrl(shown?.startsWith("//") ? `https:${shown}` : shown);
      if (avatarUrl) withContact.avatarUrl = avatarUrl;

      const root = Object.keys(withContact).length > 0 ? parseContactMetadata(contact.metadata, true) : undefined;
      if (root) {
        const contactProfile = { ...(root.contactProfile as object | undefined), ...withContact };
        updateContact(id, { metadata: JSON.stringify({ ...root, contactProfile }) }, source);
      }
      if (Object.keys(onAccount).length > 0) updateContactWithProfile(id, onAccount, source);
      recalcEnrichment(id);
    },
    { behavior: "immediate" },
  );
}
