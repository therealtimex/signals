import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { resolveCurrentEmployment } from "@/lib/db/queries/contact-employments";
import { getOrgById } from "@/lib/db/queries/orgs";
import {
  pickPrimaryIdentity,
  profileValueOrNull,
  readContactProfile,
  resolveContactProfile,
} from "@/lib/db/queries/resolve-contact-profile";
import { contactIdentities, contacts } from "@/lib/db/schema";
import type { ContactIdentity } from "@/lib/db/types";
import { accountLabelForModel, contactNameForModel, NAME_NOT_KNOWN } from "@/lib/privacy/contact-labels";
import type { RelationshipGoal } from "@/lib/relationship-goals";
import { channelName, type PrimaryChannel } from "@/lib/runbook/channels";

/** The CRM facts a runbook is written against. Shared-scope facts only, and no email address or phone number as a name or handle. */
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
  /** Null without an account, or when nothing names it alone. */
  primaryChannel: PrimaryChannel | null;
};

export type RunbookEvidenceBundle = {
  evidence: RunbookEvidence;
  evidenceHash: string;
  identityIds: string[];
  orgIds: string[];
};

/** The research agent reads it, and a Google account's handle is the contact's email address (#67). */
function handleForAgent(row: ContactIdentity): string | null {
  return accountLabelForModel(row.platform, row.platformHandle);
}

function primaryChannelOf(identities: ContactIdentity[]): PrimaryChannel | null {
  const primary = pickPrimaryIdentity(identities);
  if (!primary) return null;
  const accountOf = (row: ContactIdentity) => ({ platform: row.platform, handle: handleForAgent(row) });
  const channel = channelName(accountOf(primary), identities.map(accountOf));
  return channel ? { channel, marked: Boolean(primary.isPrimary) } : null;
}

/**
 * Who the contact is, and the hash that tells when that changed. The hash leaves out seen posts,
 * metrics, interactions, persona text and niches: the research itself adds or refreshes those, so
 * hashing them would make every runbook stale the moment it was written. The contact id is in it, so
 * a runbook that a merge moves to another contact reads as stale. The contact's own `bio` and
 * `location` are hashed through its identities, where they come from: which identity supplies them
 * can depend on the last sync, and a sync alone changes nothing about the contact. A value given when
 * the contact was created is hashed too, when there is one. The primary account is left out, because a
 * sync can change it as well. An empty `bio` or `location`, or one of only spaces, is
 * read as null, as the contact page does. Null for an unknown contact.
 */
export function assembleRunbookEvidence(contactId: string, goal: RelationshipGoal): RunbookEvidenceBundle | null {
  const contact = db.select().from(contacts).where(eq(contacts.id, contactId)).get();
  if (!contact) return null;

  const identityRows = db
    .select()
    .from(contactIdentities)
    .where(and(eq(contactIdentities.contactId, contactId), eq(contactIdentities.isActive, 1)))
    .all();
  const given = readContactProfile(contact.metadata);
  const profile = resolveContactProfile({ identities: identityRows, legacy: given });
  const employment = resolveCurrentEmployment(contactId, { visibility: "shared" });
  const org = employment ? getOrgById(employment.orgId) : undefined;

  const evidence: RunbookEvidence = {
    contactId,
    goal,
    name: contactNameForModel(contact.name) ?? NAME_NOT_KNOWN,
    title: employment?.title ?? null,
    company: employment?.orgName.trim() || null,
    location: profile.location,
    bio: profile.bio,
    identities: identityRows
      .map((row) => {
        const identity = {
          platform: row.platform,
          handle: handleForAgent(row),
          bio: profileValueOrNull(row.bio),
          location: profileValueOrNull(row.location),
        };
        return { identity, key: JSON.stringify(identity) };
      })
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .map(({ identity }) => identity),
    org: org ? { name: org.name, domain: org.domain } : null,
    primaryChannel: primaryChannelOf(identityRows),
  };
  const { bio: _bio, location: _location, primaryChannel: _primaryChannel, ...facts } = evidence;
  const hashed = given.bio || given.location ? { ...facts, given: { bio: given.bio, location: given.location } } : facts;
  return {
    evidence,
    // Every key above is written in a fixed order, so equal facts give equal JSON.
    evidenceHash: createHash("sha256").update(JSON.stringify(hashed)).digest("hex"),
    identityIds: identityRows.map((row) => row.id).sort(),
    orgIds: org ? [org.id] : [],
  };
}
