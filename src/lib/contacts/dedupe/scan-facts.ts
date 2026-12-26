import { and, eq, gt, gte, inArray, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { contactChannels, contactEmployments, contactIdentities, contacts, interactions, orgs } from "@/lib/db/schema";
import type { DuplicateGroupMember } from "./detect";
import type { Paused } from "./in-slices";
import { shownName } from "./known-names";
import { identityClaimKey, isRoleAccountEmail, nameWords, orgNameKey, personNameKey } from "./normalize";

/** So few contacts are read at a time that a single query doesn't hold up the server. */
const PAGE_SIZE = 500;

/** What the rules compare of a contact. */
export interface ContactFacts extends DuplicateGroupMember {
  /** Its place among the contacts of the search, the oldest first. */
  at: number;
  nameKey: string;
  nameWords: Set<string>;
  emailKeys: Set<string>;
  handleKeys: Set<string>;
  claimKeys: Set<string>;
  orgIds: Set<string>;
  orgKeys: Set<string>;
  threadKeys: Set<string>;
}

export const NAME_COLUMNS = {
  id: contacts.id,
  name: contacts.name,
  firstName: contacts.firstName,
  lastName: contacts.lastName,
  aliases: contacts.aliases,
  metadata: contacts.metadata,
};
export type NamedContact = Pick<typeof contacts.$inferSelect, keyof typeof NAME_COLUMNS>;

export const LIVE_FILTERS = [
  sql`json_extract(${contacts.metadata}, '$.archived') IS NOT 1`,
  sql`json_extract(${contacts.metadata}, '$.platformActor') IS NOT 1`,
];

export function* pagesOf<T>(all: T[]): Generator<T[], void, void> {
  for (let start = 0; start < all.length; start += PAGE_SIZE) yield all.slice(start, start + PAGE_SIZE);
}

const sentName = (part: "firstName" | "lastName") =>
  sql`coalesce(json_extract(${contactIdentities.platformData}, ${`$.${part}`}), '')`;
/** The name LinkedIn sent with the account. The contact can have been renamed since. */
const ACCOUNT_NAME = sql<string | null>`CASE WHEN ${contactIdentities.platform} = 'linkedin' AND json_valid(${contactIdentities.platformData}) THEN ${sentName("firstName")} || ' ' || ${sentName("lastName")} END`;

const plainHandle = (handle: string | null) => handle?.trim().replace(/^@/, "").toLowerCase();

/**
 * The handle, when it says which account it is. The imports store something else when there is none:
 * for Google always the address, or the name without one, and for LinkedIn the name. Two people
 * can share both, so those are left to the rules for addresses and names.
 */
function accountHandle(
  identity: { platform: string; platformHandle: string | null; accountName: string | null },
  { name, firstName, lastName }: Pick<NamedContact, "name" | "firstName" | "lastName">,
): string | null {
  const handle = plainHandle(identity.platformHandle);
  if (!handle || identity.platform === "gmail" || /\s/.test(handle)) return null;
  if (identity.platform === "linkedin" && !handle.includes("/in/")) {
    const plain = (text: string | null) => (text ?? "").normalize("NFC").trim().toLowerCase();
    if ([name, `${firstName ?? ""} ${lastName ?? ""}`, identity.accountName].map(plain).includes(plain(handle))) return null;
  }
  return handle;
}

/** Whom a contact was merged into. Most weren't, and for those the JSON isn't read. */
const MERGED_INTO = sql<string | null>`CASE WHEN instr(${contacts.metadata}, 'mergedIntoContactId') > 0 AND json_valid(${contacts.metadata}) THEN json_extract(${contacts.metadata}, '$.mergedIntoContactId') END`;

/** Every contact by its id, a page at a time. */
function* contactPages(): Generator<string[], void, void> {
  for (let last = ""; ; ) {
    const page = db.select({ id: contacts.id }).from(contacts).where(gt(contacts.id, last)).orderBy(contacts.id).limit(PAGE_SIZE).all();
    if (page.length === 0) return;
    yield page.map(({ id }) => id);
    last = page.at(-1)!.id;
  }
}

type Read = ContactFacts & Pick<NamedContact, "firstName" | "lastName">;

function* readContacts(contactIds?: string[]): Paused<Read[]> {
  const all: Read[] = [];
  for (const ids of contactIds?.length ? pagesOf([...new Set(contactIds)]) : contactPages()) {
    const rows = db
      .select({
        contactId: contacts.id,
        name: contacts.name,
        firstName: contacts.firstName,
        lastName: contacts.lastName,
        enrichmentScore: contacts.enrichmentScore,
        createdAt: contacts.createdAt,
        isSelf: contacts.isSelf,
      })
      .from(contacts)
      .where(and(inArray(contacts.id, ids), ...LIVE_FILTERS))
      .all();
    for (const row of rows) {
      all.push({
        ...row,
        at: 0,
        nameKey: personNameKey(row.name),
        nameWords: nameWords(row.name),
        emailKeys: new Set(),
        handleKeys: new Set(),
        claimKeys: new Set(),
        orgIds: new Set(),
        orgKeys: new Set(),
        threadKeys: new Set(),
        identityCount: 0,
      });
    }
    yield;
  }
  all.sort((a, b) => a.createdAt - b.createdAt || (a.contactId < b.contactId ? -1 : 1));
  all.forEach((fact, at) => (fact.at = at));
  yield;
  return all;
}

/** Reads what the rules of the tiers need, of all contacts, the given ones or the oldest. `left` is how many aren't among those. */
export function* readFacts(tiers: Set<number>, { contactIds, oldest, sharedOnly }: { contactIds?: string[]; oldest?: number; sharedOnly?: boolean } = {}): Paused<{ all: ContactFacts[]; left: number }> {
  const live = yield* readContacts(contactIds);
  const all = live.slice(0, oldest);
  const orgKeys = new Map<string, string>();

  for (const page of pagesOf(all)) {
    const facts = new Map(page.map((fact) => [fact.contactId, fact]));
    const ids = [...facts.keys()];

    for (const identity of db
      .select({
        contactId: contactIdentities.contactId,
        platform: contactIdentities.platform,
        platformUserId: contactIdentities.platformUserId,
        platformHandle: contactIdentities.platformHandle,
        accountName: ACCOUNT_NAME,
      })
      .from(contactIdentities)
      .where(inArray(contactIdentities.contactId, ids))
      .all()) {
      const fact = facts.get(identity.contactId)!;
      fact.identityCount += 1;
      fact.claimKeys.add(identityClaimKey(identity.platform, identity.platformUserId));
      const handle = accountHandle(identity, fact);
      if (handle) fact.handleKeys.add(`${identity.platform}:${handle}`);
    }
    yield;

    if (tiers.has(1)) {
      for (const channel of db
        .select({ contactId: contactChannels.contactId, valueNormalized: contactChannels.valueNormalized })
        .from(contactChannels)
        .where(and(
          inArray(contactChannels.contactId, ids),
          eq(contactChannels.channelType, "email"),
          sharedOnly ? eq(contactChannels.scope, "shared") : undefined,
        ))
        .all()) {
        // A shared inbox says nothing about identity, so it never becomes tier 1
        // evidence. Two people at one company really can both carry info@acme.com.
        if (isRoleAccountEmail(channel.valueNormalized)) continue;
        facts.get(channel.contactId)!.emailKeys.add(channel.valueNormalized);
      }
      yield;
    }
    if (!tiers.has(2) && !tiers.has(3)) continue;

    for (const employment of db
      .select({ contactId: contactEmployments.contactId, orgId: contactEmployments.orgId, orgName: orgs.name })
      .from(contactEmployments)
      .innerJoin(orgs, eq(orgs.id, contactEmployments.orgId))
      .where(and(
        inArray(contactEmployments.contactId, ids),
        eq(contactEmployments.isCurrent, true),
        sharedOnly ? and(eq(contactEmployments.scope, "shared"), eq(orgs.scope, "shared")) : undefined,
      ))
      .all()) {
      const fact = facts.get(employment.contactId)!;
      fact.orgIds.add(employment.orgId);
      if (!orgKeys.has(employment.orgId)) orgKeys.set(employment.orgId, orgNameKey(employment.orgName));
      const key = orgKeys.get(employment.orgId)!;
      if (key) fact.orgKeys.add(key);
    }
    yield;

    if (!tiers.has(3)) continue;
    for (const interaction of db
      .selectDistinct({
        contactId: interactions.contactId,
        contentItemId: interactions.contentItemId,
        contentPostId: interactions.contentPostId,
      })
      .from(interactions)
      .where(and(inArray(interactions.contactId, ids), sharedOnly ? eq(interactions.scope, "shared") : undefined))
      .all()) {
      const fact = facts.get(interaction.contactId)!;
      if (interaction.contentItemId) fact.threadKeys.add(`item:${interaction.contentItemId}`);
      if (interaction.contentPostId) fact.threadKeys.add(`post:${interaction.contentPostId}`);
    }
    yield;
  }
  return { all, left: live.length - all.length };
}

/** Which of these contacts are still there: not deleted, archived or merged. */
export function readLive(contactIds: string[]): string[] {
  return db.select({ id: contacts.id }).from(contacts).where(and(inArray(contacts.id, contactIds), ...LIVE_FILTERS)).all().map(({ id }) => id);
}

/** Changes with every row that is written, by this connection or another one. */
export function readVersion(): string {
  const { here } = db.get<{ here: number }>(sql`SELECT total_changes() AS here`);
  const { data_version: elsewhere } = db.get<{ data_version: number }>(sql`PRAGMA data_version`);
  return `${here} ${elsewhere}`;
}

/** Who has one of these addresses, if the address or the contact was written since then. Each of them once, because thousands can have the same address. */
export function* readNewHolders(emails: Iterable<string>, since: number): Paused<string[]> {
  const holders = new Set<string>();
  for (const page of pagesOf([...emails])) {
    const isNew = or(gte(contactChannels.updatedAt, since), gte(contacts.updatedAt, since));
    for (const { id } of db
      .selectDistinct({ id: contactChannels.contactId })
      .from(contactChannels)
      .innerJoin(contacts, eq(contacts.id, contactChannels.contactId))
      .where(and(eq(contactChannels.channelType, "email"), inArray(contactChannels.valueNormalized, page), isNew))
      .all()) holders.add(id);
    yield;
  }
  return [...holders];
}

/** Everybody who has the address, or nobody when more different names than `most` are shown there. */
export function* readHoldersOfFewNames(email: string, most: number): Paused<string[]> {
  const isHere = and(eq(contactChannels.channelType, "email"), eq(contactChannels.valueNormalized, email));
  const ids = db.selectDistinct({ id: contactChannels.contactId }).from(contactChannels).where(isHere).all().map(({ id }) => id);
  const names = new Set<string>();
  const holders: string[] = [];
  for (const page of pagesOf(ids)) {
    for (const { id, name } of db.select({ id: contacts.id, name: contacts.name }).from(contacts).where(and(inArray(contacts.id, page), ...LIVE_FILTERS)).all()) {
      names.add(shownName(name));
      holders.push(id);
    }
    if (names.size > most) return [];
    yield;
  }
  return holders;
}

/** So many accounts are looked through at a time. SQLite leaves almost all of them out itself. */
const ACCOUNTS_AT_ONCE = 5000;

/**
 * Who has one of these accounts, given as `claimKeys` and `handleKeys`. No index has the handles, so
 * this goes through all accounts, and SQLite leaves out the ones that can't fit. It only knows upper
 * and lower case of plain letters, so those with other characters are always compared here.
 */
export function* readAccountHolders(claimKeys: Set<string>, handleKeys: Set<string>): Paused<string[]> {
  const holders = new Set<string>();
  if (claimKeys.size === 0 && handleKeys.size === 0) return [];
  const { platform, platformUserId, platformHandle } = contactIdentities;
  const isOneOf = (value: SQL, keys: Set<string>) => sql`lower(${value}) IN (SELECT substr(value, instr(value, ':') + 1) FROM json_each(${JSON.stringify([...keys])}))`;
  const hasOther = (value: SQLWrapper) => sql`${value} GLOB '*[^ -~]*'`;
  const handle = sql`trim(${platformHandle})`;
  const isWanted = or(
    isOneOf(sql`trim(${platformUserId})`, claimKeys),
    isOneOf(sql`CASE WHEN ${handle} LIKE '@%' THEN substr(${handle}, 2) ELSE ${handle} END`, handleKeys),
    hasOther(platformUserId),
    hasOther(platformHandle),
  );
  const { last } = db.get<{ last: number | null }>(sql`SELECT max(rowid) AS last FROM ${contactIdentities}`);
  for (let from = 0; from < (last ?? 0); from += ACCOUNTS_AT_ONCE) {
    const isHere = sql`${contactIdentities}.rowid > ${from} AND ${contactIdentities}.rowid <= ${from + ACCOUNTS_AT_ONCE}`;
    for (const one of db.select({ contactId: contactIdentities.contactId, platform, platformUserId, platformHandle }).from(contactIdentities).where(and(isHere, isWanted)).all()) {
      if (claimKeys.has(identityClaimKey(one.platform, one.platformUserId)) || handleKeys.has(`${one.platform}:${plainHandle(one.platformHandle)}`)) holders.add(one.contactId);
    }
    yield;
  }
  return [...holders];
}

/** The contacts of every one of these addresses that `isKnown` doesn't have. */
export function* readOthersWithAddress(emails: string[], isKnown: (contactId: string) => boolean): Paused<Map<string, string[]>> {
  const found: { id: string; email: string }[] = [];
  for (const page of pagesOf(emails)) {
    for (const row of db
      .select({ id: contactChannels.contactId, email: contactChannels.valueNormalized })
      .from(contactChannels)
      .where(and(eq(contactChannels.channelType, "email"), inArray(contactChannels.valueNormalized, page)))
      .all()) {
      if (!isKnown(row.id)) found.push(row);
    }
    yield;
  }
  const live = new Set<string>();
  for (const page of pagesOf([...new Set(found.map(({ id }) => id))])) {
    for (const id of readLive(page)) live.add(id);
    yield;
  }
  const others = new Map<string, string[]>();
  for (const { id, email } of found) {
    if (!live.has(id)) continue;
    const ids = others.get(email);
    if (ids) ids.push(id);
    else others.set(email, [id]);
  }
  return others;
}

/** The names of the given contacts, and of all that were merged into them, also through others. A contact that is gone has none. */
export function* readNames(contactIds: Iterable<string>): Paused<{ rows: Map<string, NamedContact>; merged: Map<string, NamedContact[]> }> {
  // In the order in which the rows are stored, because every check before a merge reads this, and by id it takes several times as long.
  const sourcesOf = new Map<string, string[]>();
  const { last } = db.get<{ last: number | null }>(sql`SELECT max(rowid) AS last FROM ${contacts}`);
  for (let from = 0; from < (last ?? 0); from += PAGE_SIZE) {
    const isHere = sql`${contacts}.rowid > ${from} AND ${contacts}.rowid <= ${from + PAGE_SIZE}`;
    for (const { id, target } of db.select({ id: contacts.id, target: MERGED_INTO }).from(contacts).where(and(isHere, sql`${MERGED_INTO} IS NOT NULL`)).all()) {
      const sources = sourcesOf.get(target!);
      if (sources) sources.push(id);
      else sourcesOf.set(target!, [id]);
    }
    yield;
  }

  // The set grows while it is read.
  const wanted = new Set(contactIds);
  for (const id of wanted) for (const source of sourcesOf.get(id) ?? []) wanted.add(source);

  const rows = new Map<string, NamedContact>();
  for (const ids of pagesOf([...wanted])) {
    for (const row of db.select(NAME_COLUMNS).from(contacts).where(inArray(contacts.id, ids)).all()) rows.set(row.id, row);
    yield;
  }
  const merged = new Map([...sourcesOf].filter(([id]) => wanted.has(id)).map(([id, sources]) => [id, sources.flatMap((source) => rows.get(source) ?? [])]));
  return { rows, merged };
}

/** The contact and all that were merged into it, also through others. */
export function withMerged(contact: NamedContact, merged: Map<string, NamedContact[]>): NamedContact[] {
  // The set grows while it is read.
  const all = new Set([contact]);
  for (const one of all) for (const other of merged.get(one.id) ?? []) all.add(other);
  return [...all];
}
