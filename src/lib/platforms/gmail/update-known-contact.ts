import { db } from "@/lib/db/client";
import { getContactById, updateContact, type ContactWriteInput } from "@/lib/db/queries/contacts";
import { changedParts, nameAfterCard } from "@/lib/platforms/gmail/known-contact-name";

/**
 * Write what a Google card or person says to a contact Signals already has. A value Google doesn't
 * have is undefined here and changes nothing.
 *
 * `updateContact` makes the full name of the first and last name, which drops a middle name or a
 * suffix ("John Smith Jr." becomes "John Smith"). So a first or last name that is already stored
 * isn't passed on. When one did change, `nameAfterCard` says what the full name becomes.
 */
export function updateKnownContact(contactId: string, card: ContactWriteInput, source?: string): void {
  const known = getContactById(contactId);
  if (!known) return;
  const { name: _name, ...details } = card;
  const { firstName, lastName } = changedParts(known, card);

  db.transaction(() => {
    updateContact(contactId, { ...details, firstName, lastName }, source);
    if (firstName || lastName) updateContact(contactId, { name: nameAfterCard(known, card) }, source);
  });
}
