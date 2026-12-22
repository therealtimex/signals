import { db } from "@/lib/db/client";
import { getContactById, updateContact, type ContactWriteInput } from "@/lib/db/queries/contacts";

/**
 * Write what a Google card or person says to a contact Signals already has. A value Google doesn't
 * have is undefined here and changes nothing.
 *
 * `updateContact` makes the full name of the first and last name, which drops a middle name or a
 * suffix ("John Smith Jr." becomes "John Smith"). So a first or last name that is already stored
 * isn't passed on, and when one did change, the contact gets the card's full name.
 */
export function updateKnownContact(contactId: string, card: ContactWriteInput, source?: string): void {
  const known = getContactById(contactId);
  const { name: fullName, ...details } = card;
  const firstName = card.firstName === known?.firstName ? undefined : card.firstName;
  const lastName = card.lastName === known?.lastName ? undefined : card.lastName;

  db.transaction(() => {
    updateContact(contactId, { ...details, firstName, lastName }, source);
    // With only one of the two on the card, its full name would drop the other one.
    if ((firstName || lastName) && card.firstName && card.lastName) {
      updateContact(contactId, { name: fullName }, source);
    }
  });
}
