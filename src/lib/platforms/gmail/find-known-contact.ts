import type { ChannelType } from "@/lib/db/channel-types";
import { listChannelsByNormalizedValue } from "@/lib/db/queries/contact-channels";
import { getContactsByIds, isContactArchived } from "@/lib/db/queries/contacts";
import { takeoutNameKey } from "@/lib/platforms/gmail/takeout-parse";

/** Every contact that isn't archived and has one of these phone numbers or email addresses. */
function contactsWithChannel(type: ChannelType, values: string[]) {
  const ids = values.flatMap((value) => listChannelsByNormalizedValue(type, value).map((channel) => channel.contactId));
  return getContactsByIds([...new Set(ids)]).filter((contact) => !isContactArchived(contact.metadata));
}

/** With several to choose from there is none: a duplicate is better than an overwritten person. */
function theOnly<T>(found: T[]): T | undefined {
  return found.length === 1 ? found[0] : undefined;
}

/**
 * The contact a Google card without an email address or an id of its own belongs to: the full name
 * and one phone number are both equal, and no other contact has both.
 */
export function findContactByNameAndPhone(match: { names: string[]; phones: string[] }) {
  const names = new Set(match.names);
  return theOnly(contactsWithChannel("phone", match.phones).filter((contact) => names.has(takeoutNameKey(contact.name))));
}
