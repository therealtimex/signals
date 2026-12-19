import type { ContactExploreIdentity } from "@/lib/db/queries/contact-explore";

/**
 * Display ordering for the header and platform-stats list. The card's serialized identities arrive
 * in stable import order (for the playbook/dispatch tie-break); display consumers re-sort their own
 * copies with this comparator, so the presentation order is unchanged.
 */
export function compareIdentitiesForDisplay(
  a: ContactExploreIdentity,
  b: ContactExploreIdentity,
): number {
  if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
  const aFollowers = a.followersCount ?? -1;
  const bFollowers = b.followersCount ?? -1;
  if (bFollowers !== aFollowers) return bFollowers - aFollowers;
  return a.createdAt - b.createdAt;
}

export function selectPrimaryIdentity(
  identities: ContactExploreIdentity[],
): ContactExploreIdentity | null {
  if (identities.length === 0) return null;
  const sorted = [...identities].sort(compareIdentitiesForDisplay);
  return sorted[0] ?? null;
}
