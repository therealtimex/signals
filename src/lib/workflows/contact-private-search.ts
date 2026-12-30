import { listContactChannels } from "@/lib/db/queries/contact-channels";
import { getContactById } from "@/lib/db/queries/contacts";
import { listIdentitiesByContact } from "@/lib/db/queries/identities";
import { isResearchPlatform, withoutPrivateIdentifiers } from "@/lib/privacy/public-research";
import { readPrivateValues, type PrivateValues } from "@/lib/privacy/reported-searches";

/** The contact's own numbers and addresses, private ones included: a search with one of them is to be noticed (#743). */
export function listPrivateValues(contactId: string): PrivateValues {
  const name = getContactById(contactId)?.name ?? null;
  return readPrivateValues([
    // A name can have numbers of another kind in it, such as years.
    withoutPrivateIdentifiers(name) === name ? null : name,
    ...listContactChannels(contactId).map((channel) => channel.value),
    ...listIdentitiesByContact(contactId)
      .filter((identity) => !isResearchPlatform(identity.platform))
      .flatMap((identity) => [identity.platformHandle, identity.platformUserId, identity.platformUrl]),
  ]);
}
