import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { resolveCurrentEmployment } from "@/lib/db/queries/contact-employments";
import { getOrgById } from "@/lib/db/queries/orgs";
import { resolveContactProfile } from "@/lib/db/queries/resolve-contact-profile";
import { contactIdentities, contacts } from "@/lib/db/schema";
import type { RelationshipGoal } from "@/lib/relationship-goals";

/** The CRM facts a runbook is written against. Shared-scope facts only. */
export type RunbookEvidence = {
  contactId: string;
  goal: RelationshipGoal;
  name: string;
  title: string | null;
  company: string | null;
  location: string | null;
  bio: string | null;
  identities: Array<{ platform: string; handle: string | null; bio: string | null; location: string | null }>;
  org: { name: string; domain: string | null } | null;
};

export type RunbookEvidenceBundle = {
  evidence: RunbookEvidence;
  evidenceHash: string;
  identityIds: string[];
  orgIds: string[];
};

/**
 * Who the contact is, and the hash that tells when that changed. The hash leaves out seen posts,
 * metrics, interactions, persona text and niches: the research itself adds or refreshes those, so
 * hashing them would make every runbook stale the moment it was written. The contact id is in it, so
 * a runbook that a merge moves to another contact reads as stale. The contact's own `bio` and
 * `location` are hashed through its identities, where they come from: which identity supplies them
 * can depend on the last sync, and a sync alone changes nothing about the contact. Null for an
 * unknown contact.
 */
export function assembleRunbookEvidence(contactId: string, goal: RelationshipGoal): RunbookEvidenceBundle | null {
  const contact = db.select().from(contacts).where(eq(contacts.id, contactId)).get();
  if (!contact) return null;

  const identityRows = db
    .select()
    .from(contactIdentities)
    .where(and(eq(contactIdentities.contactId, contactId), eq(contactIdentities.isActive, 1)))
    .all();
  const profile = resolveContactProfile({ identities: identityRows });
  const employment = resolveCurrentEmployment(contactId, { visibility: "shared" });
  const org = employment ? getOrgById(employment.orgId) : undefined;

  const evidence: RunbookEvidence = {
    contactId,
    goal,
    name: contact.name,
    title: employment?.title ?? null,
    company: employment?.orgName.trim() || null,
    location: profile.location,
    bio: profile.bio,
    identities: identityRows
      .map((row) => ({
        platform: row.platform,
        handle: row.platformHandle,
        bio: row.bio,
        location: row.location,
      }))
      .map((identity) => ({ identity, key: JSON.stringify(identity) }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .map(({ identity }) => identity),
    org: org ? { name: org.name, domain: org.domain } : null,
  };
  const { bio: _bio, location: _location, ...hashed } = evidence;
  return {
    evidence,
    // Every key above is written in a fixed order, so equal facts give equal JSON.
    evidenceHash: createHash("sha256").update(JSON.stringify(hashed)).digest("hex"),
    identityIds: identityRows.map((row) => row.id).sort(),
    orgIds: org ? [org.id] : [],
  };
}
