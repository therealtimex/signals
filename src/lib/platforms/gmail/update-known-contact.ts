import { db } from "@/lib/db/client";
import { getContactById, parseName, updateContact, type ContactWriteInput } from "@/lib/db/queries/contacts";
import { changedParts, nameAfterCard } from "@/lib/platforms/gmail/known-contact-name";
import { isRealName } from "@/lib/platforms/gmail/same-person";

/**
 * Write what a Google card or person says to a contact Signals already has. A value Google doesn't
 * have is undefined here and changes nothing.
 *
 * `updateContact` makes the full name of the first and last name, which drops a middle name or a
 * suffix ("John Smith Jr." becomes "John Smith"). So a first or last name that is already stored
 * isn't passed on. When one did change, `nameAfterCard` says what the full name becomes.
 *
 * A contact without a real name, such as one that is called like its email address, gets the card's.
 */
export function updateKnownContact(contactId: string, card: ContactWriteInput, source?: string): void {
  const known = getContactById(contactId);
  if (!known) return;
  const { name: _name, ...details } = card;
  if (!isRealName(known.name) && isRealName(card.name)) {
    const { firstName, lastName } = card.firstName || card.lastName ? card : parseName(card.name);
    db.transaction(() => {
      updateContact(contactId, { ...details, firstName: firstName ?? null, lastName: lastName ?? null }, source);
      updateContact(contactId, { name: card.name }, source);
    });
    return;
  }
  const { firstName, lastName } = changedParts(known, card);

  db.transaction(() => {
    updateContact(contactId, { ...details, firstName, lastName }, source);
    if (firstName || lastName) updateContact(contactId, { name: nameAfterCard(known, card) }, source);
  });
}
