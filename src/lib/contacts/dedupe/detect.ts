/**
 * Multi-tier duplicate contact detection (#209).
 *
 * Tier 1 - exact claim: same normalized email, or same (platform, handle). Two people can share an
 *          address, so with names that don't fit it is reported below certainty (#766). A handle
 *          that is only an address or a name is no claim (`accountHandle`).
 * Tier 2 - fuzzy identity: same/near name plus the same employer.
 * Tier 3 - graph overlap: shared employment node plus overlapping interaction threads.
 *
 * Detection is read-only and returns *candidates*. Nothing merges until
 * `mergeContacts` is called with an explicit primary.
 */
import { createHash } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { parseContactAliases } from "@/lib/contact-aliases";
import { db } from "@/lib/db/client";
import {
  contactChannels,
  contactEmployments,
  contactIdentities,
  contacts,
  interactions,
  orgs,
} from "@/lib/db/schema";
import { isSplitAtFirstSpace, type PersonName } from "@/lib/platforms/gmail/same-person";
import {
  identityClaimKey,
  isRoleAccountEmail,
  nameSimilarity,
  orgNameKey,
  personNameKey,
} from "./normalize";
import { ownNames } from "./merge";
import { createNameCheck, findCertainParts, groupLinked, type SharedClaim } from "./shared-claims";

export type DuplicateTier = 1 | 2 | 3;

/** Lower bound for a Tier 2 name match. Below this the pair is not proposed at all. */
const TIER2_NAME_FLOOR = 0.8;
/** Tier 3 tolerates a weaker name because the graph is carrying the evidence. */
const TIER3_NAME_FLOOR = 0.5;
/**
 * The same address, but not certainly the same person. It is the lowest confidence the cleanup
 * template asks for, so its agent sees these pairs too.
 */
const UNCERTAIN_CONFIDENCE = 0.8;
const DEFAULT_LIMIT = 50;
/** Guard against pathological graphs; detection is interactive, not a batch job. */
const MAX_SCANNED_CONTACTS = 5000;

export interface DuplicateGroupMember {
  contactId: string;
  name: string;
  enrichmentScore: number;
  identityCount: number;
  createdAt: number;
  /** The workspace owner can never be merged away, so it always wins the primary pick. */
  isSelf: boolean;
}

export interface DuplicateCandidate {
  /** Suggested survivor, chosen by `pickPrimary`. Callers may override. */
  primaryContactId: string;
  secondaryContactIds: string[];
  tier: DuplicateTier;
  /** 0..1. Tier 1 is 1, or less when a person or an agent has to decide about this group alone. */
  confidence: number;
  reason: string;
  members: DuplicateGroupMember[];
}

export interface FindDuplicatesOptions {
  tiers?: DuplicateTier[];
  minConfidence?: number;
  limit?: number;
  /** Restrict detection to this set (used by the CLI to re-check a staged file). */
  contactIds?: string[];
}

const NAME_COLUMNS = {
  id: contacts.id,
  name: contacts.name,
  firstName: contacts.firstName,
  lastName: contacts.lastName,
  aliases: contacts.aliases,
  metadata: contacts.metadata,
};
type NamedContact = Pick<typeof contacts.$inferSelect, keyof typeof NAME_COLUMNS>;

interface ContactFacts {
  id: string;
  name: string;
  row: NamedContact;
  enrichmentScore: number;
  createdAt: number;
  isSelf: boolean;
  nameKey: string;
  emailKeys: Set<string>;
  handleKeys: Set<string>;
  claimKeys: Set<string>;
  orgIds: Set<string>;
  orgKeys: Set<string>;
  threadKeys: Set<string>;
  identityCount: number;
}

/** Pairwise evidence, keyed by the unordered contact pair. */
interface PairEvidence {
  a: string;
  b: string;
  tier: DuplicateTier;
  confidence: number;
  reason: string;
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a} ${b}` : `${b} ${a}`;
}

export const LIVE_FILTERS = [
  sql`json_extract(${contacts.metadata}, '$.archived') IS NOT 1`,
  sql`json_extract(${contacts.metadata}, '$.platformActor') IS NOT 1`,
];

const sentName = (part: "firstName" | "lastName") =>
  sql`coalesce(json_extract(${contactIdentities.platformData}, ${`$.${part}`}), '')`;
/** The name LinkedIn sent with the account. The contact can have been renamed since. */
const ACCOUNT_NAME = sql<string | null>`CASE WHEN ${contactIdentities.platform} = 'linkedin' AND json_valid(${contactIdentities.platformData}) THEN ${sentName("firstName")} || ' ' || ${sentName("lastName")} END`;

/**
 * The handle, when it says which account it is. The imports store something else when there is none:
 * for Google always the address, or the name without one, and for LinkedIn the name. Two people
 * can share both, so those are left to the rules for addresses and names.
 */
function accountHandle(
  identity: { platform: string; platformHandle: string | null; accountName: string | null },
  { name, firstName, lastName }: NamedContact,
): string | null {
  const handle = identity.platformHandle?.trim().replace(/^@/, "").toLowerCase();
  if (!handle || identity.platform === "gmail" || /\s/.test(handle)) return null;
  if (identity.platform === "linkedin" && !handle.includes("/in/")) {
    const plain = (text: string | null) => (text ?? "").normalize("NFC").trim().toLowerCase();
    if ([name, `${firstName ?? ""} ${lastName ?? ""}`, identity.accountName].map(plain).includes(plain(handle))) return null;
  }
  return handle;
}

function loadContactFacts(contactIds?: string[]): Map<string, ContactFacts> {
  const where = contactIds?.length
    ? and(inArray(contacts.id, contactIds), ...LIVE_FILTERS)
    : and(...LIVE_FILTERS);

  const rows = db
    .select({
      ...NAME_COLUMNS,
      enrichmentScore: contacts.enrichmentScore,
      createdAt: contacts.createdAt,
      isSelf: contacts.isSelf,
    })
    .from(contacts)
    .where(where)
    // Ordered so which rows survive MAX_SCANNED_CONTACTS truncation is stable
    // across runs rather than left to SQLite's scan order.
    .orderBy(contacts.createdAt, contacts.id)
    .limit(MAX_SCANNED_CONTACTS)
    .all();

  const facts = new Map<string, ContactFacts>();
  for (const row of rows) {
    facts.set(row.id, {
      id: row.id,
      name: row.name,
      row,
      enrichmentScore: row.enrichmentScore,
      createdAt: row.createdAt,
      isSelf: row.isSelf,
      nameKey: personNameKey(row.name),
      emailKeys: new Set(),
      handleKeys: new Set(),
      claimKeys: new Set(),
      orgIds: new Set(),
      orgKeys: new Set(),
      threadKeys: new Set(),
      identityCount: 0,
    });
  }
  if (facts.size === 0) return facts;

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
    const fact = facts.get(identity.contactId);
    if (!fact) continue;
    fact.identityCount += 1;
    fact.claimKeys.add(identityClaimKey(identity.platform, identity.platformUserId));
    const handle = accountHandle(identity, fact.row);
    if (handle) fact.handleKeys.add(`${identity.platform}:${handle}`);
  }

  for (const channel of db
    .select({
      contactId: contactChannels.contactId,
      valueNormalized: contactChannels.valueNormalized,
    })
    .from(contactChannels)
    .where(and(inArray(contactChannels.contactId, ids), eq(contactChannels.channelType, "email")))
    .all()) {
    // A shared inbox says nothing about identity, so it never becomes tier 1
    // evidence. Two people at one company really can both carry info@acme.com.
    if (isRoleAccountEmail(channel.valueNormalized)) continue;
    facts.get(channel.contactId)?.emailKeys.add(channel.valueNormalized);
  }

  for (const employment of db
    .select({
      contactId: contactEmployments.contactId,
      orgId: contactEmployments.orgId,
      orgName: orgs.name,
    })
    .from(contactEmployments)
    .innerJoin(orgs, eq(orgs.id, contactEmployments.orgId))
    .where(and(inArray(contactEmployments.contactId, ids), eq(contactEmployments.isCurrent, true)))
    .all()) {
    const fact = facts.get(employment.contactId);
    if (!fact) continue;
    fact.orgIds.add(employment.orgId);
    const key = orgNameKey(employment.orgName);
    if (key) fact.orgKeys.add(key);
  }

  for (const interaction of db
    .select({
      contactId: interactions.contactId,
      contentItemId: interactions.contentItemId,
      contentPostId: interactions.contentPostId,
    })
    .from(interactions)
    .where(inArray(interactions.contactId, ids))
    .all()) {
    const fact = facts.get(interaction.contactId);
    if (!fact) continue;
    if (interaction.contentItemId) fact.threadKeys.add(`item:${interaction.contentItemId}`);
    if (interaction.contentPostId) fact.threadKeys.add(`post:${interaction.contentPostId}`);
  }

  return facts;
}

function hasIntersection(left: Set<string>, right: Set<string>): boolean {
  const [small, large] = left.size <= right.size ? [left, right] : [right, left];
  for (const value of small) {
    if (large.has(value)) return true;
  }
  return false;
}

/** An account two contacts share, as the reason says it. */
function sharedAccount(a: ContactFacts, b: ContactFacts): string | null {
  // The `idx_identity_platform_user` unique index makes a shared (platform,
  // platformUserId) impossible across two live contacts, so this only fires for
  // data that predates the index or arrives through a raw write path.
  if (hasIntersection(a.claimKeys, b.claimKeys)) return "Shared platform identity claim (platform + platformUserId)";
  if (hasIntersection(a.handleKeys, b.handleKeys)) return "Shared platform handle on the same platform";
  return null;
}

/** Contacts that the scan doesn't read, but that have an address of it. */
function loadOthersWithAddress(facts: Map<string, ContactFacts>): { claims: SharedClaim[]; rows: Map<string, NamedContact> } {
  const owners = new Map<string, string[]>();
  for (const fact of facts.values()) {
    for (const email of fact.emailKeys) owners.set(email, [...(owners.get(email) ?? []), fact.id]);
  }
  // As one value each, because SQLite takes at most 32,766 of them in a statement.
  const listed = (values: Iterable<string>) => sql`(SELECT value FROM json_each(${JSON.stringify([...values])}))`;
  const others = db
    .select({
      ...NAME_COLUMNS,
      email: contactChannels.valueNormalized,
    })
    .from(contactChannels)
    .innerJoin(contacts, eq(contacts.id, contactChannels.contactId))
    .where(
      and(
        eq(contactChannels.channelType, "email"),
        sql`${contactChannels.valueNormalized} IN ${listed(owners.keys())}`,
        sql`${contactChannels.contactId} NOT IN ${listed(facts.keys())}`,
        ...LIVE_FILTERS,
      ),
    )
    .all();
  return {
    claims: others.flatMap(({ id, email }) => owners.get(email)!.map((owner) => ({ a: owner, b: id, by: "address" as const }))),
    rows: new Map(others.map((other) => [other.id, other])),
  };
}

/** The contacts that were merged into another one, by the contact they were merged into. */
function loadMerged(): Map<string, NamedContact[]> {
  const into = sql<string | null>`CASE WHEN instr(${contacts.metadata}, '"mergedIntoContactId"') AND json_valid(${contacts.metadata}) THEN json_extract(${contacts.metadata}, '$.mergedIntoContactId') END`;
  const merged = db.select({ ...NAME_COLUMNS, into }).from(contacts).where(sql`${into} IS NOT NULL`).all();
  const byTarget = new Map<string, NamedContact[]>();
  for (const { into: target, ...contact } of merged) {
    const others = byTarget.get(target!);
    if (others) others.push(contact);
    else byTarget.set(target!, [contact]);
  }
  return byTarget;
}

/** The contact and all that were merged into it, also through others. */
function withMerged(contact: NamedContact, merged: Map<string, NamedContact[]>): NamedContact[] {
  // The set grows while it is read.
  const all = new Set([contact]);
  for (const one of all) for (const other of merged.get(one.id) ?? []) all.add(other);
  return [...all];
}

/**
 * All names known of a contact: its own and its aliases, and those of the contacts merged into it, also
 * through others. An alias can be the real name that research found for a contact without one. Null when it can't be told who one of them is.
 */
function knownNames(contact: NamedContact, merged: Map<string, NamedContact[]>): PersonName[] | null {
  const all = withMerged(contact, merged);
  const names = all.map((one) => ownNames(one, merged.get(one.id) ?? []));
  const aliases = all.flatMap((one) => parseContactAliases(one.aliases).map((name) => ({ name })));
  return names.includes(null) ? null : [...names.flatMap((own) => own!), ...aliases];
}

/** An address two contacts share without being certainly one person, and the certain part each of them is in. */
type UncertainPair = { evidence: PairEvidence; parts: [number, number] };

/** Tier 1: an exact shared claim, and the pairs whose address alone doesn't prove one person. */
function tier1Evidence(facts: Map<string, ContactFacts>): { certain: PairEvidence[]; uncertain: UncertainPair[] } {
  const all = [...facts.values()];
  const accounts = new Map<string, string>();
  const claims: SharedClaim[] = [];
  for (let i = 0; i < all.length; i += 1) {
    for (let j = i + 1; j < all.length; j += 1) {
      const [a, b] = [all[i], all[j]];
      const account = sharedAccount(a, b);
      if (account) {
        accounts.set(pairKey(a.id, b.id), account);
        claims.push({ a: a.id, b: b.id, by: "account" });
      }
      if (hasIntersection(a.emailKeys, b.emailKeys)) claims.push({ a: a.id, b: b.id, by: "address" });
    }
  }
  if (claims.length === 0) return { certain: [], uncertain: [] };

  const others = loadOthersWithAddress(facts);
  const merged = loadMerged();
  const fits = createNameCheck((id) => knownNames((facts.get(id)?.row ?? others.rows.get(id))!, merged));
  // Without what a merge filled in: a contact shown as its address isn't called Hill because it took over Alice Hill.
  const shownNamesFit = createNameCheck((id) => {
    const { row } = facts.get(id)!;
    return ownNames(row, merged.get(id) ?? []) ?? [row];
  });
  const partOf = findCertainParts([...claims, ...others.claims], fits);

  const certain = new Map<string, PairEvidence>();
  const uncertain: UncertainPair[] = [];
  for (const { a, b, by } of claims) {
    const key = pairKey(a, b);
    const parts: [number, number] = [partOf(a), partOf(b)];
    if (parts[0] !== parts[1]) {
      const reason = fits(a, b)
        ? "Same email address, but one of them could also be another person"
        : shownNamesFit(a, b)
          ? "Same email address, but an earlier or other name of one of them differs"
          : "Same email address, but the names differ";
      uncertain.push({ evidence: { a, b, tier: 1, confidence: UNCERTAIN_CONFIDENCE, reason }, parts });
    } else if (by === "account" || fits(a, b)) {
      // Email last, because it is the stronger signal and its reason replaces the other one.
      const reason = by === "address" ? "Shared normalized email address" : accounts.get(key)!;
      certain.set(key, { a, b, tier: 1, confidence: 1, reason });
    }
  }
  return { certain: [...certain.values()], uncertain };
}

/** Tier 2: same person, same employer, spelled differently, or exact name collision with sparse records. */
function tier2Evidence(a: ContactFacts, b: ContactFacts): PairEvidence | null {
  if (hasIntersection(a.orgKeys, b.orgKeys)) {
    if (a.nameKey && a.nameKey === b.nameKey) {
      return {
        a: a.id,
        b: b.id,
        tier: 2,
        confidence: 0.95,
        reason: "Identical normalized name at the same organization",
      };
    }

    const similarity = nameSimilarity(a.name, b.name);
    if (similarity >= TIER2_NAME_FLOOR) {
      // Map [0.8, 1] onto [0.8, 0.95] so Tier 2 never claims Tier 1 certainty.
      const confidence =
        0.8 + ((similarity - TIER2_NAME_FLOOR) / (1 - TIER2_NAME_FLOOR)) * (0.95 - 0.8);
      return {
        a: a.id,
        b: b.id,
        tier: 2,
        confidence: Number(confidence.toFixed(3)),
        reason: `Similar name (${similarity.toFixed(2)}) at the same organization`,
      };
    }
  }

  // Exact multi-token name match where at least one record has no organization or 0 identities,
  // provided neither has an explicit conflicting organization.
  if (
    a.nameKey &&
    a.nameKey === b.nameKey &&
    a.nameKey.includes(" ") &&
    !(a.orgKeys.size > 0 && b.orgKeys.size > 0) &&
    (a.identityCount === 0 || b.identityCount === 0 || (a.orgKeys.size === 0 && b.orgKeys.size === 0))
  ) {
    return {
      a: a.id,
      b: b.id,
      tier: 2,
      confidence: 0.85,
      reason: "Identical normalized name with sparse secondary record",
    };
  }

  return null;
}

/** Tier 3: the graph, not the strings, is the evidence. */
function tier3Evidence(a: ContactFacts, b: ContactFacts): PairEvidence | null {
  if (!hasIntersection(a.orgIds, b.orgIds)) return null;
  if (!hasIntersection(a.threadKeys, b.threadKeys)) return null;
  const similarity = nameSimilarity(a.name, b.name);
  if (similarity < TIER3_NAME_FLOOR) return null;
  return {
    a: a.id,
    b: b.id,
    tier: 3,
    confidence: Number((0.5 + similarity * 0.2).toFixed(3)),
    reason: "Shared employment node and overlapping interaction threads",
  };
}

/**
 * Survivor rule from #209: highest enrichment score, then most linked
 * identities, then oldest record. Contact id is the final tiebreak so the
 * choice is stable across runs - which is what makes batch merges idempotent.
 *
 * `isSelf` outranks all of it: mergeContacts refuses to archive the workspace
 * owner, so proposing it as a secondary would just produce a group that can
 * never be actioned.
 */
export function pickPrimary(members: DuplicateGroupMember[]): string {
  const ranked = [...members].sort((left, right) => {
    if (left.isSelf !== right.isSelf) return left.isSelf ? -1 : 1;
    if (right.enrichmentScore !== left.enrichmentScore) {
      return right.enrichmentScore - left.enrichmentScore;
    }
    if (right.identityCount !== left.identityCount) {
      return right.identityCount - left.identityCount;
    }
    if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt;
    return left.contactId < right.contactId ? -1 : 1;
  });
  return ranked[0].contactId;
}

/** One pair for each two parts, of the contacts a merge would keep. */
function onePairPerPart(uncertain: UncertainPair[], facts: Map<string, ContactFacts>): PairEvidence[] {
  const byParts = new Map<string, { a: string; b: string; evidence: PairEvidence }[]>();
  for (const { evidence, parts } of uncertain) {
    const [a, b] = parts[0] < parts[1] ? [evidence.a, evidence.b] : [evidence.b, evidence.a];
    const key = [...parts].sort((left, right) => left - right).join(" ");
    byParts.set(key, [...(byParts.get(key) ?? []), { a, b, evidence }]);
  }
  const best = (ids: string[]) => pickPrimary([...new Set(ids)].map((id) => toMember(facts.get(id)!)));
  return [...byParts.values()].flatMap((pairs) => {
    const a = best(pairs.map((pair) => pair.a));
    const b = best(pairs.flatMap((pair) => (pair.a === a ? [pair.b] : [])));
    return pairs.flatMap((pair) => (pair.a === a && pair.b === b ? [pair.evidence] : []));
  });
}

function toMember(fact: ContactFacts): DuplicateGroupMember {
  return {
    contactId: fact.id,
    name: fact.name,
    enrichmentScore: fact.enrichmentScore,
    identityCount: fact.identityCount,
    createdAt: fact.createdAt,
    isSelf: fact.isSelf,
  };
}

function toCandidate(
  ids: string[],
  { tier, confidence, reason }: Pick<PairEvidence, "tier" | "confidence" | "reason">,
  facts: Map<string, ContactFacts>,
): DuplicateCandidate {
  const members = ids.map((id) => toMember(facts.get(id)!));
  const primaryContactId = pickPrimary(members);
  const secondaryContactIds = ids.filter((id) => id !== primaryContactId).sort();
  return { primaryContactId, secondaryContactIds, tier, confidence, reason, members };
}

/**
 * What says for each group that its contacts are one person, as a short text that is another one when it
 * has changed: every name known of them, who was merged into them, and the addresses and accounts that
 * several of them have. Nothing else counts, so a new company or picture doesn't change it.
 */
export function readGroupStates(groups: string[][]): string[] {
  const facts = loadContactFacts([...new Set(groups.flat())]);
  const merged = loadMerged();
  const text = (value: string | null) => value?.trim() ?? "";
  // An import enters the first and the last name of "Alice Hill" too, which says nothing new.
  const entered = (one: NamedContact) => (isSplitAtFirstSpace(one) ? ["", ""] : [text(one.firstName), text(one.lastName)]);
  return groups.map((ids) => {
    const members = [...new Set(ids)].sort().flatMap((id) => facts.get(id) ?? []);
    const names = members.map(({ row }) =>
      withMerged(row, merged)
        .map((one) => JSON.stringify([one.id, text(one.name), entered(one), parseContactAliases(one.aliases).sort()]))
        .sort(),
    );
    const owners = new Map<string, string[]>();
    for (const { id, emailKeys, handleKeys, claimKeys } of members) {
      for (const [kind, keys] of Object.entries({ emailKeys, handleKeys, claimKeys })) {
        for (const key of keys) owners.set(`${kind} ${key}`, [...(owners.get(`${kind} ${key}`) ?? []), id]);
      }
    }
    const shared = [...owners].flatMap((one) => (one[1].length > 1 ? [JSON.stringify(one)] : [])).sort();
    return createHash("sha256").update(JSON.stringify([names, shared])).digest("hex");
  });
}

export function findDuplicateContacts(options: FindDuplicatesOptions = {}): DuplicateCandidate[] {
  const tiers = new Set<DuplicateTier>(options.tiers ?? [1, 2, 3]);
  const minConfidence = options.minConfidence ?? 0;
  const limit = options.limit ?? DEFAULT_LIMIT;

  const facts = loadContactFacts(options.contactIds);
  if (facts.size < 2) return [];

  const evidence = new Map<string, PairEvidence>();
  const { certain, uncertain } = tiers.has(1) ? tier1Evidence(facts) : { certain: [], uncertain: [] };
  const isWanted = ({ confidence }: PairEvidence) => confidence >= minConfidence;
  for (const pair of certain.filter(isWanted)) evidence.set(pairKey(pair.a, pair.b), pair);

  if (tiers.has(2) || tiers.has(3)) {
    const settled = new Set([...certain, ...uncertain.map((pair) => pair.evidence)].map(({ a, b }) => pairKey(a, b)));
    const all = [...facts.values()];
    for (let i = 0; i < all.length; i += 1) {
      for (let j = i + 1; j < all.length; j += 1) {
        const a = all[i];
        const b = all[j];
        const found = (tiers.has(2) ? tier2Evidence(a, b) : null) ?? (tiers.has(3) ? tier3Evidence(a, b) : null);
        if (!found || !isWanted(found)) continue;
        const key = pairKey(a.id, b.id);
        if (!settled.has(key)) evidence.set(key, found);
      }
    }
  }
  const candidates = onePairPerPart(uncertain, facts).flatMap((pair) =>
    isWanted(pair) ? [toCandidate([pair.a, pair.b], pair, facts)] : [],
  );

  // Union-find so a 3-way duplicate collapses into one merge, not two.
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = parent.get(id) ?? id;
    while (root !== (parent.get(root) ?? root)) root = parent.get(root) ?? root;
    let cursor = id;
    while (cursor !== root) {
      const next = parent.get(cursor) ?? cursor;
      parent.set(cursor, root);
      cursor = next;
    }
    return root;
  };
  const union = (left: string, right: string): void => {
    const a = find(left);
    const b = find(right);
    if (a !== b) parent.set(a, b);
  };

  for (const pair of evidence.values()) union(pair.a, pair.b);

  const groups = new Map<string, Set<string>>();
  for (const pair of evidence.values()) {
    const root = find(pair.a);
    const group = groups.get(root) ?? new Set<string>();
    group.add(pair.a);
    group.add(pair.b);
    groups.set(root, group);
  }

  // Two people whose names differ can also come together through a third contact of tier 2 or 3.
  const joined = new Map<string, PairEvidence>();
  for (const { evidence: pair } of uncertain) {
    const root = find(pair.a);
    if (root === find(pair.b) && !joined.has(root)) joined.set(root, pair);
  }

  for (const [root, ids] of groups) {
    // A group is only as strong as its weakest link, so report the lowest
    // confidence and the tier that produced it.
    const groupEvidence = [...evidence.values()].filter((pair) => find(pair.a) === root);
    const weakest = groupEvidence.reduce((low, pair) =>
      pair.confidence < low.confidence ? pair : low,
    );
    const doubt = joined.get(root);
    const reported = doubt ? { ...doubt, confidence: Math.min(doubt.confidence, weakest.confidence) } : weakest;
    if (isWanted(reported)) {
      candidates.push(toCandidate([...ids], reported, facts));
      continue;
    }
    // Two people make the group weaker than what was asked for. The certain duplicates in it still count.
    const sure = groupEvidence.filter(({ tier }) => tier === 1);
    for (const part of groupLinked(ids, sure.map(({ a, b }) => [a, b] as const))) {
      const proof = sure.find(({ a }) => part.includes(a));
      if (proof) candidates.push(toCandidate(part, proof, facts));
    }
  }

  return candidates
    .sort((left, right) => {
      if (right.confidence !== left.confidence) return right.confidence - left.confidence;
      if (left.primaryContactId !== right.primaryContactId) return left.primaryContactId < right.primaryContactId ? -1 : 1;
      return left.secondaryContactIds.join() < right.secondaryContactIds.join() ? -1 : 1;
    })
    .slice(0, limit);
}
