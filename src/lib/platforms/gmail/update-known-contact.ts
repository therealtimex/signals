import { db } from "@/lib/db/client";
import { getContactById, parseName, updateContact, type ContactWriteInput } from "@/lib/db/queries/contacts";
import { nameChange } from "@/lib/platforms/gmail/known-contact-name";
import { fullNameOf, hasRealName, isRealName, type PersonName } from "@/lib/platforms/gmail/same-person";

/**
 * The first and last name of a contact that has only one of them, when its card shows a full name without
 * saying which is which: what stands before or behind the stored one is the other.
 */
function besideStoredPart(shown: string, { firstName, lastName }: PersonName): PersonName {
  if (!isRealName(lastName) && shown.startsWith(`${firstName} `)) return { firstName, lastName: shown.slice(firstName!.length).trim() };
  if (!isRealName(firstName) && shown.endsWith(` ${lastName}`)) return { firstName: shown.slice(0, -lastName!.length).trim(), lastName };
  return {};
}

/**
 * Write what a Google card or person says to a contact Signals already has. A value Google doesn't
 * have is undefined here and changes nothing.
 *
 * `updateContact` makes the full name of the first and last name, which drops a middle name or a
 * suffix ("John Smith Jr." becomes "John Smith"). So a first or last name that is already stored
 * isn't passed on. `nameChange` says what becomes of the full name when one did change, for
 * which it can need `seen`, the name the card had before.
 *
 * A contact without a real name, such as one that is called like its email address, gets the card's. When
 * it has a first or a last name, a card with only one of the two doesn't take the other one away.
 */
export function updateKnownContact(
  contactId: string,
  card: ContactWriteInput,
  { source, seen, isFromCard }: { source?: string; seen?: PersonName; isFromCard?: boolean } = {},
): void {
  const stored = getContactById(contactId);
  if (!stored) return;
  const ownName = fullNameOf(stored);
  const { name: _name, ...details } = card;
  if (!isRealName(stored.name) && isRealName(card.name)) {
    const guessed = isRealName(ownName) ? besideStoredPart(card.name, stored) : parseName(card.name);
    const { firstName, lastName } = card.firstName || card.lastName ? card : guessed;
    if (!isRealName(ownName) || (firstName && lastName)) {
      db.transaction(() => {
        updateContact(contactId, { ...details, firstName: firstName ?? null, lastName: lastName ?? null }, source);
        updateContact(contactId, { name: card.name }, source);
      });
      return;
    }
  }
  // A card without a name says nothing about the contact's.
  const known = isRealName(ownName) && hasRealName(card) ? { ...stored, name: ownName } : stored;
  const { name = known.name === stored.name ? undefined : known.name, firstName, lastName } = nameChange(known, card, seen, isFromCard);

  db.transaction(() => {
    updateContact(contactId, { ...details, firstName, lastName }, source);
    if (name) updateContact(contactId, { name }, source);
  });
}
