import { parseContactAliases } from "@/lib/contact-aliases";
import type { PersonName } from "@/lib/platforms/gmail/same-person";
import { MAX_COMBINATIONS_AT_ADDRESS, MAX_NAMES_AT_ADDRESS } from "@/lib/workflows/dedupe-template";
import { findCertainParts, type Address } from "./certain-parts";
import type { DuplicateGroupMember, DuplicateTier } from "./detect";
import { pauseCounter, type Paused } from "./in-slices";
import { NameSets, shownName, type NameSet } from "./known-names";
import { ownNames } from "./merge";
import { readNames, readOthersWithAddress, withMerged, type ContactFacts, type NamedContact } from "./scan-facts";

/**
 * The same address, but not certainly the same person. It is the lowest confidence the cleanup
 * template asks for, so its agent sees these pairs too.
 */
const UNCERTAIN_CONFIDENCE = 0.8;

/** What says that two contacts are one person. `a` is the older one. */
export interface PairEvidence {
  a: ContactFacts;
  b: ContactFacts;
  tier: DuplicateTier;
  confidence: number;
  reason: string;
}

/** Sorts the contact a merge should keep to the front: see `pickPrimary`. */
export function survivorFirst(left: DuplicateGroupMember, right: DuplicateGroupMember): number {
  if (left.isSelf !== right.isSelf) return left.isSelf ? -1 : 1;
  if (right.enrichmentScore !== left.enrichmentScore) return right.enrichmentScore - left.enrichmentScore;
  if (right.identityCount !== left.identityCount) return right.identityCount - left.identityCount;
  if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt;
  return left.contactId < right.contactId ? -1 : 1;
}

const bestOf = (facts: ContactFacts[]) => facts.reduce((one, other) => (survivorFirst(one, other) < 0 ? one : other));

/** The contacts of every value that at least two of them have. */
export function* sharedBy(all: ContactFacts[], valuesOf: (fact: ContactFacts) => Iterable<string>, atLeast = 2): Paused<Map<string, ContactFacts[]>> {
  const having = new Map<string, ContactFacts[]>();
  const isTime = pauseCounter();
  for (const fact of all) {
    for (const value of valuesOf(fact)) {
      const others = having.get(value);
      if (others) others.push(fact);
      else having.set(value, [fact]);
    }
    if (isTime()) yield;
  }
  for (const [value, facts] of having) if (facts.length < atLeast) having.delete(value);
  return having;
}

export function hasIntersection(left: Set<string>, right: Set<string>): boolean {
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

/**
 * All names known of a contact: its own and its aliases, and those of the contacts merged into it, also
 * through others. An alias can be the real name that research found for a contact without one. Null when
 * it can't be told who one of them is.
 */
function knownNames(contact: NamedContact | undefined, merged: Map<string, NamedContact[]>): PersonName[] | null {
  if (!contact) return null;
  const all = withMerged(contact, merged);
  const names = all.map((one) => ownNames(one, merged.get(one.id) ?? []));
  const aliases = all.flatMap((one) => parseContactAliases(one.aliases).map((name) => ({ name })));
  return names.includes(null) ? null : [...names.flatMap((own) => own!), ...aliases];
}

export interface LeftOut {
  /** The addresses that too many different names have, and the contacts with one of them. */
  addresses: number;
  contacts: number;
}

export interface ExactMatches {
  /** Certain pairs, enough to link everybody who is certainly one person. */
  certain: PairEvidence[];
  /** One pair for every two parts with an address in common that aren't certainly one person. */
  uncertain: PairEvidence[];
  leftOut: LeftOut;
  leftOutAddresses: Set<string>;
  /** Whether two contacts are certainly one person by what they have in common, and not only through others. */
  isCertain(a: ContactFacts, b: ContactFacts): boolean;
  /** Whether tier 1 has said what there is to say about two contacts. */
  isSettled(a: ContactFacts, b: ContactFacts): boolean;
  /** The same text for contacts about which tier 1 says the same next to everybody. Empty for those without a match. */
  kindOf(fact: ContactFacts): string;
  /** The first pair in every group that has one address without being certainly one person. */
  doubts(groupOf: (at: number) => number): Paused<Map<number, PairEvidence>>;
}

/**
 * Tier 1: the same account or the same address.
 * `findCertainParts` says who is one person.
 *
 * Thousands of contacts can have one address. So nothing here goes over every two contacts, only over
 * every two parts, and everybody in a part is linked to its first contact.
 */
export function* findExactMatches(all: ContactFacts[], isWhole: boolean): Paused<ExactMatches> {
  const isTime = pauseCounter();
  const byClaim = yield* sharedBy(all, ({ claimKeys }) => claimKeys);
  const byHandle = yield* sharedBy(all, ({ handleKeys }) => handleKeys);
  const accounts = [...byClaim.values(), ...byHandle.values()];
  const byEmail = yield* sharedBy(all, ({ emailKeys }) => emailKeys, isWhole ? 2 : 1);

  // A part of the contacts is searched, but who else has their addresses counts too.
  const inSearch = new Set(isWhole ? [] : all.map(({ contactId }) => contactId));
  const emails = [...byEmail.keys()].sort();
  const othersWith = isWhole ? new Map<string, string[]>() : yield* readOthersWithAddress(emails, (id) => inSearch.has(id));
  const otherIds = [...new Set([...othersWith.values()].flat())];
  const numberOf = new Map(otherIds.map((id, i) => [id, all.length + i]));
  const addresses = new Map<string, Address>();
  for (const email of emails) {
    const facts = byEmail.get(email)!;
    const others = othersWith.get(email) ?? [];
    if (facts.length + others.length > 1) addresses.set(email, { searched: facts.map(({ at }) => at), others: others.map((id) => numberOf.get(id)!) });
    if (isTime()) yield;
  }

  const idOf = (at: number) => all[at]?.contactId ?? otherIds[at - all.length]!;
  const involved = new Set<number>(accounts.flat().map(({ at }) => at));
  for (const { searched, others } of addresses.values()) for (const at of [...searched, ...others]) involved.add(at);
  const { rows, merged } = yield* readNames([...involved].map(idOf));
  const sets = new NameSets();
  const namesOf = new Map<number, NameSet>();
  for (const at of involved) {
    namesOf.set(at, sets.of(knownNames(rows.get(idOf(at)), merged)));
    if (isTime()) yield;
  }

  const leftOutContacts = new Set<number>();
  const leftOutAddresses = new Set<string>();
  for (const [email, { searched, others }] of addresses) {
    const members = [...searched, ...others];
    if (members.length <= MAX_NAMES_AT_ADDRESS) continue;
    const names = new Set<string>();
    const combinations = new Set<string>();
    for (const at of members) {
      names.add(shownName(rows.get(idOf(at))?.name));
      combinations.add(namesOf.get(at)!.text);
      if (isTime()) yield;
    }
    if (names.size <= MAX_NAMES_AT_ADDRESS && combinations.size <= MAX_COMBINATIONS_AT_ADDRESS) continue;
    leftOutAddresses.add(email);
    addresses.delete(email);
    for (const at of members) {
      leftOutContacts.add(at);
      all[at]?.emailKeys.delete(email);
    }
    yield;
  }

  const { unitOf, partOf } = yield* findCertainParts({ accounts, addresses: [...addresses.values()], namesOf, searched: all.length, others: otherIds.length }, sets);

  const hasOneAddress = (a: ContactFacts, b: ContactFacts) => hasIntersection(a.emailKeys, b.emailKeys);
  const fit = (a: ContactFacts, b: ContactFacts) => sets.fit(namesOf.get(a.at)!, namesOf.get(b.at)!);
  // Without what a merge filled in: a contact shown as its address isn't called Hill because it took over Alice Hill.
  const shownNames = ({ contactId }: ContactFacts) => {
    const contact = rows.get(contactId);
    return sets.of(contact ? (ownNames(contact, merged.get(contactId) ?? []) ?? [contact]) : null);
  };
  const shownNamesFit = (a: ContactFacts, b: ContactFacts) => sets.fit(shownNames(a), shownNames(b));
  const isOnePart = (a: ContactFacts, b: ContactFacts) => partOf(a.at) === partOf(b.at);
  const evidence = (one: ContactFacts, other: ContactFacts): PairEvidence => {
    const [a, b] = one.at < other.at ? [one, other] : [other, one];
    if (isOnePart(a, b)) {
      // The email is the stronger signal, so its reason comes before the one of the account.
      const reason = hasOneAddress(a, b) && fit(a, b) ? "Shared normalized email address" : sharedAccount(a, b)!;
      return { a, b, tier: 1, confidence: 1, reason };
    }
    const reason = fit(a, b)
      ? "Same email address, but one of them could also be another person"
      : shownNamesFit(a, b)
        ? "Same email address, but an earlier or other name of one of them differs"
        : "Same email address, but the names differ";
    return { a, b, tier: 1, confidence: UNCERTAIN_CONFIDENCE, reason };
  };

  const certain: PairEvidence[] = [];
  for (const facts of accounts) {
    for (const fact of facts.slice(1)) {
      certain.push(evidence(facts[0]!, fact));
      if (isTime()) yield;
    }
  }
  /** The contacts of the search with an address, by their part. */
  const partsAt = ({ searched }: Address): Map<number, ContactFacts[]> => {
    const byPart = new Map<number, ContactFacts[]>();
    for (const at of searched) {
      const part = partOf(at);
      const others = byPart.get(part);
      if (others) others.push(all[at]!);
      else byPart.set(part, [all[at]!]);
    }
    return byPart;
  };
  for (const address of addresses.values()) {
    for (const facts of partsAt(address).values()) {
      const firstFor = new Map<string, ContactFacts[]>();
      for (const fact of facts) {
        // Contacts with one account can have names that don't fit, and then the address says nothing about them.
        const unit = unitOf(fact.at);
        const key = `${unit} ${namesOf.get(fact.at)!.id}`;
        let firsts = firstFor.get(key);
        if (!firsts) {
          firsts = [];
          for (const other of facts) {
            if (unitOf(other.at) !== unit || fit(other, fact)) firsts.push(other);
            // One more than needed, because the first one can be this contact itself.
            if (firsts.length === 2) break;
          }
          firstFor.set(key, firsts);
        }
        const other = firsts.find((one) => one !== fact);
        if (other) certain.push(evidence(other, fact));
        if (isTime()) yield;
      }
    }
  }

  const shared = new Map<string, { parts: [number, number]; best: Map<number, ContactFacts>[] }>();
  for (const address of addresses.values()) {
    const best = new Map([...partsAt(address)].map(([part, facts]) => [part, bestOf(facts)]));
    const here = [...best.keys()].sort((a, b) => a - b);
    for (const [i, a] of here.entries()) {
      for (const b of here.slice(i + 1)) {
        const key = `${a} ${b}`;
        const known = shared.get(key);
        if (known) known.best.push(best);
        else shared.set(key, { parts: [a, b], best: [best] });
        if (isTime()) yield;
      }
    }
  }
  const uncertain: PairEvidence[] = [];
  for (const { parts: [left, right], best } of shared.values()) {
    const a = bestOf(best.map((at) => at.get(left)!));
    // Of the contacts that have an address of that one.
    const b = bestOf(best.filter((at) => at.get(left) === a).map((at) => at.get(right)!));
    uncertain.push(evidence(a, b));
    if (isTime()) yield;
  }

  return {
    certain,
    uncertain,
    leftOut: { addresses: leftOutAddresses.size, contacts: leftOutContacts.size },
    leftOutAddresses,
    isCertain: (a, b) => isOnePart(a, b) && (!!sharedAccount(a, b) || (hasOneAddress(a, b) && fit(a, b))),
    isSettled: (a, b) => !!sharedAccount(a, b) || (hasOneAddress(a, b) && (!isOnePart(a, b) || fit(a, b))),
    kindOf(fact) {
      if (!involved.has(fact.at)) return "";
      const shared = [[fact.emailKeys, addresses], [fact.claimKeys, byClaim], [fact.handleKeys, byHandle]] as const;
      return JSON.stringify([namesOf.get(fact.at)!.id, ...shared.map(([keys, having]) => [...keys].filter((key) => having.has(key)).sort())]);
    },
    *doubts(groupOf) {
      const found = new Map<number, PairEvidence>();
      for (const { searched } of addresses.values()) {
        const firsts = new Map<number, ContactFacts>();
        const done = new Set<number>();
        for (const at of searched) {
          if (isTime()) yield;
          const group = groupOf(at);
          const first = firsts.get(group);
          if (!first) firsts.set(group, all[at]!);
          else if (!done.has(group) && !isOnePart(first, all[at]!)) {
            done.add(group);
            const known = found.get(group);
            if (!known || first.at < known.a.at || (first === known.a && at < known.b.at)) found.set(group, evidence(first, all[at]!));
          }
        }
      }
      return found;
    },
  };
}
