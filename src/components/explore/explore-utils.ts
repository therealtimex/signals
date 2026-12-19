import { selectGoalTacticIdentity } from "@/lib/contact-identity-selection";
import type { ContactExploreIdentity } from "@/lib/db/queries/contact-explore";

export function selectPrimaryIdentity(
  identities: ContactExploreIdentity[],
): ContactExploreIdentity | null {
  return selectGoalTacticIdentity(identities) ?? null;
}
