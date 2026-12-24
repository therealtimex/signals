import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { contactIdentities } from "@/lib/db/schema";
import type { ContactDTO } from "@/lib/db/queries/contact-dto";
import {
  getContactById,
  recalcEnrichment,
  updateContact,
  type ContactUpdateInput,
} from "@/lib/db/queries/contacts";
import { resolveProfileValues } from "@/lib/db/identity-profile-values";
import { getIdentityById } from "@/lib/db/queries/identities";
import {
  CONTACT_PROFILE_COLUMNS,
  CONTACT_PROFILE_FIELDS,
  dropContactProfileMetadata,
  pickProfileFieldIdentity,
  profileValueOrNull,
  type ContactProfileField,
} from "@/lib/db/queries/resolve-contact-profile";

/** Read from the uploaded photo, the accounts or the avatar given at creation; no one place to store an edit. */
const DERIVED_FIELDS = ["avatarUrl", "photoUrl", "profileUrl"] as const;

/**
 * - `no_account`: the field is kept on one of the contact's accounts, and the contact has none.
 * - `derived_field`: the field is worked out from the sources above. Set it there.
 */
export type NotStoredField =
  | { field: ContactProfileField; reason: "no_account" }
  | { field: (typeof DERIVED_FIELDS)[number]; reason: "derived_field" };

export type ContactEditResult = { contact: ContactDTO; notStored: NotStoredField[] };

/**
 * `updateContact` for a person's or an agent's edit of one contact (#754): it also stores
 * headline, location, website and bio on the account each is shown from, and names every changed
 * value it did not store.
 *
 * `updateContact` itself keeps dropping these fields. Imports send them through it, and must not
 * overwrite an account's profile.
 */
export function updateContactWithProfile(
  id: string,
  data: ContactUpdateInput,
  source: string,
): ContactEditResult | undefined {
  const sendsProfile = [...CONTACT_PROFILE_FIELDS, ...DERIVED_FIELDS].some(
    (field) => data[field] !== undefined,
  );
  if (!sendsProfile) {
    const contact = updateContact(id, data, source);
    return contact && { contact, notStored: [] };
  }

  // One transaction, so a refused update stores no profile value either. Immediate, because it
  // reads before it writes.
  return db.transaction(
    () => {
      const before = getContactById(id);
      if (!before) return undefined;
      const contact = updateContact(id, data, source);
      if (!contact) return undefined;

      const notStored: NotStoredField[] = [];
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
