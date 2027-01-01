import { and, desc, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import { mergedIntoContactId, resolveSurvivingContactId } from "@/lib/contacts/dedupe/merge";
import { db } from "@/lib/db/client";
import { isContactArchived } from "@/lib/db/contact-archive";
import { contactIdentities, contacts, snowballCandidates } from "@/lib/db/schema";
import type { SnowballCandidate } from "@/lib/db/types";
import { isUnfinishedCheckReason } from "@/lib/workflows/snowball-check-reasons";

/** `known`: nobody has decided, but a contact in use has the LinkedIn profile. */
export type SnowballCardStatus = "open" | "promoted" | "dismissed" | "known";

const CARD_COLUMNS = {
  id: snowballCandidates.id,
  workflowRunId: snowballCandidates.workflowRunId,
  profileKey: snowballCandidates.profileKey,
  profileUrl: snowballCandidates.profileUrl,
  proposedName: snowballCandidates.proposedName,
  proposedCompany: snowballCandidates.proposedCompany,
  proposedTitle: snowballCandidates.proposedTitle,
  seedValue: snowballCandidates.seedValue,
  status: snowballCandidates.status,
  promotedContactId: snowballCandidates.promotedContactId,
  promotedIdentityId: snowballCandidates.promotedIdentityId,
  failureReason: snowballCandidates.failureReason,
  attemptCount: snowballCandidates.attemptCount,
  lastAttemptAt: snowballCandidates.lastAttemptAt,
  updatedAt: snowballCandidates.updatedAt,
};

type CardRow = Pick<SnowballCandidate, keyof typeof CARD_COLUMNS>;

/**
 * Every row of one LinkedIn profile (#919). Each run writes its own row, because the checks of a run
 * are counted in them; a person sees and decides the profile once.
 */
export type SnowballCard = {
  status: SnowballCardStatus;
  /** The row that stands for the card. */
  shown: CardRow;
  /** From one row, so that a title never stands beside the company of another find. */
  company: string | null;
  title: string | null;
  checkFinished: boolean;
  /** The newest find first. */
  rows: CardRow[];
  /** For `known`: the contact that has the profile. */
  contact: { id: string; name: string } | null;
  /** For `dismissed`: when a run last found the profile after that. */
  foundAgainAt: number | null;
  updatedAt: number;
  /** Changes whenever a check, a person or an agent changes one of the rows, or a run adds one. */
  version: string;
};

/** All of them as one value, because SQLite limits how many values a query can have. */
const listOf = (values: Iterable<string>): SQL => sql`(select value from json_each(${JSON.stringify([...values])}))`;

/** A handle and, when it is encoded ("nguy%e1%bb%85n"), the text it stands for. */
function spellings(handle: string): string[] {
  try {
    return [...new Set([handle, decodeURIComponent(handle).toLowerCase()])];
  } catch {
    return [handle];
  }
}

/**
 * The contacts in use that have these profiles, by the handle as it was asked for, in lower case. A
 * contact from the LinkedIn sync has LinkedIn's internal ID as its account ID, so the address counts,
 * too. Merges are followed.
 */
function findContactsInUse(handles: string[]): Map<string, { id: string; name: string }> {
  const found = new Map<string, { id: string; name: string }>();
  if (handles.length === 0) return found;
  const asked = new Map<string, string[]>();
  for (const handle of new Set(handles)) {
    for (const spelling of spellings(handle)) asked.set(spelling, [...asked.get(spelling) ?? [], handle]);
  }
  const wanted = listOf(asked.keys());
  const accountId = sql<string>`lower(${contactIdentities.platformUserId})`;
  const url = sql`lower(${contactIdentities.platformUrl})`;
  // Without "/in/" this is a part of the address with a slash, which no handle has.
  const inAddress = sql<string | null>`rtrim(substr(${url}, instr(${url}, '/in/') + 4), '/')`;
  for (const row of db.select({
    accountId,
    inAddress,
    id: contacts.id,
    name: contacts.name,
    metadata: contacts.metadata,
  })
    .from(contactIdentities)
    .innerJoin(contacts, eq(contactIdentities.contactId, contacts.id))
    .where(and(
      eq(contactIdentities.platform, "linkedin"),
      eq(contactIdentities.isActive, 1),
      or(sql`${accountId} in ${wanted}`, sql`${inAddress} in ${wanted}`),
    ))
    .all()) {
    const contact = mergedIntoContactId(row.metadata)
      ? db.select({ id: contacts.id, name: contacts.name, metadata: contacts.metadata }).from(contacts)
        .where(eq(contacts.id, resolveSurvivingContactId(row.id)))
        .get()
      : row;
    if (!contact || isContactArchived(contact.metadata)) continue;
    for (const handle of [...asked.get(row.accountId) ?? [], ...asked.get(row.inAddress ?? "") ?? []]) {
      if (!found.has(handle)) found.set(handle, { id: contact.id, name: contact.name });
    }
  }
  return found;
}

/** The handle in an address or a key, in lower case and decoded, whatever stands before or after it. */
export function linkedInHandleIn(address: string | null): string | undefined {
  const handle = /linkedin\.com\/in\/([^/?#]+)/i.exec(address ?? "")?.[1].toLowerCase();
  return handle && spellings(handle).at(-1);
}

/** Which row a person promoted to an account, and with which address (`SnowballHumanQuarantinePromotion`). */
const humanPromotion = (part: "candidateId" | "profileUrl") => sql<string | null>`case when json_valid(${contactIdentities.platformData})
  then json_extract(${contactIdentities.platformData}, ${`$.signalsHumanQuarantinePromotion.${part}`}) end`;

/**
 * The promoted rows that settle their profile, for the profiles that have more than one row: the
 * contact is in use, and nobody corrected the address while promoting. A corrected row normally moves
 * to the confirmed address. When it couldn't, because its run has a row there already, only its
 * `profileUrl` is the confirmed one, and somebody else can have the profile of its key. In 0.2.48 only
 * the account said so. An account at another address alone means nothing: LinkedIn forwards old ones.
 */
function findSettlingRows(groups: CardRow[][]): Set<string> {
  const promoted = groups.flatMap((rows) => rows.length > 1 ? rows.filter(({ status }) => status === "promoted") : []);
  if (promoted.length === 0) return new Set();
  const inUse = new Set(
    db.select({ id: contacts.id, metadata: contacts.metadata }).from(contacts)
      .where(sql`${contacts.id} in ${listOf(promoted.flatMap(({ promotedContactId }) => promotedContactId ?? []))}`)
      .all()
      .flatMap(({ id, metadata }) => isContactArchived(metadata) ? [] : [id]),
  );
  const confirmed = new Map(
    db.select({ candidateId: humanPromotion("candidateId"), profileUrl: humanPromotion("profileUrl") })
      .from(contactIdentities)
      .where(sql`${contactIdentities.id} in ${listOf(promoted.flatMap(({ promotedIdentityId }) => promotedIdentityId ?? []))}`)
      .all()
      .map(({ candidateId, profileUrl }) => [candidateId, profileUrl]),
  );
  return new Set(promoted.flatMap(({ id, promotedContactId, profileKey, profileUrl }) => {
    const corrected = [profileUrl, confirmed.get(id) ?? null].some((address) => {
      const handle = linkedInHandleIn(address);
      return handle !== undefined && handle !== linkedInHandleIn(profileKey);
    });
    return !corrected && inUse.has(promotedContactId ?? "") ? [id] : [];
  }));
}

/** The key is in lower case already. A country's address, such as `vn.linkedin.com`, has the same handle. */
const handleOf = ({ profileKey }: CardRow) =>
  /^(?:[a-z-]+\.)?linkedin\.com\/in\/([^/?#]+)$/.exec(profileKey)?.[1];

/**
 * One promoted row settles the card while its contact is in use (`findSettlingRows`). Otherwise a row
 * that isn't promoted counts again, so that a person can decide about a new find.
 */
function buildCard(rows: CardRow[], settling: ReadonlySet<string>): SnowballCard {
  const promoted = rows.filter(({ status }) => status === "promoted");
  const others = rows.filter(({ status }) => status !== "promoted");
  const settlers = promoted.filter(({ id }) => settling.has(id));
  const settled = others.length === 0 || settlers.length > 0;
  const status = settled
    ? "promoted"
    : others.some((row) => row.status === "dismissed") ? "dismissed" : "open";
  const candidates = !settled ? others : settlers.length > 0 ? settlers : promoted;
  // A check that could not finish says nothing, so it doesn't hide what an earlier one found.
  const shown = candidates.find(({ failureReason }) => !isUnfinishedCheckReason(failureReason)) ??
    candidates[0];
  const described = shown.proposedCompany || shown.proposedTitle
    ? shown
    : rows.find((row) => row.proposedCompany || row.proposedTitle) ?? shown;
  // The last dismissal: a check after it leaves `updatedAt` of a dismissed row as it is.
  const dismissedAt = Math.max(...rows.flatMap((row) => row.status === "dismissed" ? [row.updatedAt] : []));
  const updatedAt = Math.max(...rows.map((row) => row.updatedAt));
  const attempts = rows.reduce((sum, { attemptCount }) => sum + attemptCount, 0);
  const storedStatus = status === "open" ? "identity_unverified" : status;
  return {
    status,
    shown,
    company: described.proposedCompany,
    title: described.proposedTitle,
    checkFinished: !isUnfinishedCheckReason(shown.failureReason),
    rows,
    contact: null,
    foundAgainAt: status === "dismissed" && rows[0].lastAttemptAt > dismissedAt ? rows[0].lastAttemptAt : null,
    updatedAt,
    version: `${storedStatus}:${updatedAt}:${attempts}${rows.length > 1 ? `:${rows.length}` : ""}`,
  };
}

/** The cards of these profiles, or all of them. What changed last comes first. */
export function readSnowballCards(profileKeys?: string[]): SnowballCard[] {
  const groups = new Map<string, CardRow[]>();
  for (const row of db.select(CARD_COLUMNS).from(snowballCandidates)
    .where(and(
      eq(snowballCandidates.platform, "linkedin"),
      profileKeys ? inArray(snowballCandidates.profileKey, profileKeys) : undefined,
    ))
    .orderBy(desc(snowballCandidates.lastAttemptAt), sql`${snowballCandidates}.rowid desc`)
    .all()) {
    const group = groups.get(row.profileKey);
    if (group) group.push(row);
    else groups.set(row.profileKey, [row]);
  }
  const settling = findSettlingRows([...groups.values()]);
  const cards = [...groups.values()].map((rows) => buildCard(rows, settling));
  const openHandle = (card: SnowballCard) => card.status === "open" ? handleOf(card.shown) : undefined;
  const known = findContactsInUse(cards.flatMap((card) => openHandle(card) ?? []));
  return cards
    .map((card): SnowballCard => {
      const contact = known.get(openHandle(card) ?? "");
      return contact ? { ...card, status: "known", contact } : card;
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** The cards that have these rows, by the ID of each of their rows. */
export function readSnowballCardsOf(candidateIds: string[]): Map<string, SnowballCard> {
  const keys = db.selectDistinct({ profileKey: snowballCandidates.profileKey })
    .from(snowballCandidates)
    .where(inArray(snowballCandidates.id, candidateIds))
    .all()
    .map(({ profileKey }) => profileKey);
  return new Map(
    readSnowballCards(keys).flatMap((card) => card.rows.map(({ id }) => [id, card] as const)),
  );
}
