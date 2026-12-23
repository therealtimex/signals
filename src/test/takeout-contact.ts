import { findContactByChannel } from "@/lib/db/queries/contact-channels";
import { importTakeoutContacts } from "@/lib/platforms/gmail/takeout-import";
import { parseTakeoutVcards } from "@/lib/platforms/gmail/takeout-parse";

/**
 * A contact from the real Google Contacts import: its Google account's handle is the email address,
 * and without a name on the card, so is the contact's name.
 */
export function importTakeoutContact(email: string, name?: string) {
  const card = ["BEGIN:VCARD", "VERSION:3.0", ...(name ? [`FN:${name}`] : []), `EMAIL:${email}`, "END:VCARD"];
  const result = importTakeoutContacts(parseTakeoutVcards(card.join("\r\n")));
  const contact = findContactByChannel("email", email);
  if (result.errors.length > 0 || !contact) throw new Error(`import failed: ${result.errors.join("; ")}`);
  return contact;
}

/** Throws when the address is anywhere in the payload, in any case. */
export function assertNoAddress(payload: unknown, email: string): void {
  if (JSON.stringify(payload).toLowerCase().includes(email.toLowerCase())) {
    throw new Error(`The email address is in the payload: ${email}`);
  }
}
