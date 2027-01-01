import { resolveSurvivingContactId } from "@/lib/contacts/dedupe/merge";
import { listContactChannels } from "@/lib/db/queries/contact-channels";
import { getContactById } from "@/lib/db/queries/contacts";
import { listIdentitiesByContact } from "@/lib/db/queries/identities";
import { isResearchPlatform } from "@/lib/privacy/public-research";
import { readPrivateValues, type PrivateValues } from "@/lib/privacy/reported-searches";

/**
 * Channels whose value is an address or a number: all of it is read. In one of any other kind (Telegram, Signal, Zalo,
 * WeChat, Discord, Slack, other) can also stand a handle, an ID or a page. There only an email address counts, a phone
 * number that stands by itself, also behind a label, and the number in an address that a messenger has for it.
 */
const NUMBER_KINDS = ["email", "phone", "whatsapp", "imessage"];

/** The contact's own numbers and addresses, private ones included: a search with one of them is to be noticed (#743). */
export function listPrivateValues(reportedContactId: string): PrivateValues {
  // The contact can have been merged into another one while the run was at work.
  const contactId = resolveSurvivingContactId(reportedContactId);
  const channels = listContactChannels(contactId);
  const valuesOf = (areNumbers: boolean) =>
    channels.flatMap(({ channelType, value }) => (NUMBER_KINDS.includes(channelType) === areNumbers ? [value] : []));
  return readPrivateValues(
    [
      ...valuesOf(true),
      ...listIdentitiesByContact(contactId).flatMap((identity) =>
        isResearchPlatform(identity.platform) ? [] : [identity.platformHandle, identity.platformUserId, identity.platformUrl]),
    ],
    [...new Set([reportedContactId, contactId])].map((id) => getContactById(id)?.name),
    valuesOf(false),
  );
}
