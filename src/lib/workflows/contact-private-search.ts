import { resolveSurvivingContactId } from "@/lib/contacts/dedupe/merge";
import { listContactChannels } from "@/lib/db/queries/contact-channels";
import { getContactById } from "@/lib/db/queries/contacts";
import { listIdentitiesByContact } from "@/lib/db/queries/identities";
import { isResearchPlatform, withoutPrivateIdentifiers } from "@/lib/privacy/public-research";
import { readPrivateValues, type PrivateValues } from "@/lib/privacy/reported-searches";

/** The contact's own numbers and addresses, private ones included: a search with one of them is to be noticed (#743). */
export function listPrivateValues(reportedContactId: string): PrivateValues {
  // The contact can have been merged into another one while the run was at work.
  const contactId = resolveSurvivingContactId(reportedContactId);
  return readPrivateValues([
    // A name can have numbers of another kind in it, such as years.
    ...[...new Set([reportedContactId, contactId])].flatMap((id) =>
      (getContactById(id)?.name ?? "").split(/\s*(?<![\p{L}\p{N}._%-])(?=\+)/u).filter((part) => withoutPrivateIdentifiers(part) !== part)),
    ...listContactChannels(contactId).map((channel) => channel.value),
    ...listIdentitiesByContact(contactId).flatMap((identity) =>
      isResearchPlatform(identity.platform) ? [] : [identity.platformHandle, identity.platformUserId, identity.platformUrl]),
  ]);
}
