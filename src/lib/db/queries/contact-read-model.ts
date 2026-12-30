import { eq, inArray, and, sql, type Placeholder } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { prepareOnce } from "@/lib/db/prepare-once";
import { withoutNote } from "@/lib/db/import-notes";
import { publicIdentity } from "@/lib/db/identity-profile-values";
import { contactChannels, contactIdentities, contacts, mediaAttachments, orgs } from "@/lib/db/schema";
import { assembleContactDto, type ContactDTO, type ContactEmploymentDTO } from "@/lib/db/queries/contact-dto";
import { readEmploymentsAsStored } from "@/lib/db/queries/current-employment";
import type { Contact } from "@/lib/db/types";

export type ContactDtoOptions = {
  /** Leave out private channels and employments, and employments at a private company. */
  sharedOnly?: boolean;
};

type Ids = (string | Placeholder)[];

// Insertion order (rowid), made explicit: dispatch tie-breaks goal-tactic identity selection on
// this order for batch imports whose rows share one createdAt second, and the explore card
// carries the same order as importOrder, so preview and dispatch agree.
const identitiesOf = (ids: Ids) =>
  db.select().from(contactIdentities).where(inArray(contactIdentities.contactId, ids)).orderBy(sql`rowid`);

const channelsOf = (ids: Ids, sharedOnly?: boolean) =>
  db
    .select()
    .from(contactChannels)
    .where(and(inArray(contactChannels.contactId, ids), sharedOnly ? eq(contactChannels.scope, "shared") : undefined));

const avatarsOf = (ids: Ids) =>
  db
    .select()
    .from(mediaAttachments)
    .where(
      and(
        eq(mediaAttachments.parentType, "contact"),
        inArray(mediaAttachments.parentId, ids),
        eq(mediaAttachments.role, "avatar"),
      ),
    );

const orgsOf = (ids: Ids) => db.select().from(orgs).where(inArray(orgs.id, ids));

const id = sql.placeholder("id");
const contactById = prepareOnce(() => db.select().from(contacts).where(eq(contacts.id, id)).prepare());
const identitiesOfOne = prepareOnce(() => identitiesOf([id]).prepare());
const channelsOfOne = prepareOnce(() => channelsOf([id]).prepare());
const avatarsOfOne = prepareOnce(() => avatarsOf([id]).prepare());
const oneOrg = prepareOnce(() => orgsOf([id]).prepare());

export function attachContactDtos(rows: Contact[], opts?: ContactDtoOptions): ContactDTO[] {
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);
  const one = ids.length === 1 ? { id: ids[0] } : undefined;

  const allIdentities = (one ? identitiesOfOne().all(one) : identitiesOf(ids).all()).map(publicIdentity);
  const allChannels = (one && !opts?.sharedOnly ? channelsOfOne().all(one) : channelsOf(ids, opts?.sharedOnly).all()).map(withoutNote);

  const storedEmployments = readEmploymentsAsStored(ids).map(withoutNote);

  const avatarAttachments = one ? avatarsOfOne().all(one) : avatarsOf(ids).all();

  const orgIds = [...new Set(storedEmployments.map((employment) => employment.orgId))];
  const orgRows =
    orgIds.length === 0 ? [] : orgIds.length === 1 ? oneOrg().all({ id: orgIds[0] }) : orgsOf(orgIds).all();
  const orgNameById = new Map(orgRows.map((org) => [org.id, org.name]));
  const privateOrgIds = new Set(orgRows.flatMap((org) => (org.scope === "local_only" ? [org.id] : [])));
  const allEmployments = opts?.sharedOnly
    ? storedEmployments.filter((employment) => employment.scope === "shared" && !privateOrgIds.has(employment.orgId))
    : storedEmployments;

  const identityMap = new Map<string, typeof allIdentities>();
  for (const identity of allIdentities) {
    const list = identityMap.get(identity.contactId) ?? [];
    list.push(identity);
    identityMap.set(identity.contactId, list);
  }

  const channelMap = new Map<string, typeof allChannels>();
  for (const channel of allChannels) {
    const list = channelMap.get(channel.contactId) ?? [];
    list.push(channel);
    channelMap.set(channel.contactId, list);
  }

  const employmentMap = new Map<string, ContactEmploymentDTO[]>();
  for (const employment of allEmployments) {
    const list = employmentMap.get(employment.contactId) ?? [];
    list.push({
      ...employment,
      orgName: orgNameById.get(employment.orgId) ?? "",
    });
    employmentMap.set(employment.contactId, list);
  }

  const avatarAssetByContact = new Map<string, string>();
  for (const attachment of avatarAttachments) {
    avatarAssetByContact.set(attachment.parentId, attachment.mediaAssetId);
  }

  return rows.map((row) =>
    assembleContactDto(
      row,
      identityMap.get(row.id) ?? [],
      channelMap.get(row.id) ?? [],
      employmentMap.get(row.id) ?? [],
      avatarAssetByContact.get(row.id) ?? null,
    ),
  );
}

export function getContactDtoById(contactId: string, opts?: ContactDtoOptions): ContactDTO | undefined {
  const row = contactById().get({ id: contactId });
  if (!row) return undefined;
  return attachContactDtos([row], opts)[0];
}
