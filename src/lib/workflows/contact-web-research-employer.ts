import { corporateEmailDomain } from "@/lib/contacts/corporate-domain";
import { getContactById } from "@/lib/db/queries/contacts";
import { getOrgById } from "@/lib/db/queries/orgs";
import type { ContactWebResearchEmployer } from "@/lib/workflows/contact-web-research";

/**
 * The current employer that the brief may name (#385): a shared job at a shared company. The domain
 * is null when the company has none, or one of a free mail provider, where no address is predicted.
 */
export function readContactWebResearchEmployer(contactId: string): ContactWebResearchEmployer | null {
  const contact = getContactById(contactId, { sharedOnly: true });
  const orgId = contact?.currentEmployment?.orgId;
  const isCurrent = contact?.employments.some((job) => job.orgId === orgId && job.isCurrent);
  const org = orgId && isCurrent ? getOrgById(orgId) : undefined;
  if (!org || org.scope !== "shared") return null;
  return { orgId: org.id, name: org.name, domain: org.domain ? corporateEmailDomain(`name@${org.domain}`) : null };
}
