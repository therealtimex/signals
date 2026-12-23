import { db } from "@/lib/db/client";
import { getContactById, parseName, updateContact, type ContactWriteInput } from "@/lib/db/queries/contacts";
import { nameChange } from "@/lib/platforms/gmail/known-contact-name";
import { isRealName, type PersonName } from "@/lib/platforms/gmail/same-person";

/**
 * Write what a Google card or person says to a contact Signals already has. A value Google doesn't
 * have is undefined here and changes nothing.
 *
 * `updateContact` makes the full name of the first and last name, which drops a middle name or a
 * suffix ("John Smith Jr." becomes "John Smith"). So a first or last name that is already stored
 * isn't passed on. `nameChange` says what becomes of the full name when one did change, for
 * which it can need `seen`, the name the card had before.
 *
 * A contact without a real name, such as one that is called like its email address, gets the card's.
 */
export function updateKnownContact(
  contactId: string,
  card: ContactWriteInput,
  { source, seen, isFromCard }: { source?: string; seen?: PersonName; isFromCard?: boolean } = {},
): void {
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
  const { name, firstName, lastName } = nameChange(known, card, seen, isFromCard);

  db.transaction(() => {
    updateContact(contactId, { ...details, firstName, lastName }, source);
    if (name) updateContact(contactId, { name }, source);
  });
}
