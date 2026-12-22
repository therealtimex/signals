import { db } from "@/lib/db/client";
import { getContactById, updateContact, type ContactWriteInput } from "@/lib/db/queries/contacts";
import { takeoutNameKey } from "@/lib/platforms/gmail/takeout-parse";

type StoredName = { name: string; firstName: string | null; lastName: string | null };

/**
 * The full name after a card without a usable full name changed the first or last name. Everything
 * else in the stored name stays: a middle name, a suffix, and a longer form of the same name.
 */
function withChangedPart(known: StoredName, part: "firstName" | "lastName", value: string): string {
  const words = ` ${known.name} `;
  if (words.includes(` ${value} `)) return known.name;

  const old = known[part] ? ` ${known[part]} ` : null;
  const at = !old ? -1 : part === "firstName" ? words.indexOf(old) : words.lastIndexOf(old);
  if (old && at >= 0) return `${words.slice(0, at)} ${value} ${words.slice(at + old.length)}`.trim();

  // A name that is only the other part loses nothing when this one is added.
  if (part === "firstName") return known.name === known.lastName ? `${value} ${known.name}` : known.name;
  return known.name === known.firstName ? `${known.name} ${value}` : known.name;
}

/**
 * Write what a Google card or person says to a contact Signals already has. A value Google doesn't
 * have is undefined here and changes nothing.
 *
 * `updateContact` makes the full name of the first and last name, which drops a middle name or a
 * suffix ("John Smith Jr." becomes "John Smith"). So a first or last name that is already stored
 * isn't passed on. When one did change, the contact gets the card's full name if that has both.
 * Otherwise it keeps its own full name with only the changed part replaced.
 */
export function updateKnownContact(contactId: string, card: ContactWriteInput, source?: string): void {
  const known = getContactById(contactId);
  if (!known) return;
  const { name: fullName, ...details } = card;
  const firstName = card.firstName === known.firstName ? undefined : card.firstName;
  const lastName = card.lastName === known.lastName ? undefined : card.lastName;

  // A card can lack one of the two, or show less than both, like only a nickname.
  const shown = takeoutNameKey(fullName ?? "");
  const showsBoth = [card.firstName, card.lastName].every((part) => part && shown.includes(takeoutNameKey(part)));
  let name = showsBoth && fullName ? fullName : known.name;
  if (!showsBoth && firstName) name = withChangedPart(known, "firstName", firstName);
  if (!showsBoth && lastName) {
    name = withChangedPart({ ...known, name, firstName: firstName ?? known.firstName }, "lastName", lastName);
  }

  db.transaction(() => {
    updateContact(contactId, { ...details, firstName, lastName }, source);
    if (firstName || lastName) updateContact(contactId, { name }, source);
  });
}
