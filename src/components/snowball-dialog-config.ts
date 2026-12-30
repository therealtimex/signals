import type { Contact, ContactIdentity, Org } from "@/lib/db/types";
import { isResearchHandle, withoutPrivateIdentifiers } from "@/lib/privacy/public-research";
import { buildNetworkSnowballRunConfig, type NetworkSnowballConfig } from "@/lib/workflows/network-snowball";

export function buildSnowballDialogRunConfig(config: NetworkSnowballConfig, orgId?: string) {
  return { ...buildNetworkSnowballRunConfig(config), ...(orgId ? { orgId } : {}) };
}

type SeedContact = Pick<Contact, "id" | "name"> & {
  identities: ReadonlyArray<Pick<ContactIdentity, "platform" | "platformHandle" | "isPrimary" | "isActive">>;
};

/**
 * What the dialog starts from on a contact's page: the handle of a public profile, the main account's first, or
 * else the name without a phone number or email address, or else the contact's ID (#743).
 */
export function contactSnowballSeed({ id, name, identities }: SeedContact): string {
  const isPublic = (identity: SeedContact["identities"][number]) =>
    Boolean(identity.isActive) && isResearchHandle(identity.platform, identity.platformHandle);
  const profile = identities.find((identity) => identity.isPrimary && isPublic(identity)) ?? identities.find(isPublic);
  return profile ? `@${profile.platformHandle!.replace(/^@/, "")}` : withoutPrivateIdentifiers(name) ?? id;
}

/** The same on a company's page. */
export function orgSnowballSeed({ id, name }: Pick<Org, "id" | "name">): string {
  return withoutPrivateIdentifiers(name) ?? id;
}
