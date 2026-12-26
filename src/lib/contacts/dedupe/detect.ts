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
import { findExactMatches, hasIntersection, sharedBy, survivorFirst, type ExactMatches, type LeftOut, type PairEvidence } from "./exact-matches";
import { atOnce, inSlices, pauseCounter, type Paused } from "./in-slices";
import { Linked } from "./linked";
import { wordSimilarity } from "./normalize";
import { pagesOf, readFacts, readLive, type ContactFacts } from "./scan-facts";

export type DuplicateTier = 1 | 2 | 3;

/** Lower bound for a Tier 2 name match. Below this the pair is not proposed at all. */
const TIER2_NAME_FLOOR = 0.8;
/** Tier 3 tolerates a weaker name because the graph is carrying the evidence. */
const TIER3_NAME_FLOOR = 0.5;
const DEFAULT_LIMIT = 50;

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
  /** Compares only so many contacts, the oldest at this moment. */
  oldest?: number;
  /** For agents: private addresses, jobs and interactions are no evidence. */
  sharedOnly?: boolean;
}

/** Tier 2: same person, same employer, spelled differently, or exact name collision with sparse records. */
function tier2Evidence(a: ContactFacts, b: ContactFacts): PairEvidence | null {
  if (hasIntersection(a.orgKeys, b.orgKeys)) {
    if (a.nameKey && a.nameKey === b.nameKey) {
      return {
        a,
        b,
        tier: 2,
        confidence: 0.95,
        reason: "Identical normalized name at the same organization",
      };
    }

    const similarity = wordSimilarity(a.nameWords, b.nameWords);
    if (similarity >= TIER2_NAME_FLOOR) {
      // Map [0.8, 1] onto [0.8, 0.95] so Tier 2 never claims Tier 1 certainty.
      const confidence =
        0.8 + ((similarity - TIER2_NAME_FLOOR) / (1 - TIER2_NAME_FLOOR)) * (0.95 - 0.8);
      return {
        a,
        b,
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
      a,
      b,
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
  const similarity = wordSimilarity(a.nameWords, b.nameWords);
  if (similarity < TIER3_NAME_FLOOR) return null;
  return {
    a,
    b,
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
  return [...members].sort(survivorFirst)[0]!.contactId;
}

function toMember(fact: ContactFacts): DuplicateGroupMember {
  return {
    contactId: fact.contactId,
    name: fact.name,
    enrichmentScore: fact.enrichmentScore,
    identityCount: fact.identityCount,
    createdAt: fact.createdAt,
    isSelf: fact.isSelf,
  };
}

function toCandidate(facts: ContactFacts[], { tier, confidence, reason }: Pick<PairEvidence, "tier" | "confidence" | "reason">): DuplicateCandidate {
  const members = facts.map(toMember);
  const primaryContactId = pickPrimary(members);
  const secondaryContactIds = members.map(({ contactId }) => contactId).filter((id) => id !== primaryContactId).sort();
  return { primaryContactId, secondaryContactIds, tier, confidence, reason, members };
}

/**
 * Hands over every two of these contacts whose names can be as similar as `TIER2_NAME_FLOOR`, and some
 * that aren't. Of the name with fewer words at most a fifth of them can be missing in the other one.
 * So one of its rarest words, one more than can be missing, is in the other name too.
 */
function* pairsWithSimilarNames(facts: ContactFacts[], visit: (a: ContactFacts, b: ContactFacts) => void): Paused<void> {
  const having = new Map<string, ContactFacts[]>();
  for (const fact of facts) {
    for (const word of fact.nameWords) {
      const others = having.get(word);
      if (others) others.push(fact);
      else having.set(word, [fact]);
    }
  }
  const isTime = pauseCounter();
  for (const fact of facts) {
    const words = [...fact.nameWords].sort((left, right) => having.get(left)!.length - having.get(right)!.length);
    const canMiss = Math.floor(words.length * (1 - TIER2_NAME_FLOOR) + 1e-9);
    for (const word of words.slice(0, canMiss + 1)) {
      for (const other of having.get(word)!) {
        const isShorter = fact.nameWords.size < other.nameWords.size || (fact.nameWords.size === other.nameWords.size && fact.at < other.at);
        if (isShorter) visit(fact, other);
        if (isTime()) yield;
      }
    }
  }
}

function* everyTwo(facts: ContactFacts[], visit: (a: ContactFacts, b: ContactFacts) => void): Paused<void> {
  const isTime = pauseCounter();
  for (let i = 0; i < facts.length; i += 1) {
    for (let j = i + 1; j < facts.length; j += 1) {
      visit(facts[i]!, facts[j]!);
      if (isTime()) yield;
    }
  }
}

/**
 * Contacts that the rules of tier 2 and 3 can't tell apart, the oldest first. Two of them are linked to
 * the same others, so thousands of contacts called "LinkedIn Member" don't have to be compared with each other.
 * Threads only count for contacts with an employer (`tier3Evidence`).
 */
function* alike(all: ContactFacts[], exact: ExactMatches | null): Paused<ContactFacts[][]> {
  const kinds = new Map<string, ContactFacts[]>();
  const isTime = pauseCounter();
  for (const fact of all) {
    const sets = [fact.orgIds, fact.orgIds.size > 0 ? fact.threadKeys : []].map((keys) => [...keys].sort());
    const kind = JSON.stringify([fact.nameKey, fact.identityCount === 0, ...sets, exact?.kindOf(fact)]);
    const others = kinds.get(kind);
    if (others) others.push(fact);
    else kinds.set(kind, [fact]);
    if (isTime()) yield;
  }
  return [...kinds.values()];
}

/** Puts linked contacts into groups. Links can come in any order, and more than once. */
class LinkedGroups {
  private readonly linked: Linked;
  /** The first link of each contact, and the weakest one of each group. The order is the one of `rank`. */
  private readonly first: Float64Array;
  private readonly weakest: ({ pair: PairEvidence; rank: number } | undefined)[];

  constructor(private readonly all: ContactFacts[]) {
    this.linked = new Linked(all.length);
    this.first = new Float64Array(all.length).fill(Infinity);
    this.weakest = new Array(all.length);
  }

  rootOf(at: number): number {
    return this.linked.rootOf(at);
  }

  /** Tier 1 comes before the others, and then the older contacts. */
  add(pair: PairEvidence): void {
    const { a, b } = pair;
    const rank = (pair.tier === 1 ? 0 : this.all.length ** 2) + a.at * this.all.length + b.at;
    this.first[a.at] = Math.min(this.first[a.at]!, rank);
    this.first[b.at] = Math.min(this.first[b.at]!, rank);
    const before = [this.weakest[this.rootOf(a.at)], this.weakest[this.rootOf(b.at)]];
    this.linked.link(a.at, b.at);
    this.weakest[this.rootOf(b.at)] = [...before, { pair, rank }]
      .filter((one) => one !== undefined)
      .reduce((low, one) =>
        one.pair.confidence < low.pair.confidence || (one.pair.confidence === low.pair.confidence && one.rank < low.rank) ? one : low,
      );
  }

  /** The groups, with their contacts in the order of the links that brought them in. */
  *groups(): Generator<{ root: number; facts: ContactFacts[]; weakest: PairEvidence }> {
    const members = new Map<number, ContactFacts[]>();
    for (const fact of this.all) {
      if (this.first[fact.at] === Infinity) continue;
      const root = this.rootOf(fact.at);
      const others = members.get(root);
      if (others) others.push(fact);
      else members.set(root, [fact]);
    }
    for (const [root, facts] of members) {
      facts.sort((a, b) => this.first[a.at]! - this.first[b.at]! || a.at - b.at);
      yield { root, facts, weakest: this.weakest[root]!.pair };
    }
  }
}

/** Puts the contacts of a group in the order in which they are reached from its first one, the older ones first. */
function* fromTheFirst(facts: ContactFacts[], isLinked: (a: ContactFacts, b: ContactFacts) => boolean): Paused<ContactFacts[]> {
  const isTime = pauseCounter();
  const waiting = new Set([...facts].sort((a, b) => a.at - b.at));
  const reached = [facts[0]!];
  waiting.delete(facts[0]!);
  // The list grows while it is read.
  for (const one of reached) {
    for (const other of waiting) {
      if (isLinked(one, other)) {
        waiting.delete(other);
        reached.push(other);
      }
      if (isTime()) yield;
    }
  }
  return reached;
}

export interface DuplicateSearch {
  candidates: DuplicateCandidate[];
  /** How many groups there are; `candidates` has at most `limit` of them. */
  found: number;
  /** How many contacts were compared, and how many more there are when only the oldest were. */
  searched: number;
  notSearched: number;
  /** Addresses that too many different names have, so that they say nothing about who somebody is. */
  leftOut: LeftOut;
}

const inOrder = (left: DuplicateCandidate, right: DuplicateCandidate): number => {
  if (right.confidence !== left.confidence) return right.confidence - left.confidence;
  if (left.primaryContactId !== right.primaryContactId) return left.primaryContactId < right.primaryContactId ? -1 : 1;
  return left.secondaryContactIds.join() < right.secondaryContactIds.join() ? -1 : 1;
};

/** The groups without those that have a contact that was deleted, archived or merged since the search began. */
function* stillThere(candidates: DuplicateCandidate[]): Paused<DuplicateCandidate[]> {
  const live = new Set<string>();
  for (const page of pagesOf([...new Set(candidates.flatMap(({ members }) => members.map(({ contactId }) => contactId)))])) {
    for (const id of readLive(page)) live.add(id);
    yield;
  }
  return candidates.filter(({ members }) => members.every(({ contactId }) => live.has(contactId)));
}

/** The first groups, and how many there are. */
function* firstOf(candidates: DuplicateCandidate[], limit: number): Paused<{ candidates: DuplicateCandidate[]; found: number }> {
  let first: DuplicateCandidate[] = [];
  let found = 0;
  for (const page of pagesOf(candidates)) {
    const live = yield* stillThere(page);
    found += live.length;
    first = [...first, ...live].sort(inOrder).slice(0, limit);
    yield;
  }
  // Once more without a pause, so that nothing can happen before the search ends.
  const last = atOnce(stillThere(first));
  return { candidates: last, found: found - (first.length - last.length) };
}

const NOTHING_EXACT: Pick<ExactMatches, "certain" | "uncertain" | "leftOut"> = { certain: [], uncertain: [], leftOut: { addresses: 0, contacts: 0 } };

export function* search(options: FindDuplicatesOptions): Paused<DuplicateSearch> {
  const tiers = new Set<DuplicateTier>(options.tiers ?? [1, 2, 3]);
  const minConfidence = options.minConfidence ?? 0;
  const limit = options.limit ?? DEFAULT_LIMIT;

  const { all, left: notSearched } = yield* readFacts(tiers, options);
  const exact = tiers.has(1) ? yield* findExactMatches(all, !options.contactIds?.length && notSearched === 0) : null;
  const { certain, uncertain, leftOut } = exact ?? NOTHING_EXACT;

  const isWanted = ({ confidence }: PairEvidence) => confidence >= minConfidence;
  const linked = new LinkedGroups(all);
  const wantedCertain = certain.filter(isWanted);
  for (const pair of wantedCertain) linked.add(pair);
  yield;

  if (tiers.has(2) || tiers.has(3)) {
    const kinds = yield* alike(all, exact);
    const compared = kinds.flatMap((kind) => kind.slice(0, 2)).sort((a, b) => a.at - b.at);
    /** For the second one of a kind the oldest contact it is linked to. That one is it for all after it too. */
    const oldestFor = new Map(kinds.flatMap((kind) => (kind.length > 2 ? [[kind[1]!, null as ContactFacts | null]] : [])));
    const compare = (one: ContactFacts, other: ContactFacts) => {
      const [a, b] = one.at < other.at ? [one, other] : [other, one];
      const found = (tiers.has(2) ? tier2Evidence(a, b) : null) ?? (tiers.has(3) ? tier3Evidence(a, b) : null);
      if (!found || !isWanted(found) || exact?.isSettled(a, b)) return;
      linked.add(found);
      for (const [mine, theirs] of [[a, b], [b, a]] as const) {
        const known = oldestFor.get(mine);
        if (known === null || (known && theirs.at < known.at)) oldestFor.set(mine, theirs);
      }
    };
    if (tiers.has(2)) {
      for (const colleagues of (yield* sharedBy(compared, ({ orgKeys }) => orgKeys)).values()) yield* pairsWithSimilarNames(colleagues, compare);
      for (const namesakes of (yield* sharedBy(compared, ({ nameKey }) => (nameKey.includes(" ") ? [nameKey] : []))).values()) yield* everyTwo(namesakes, compare);
    }
    if (tiers.has(3)) {
      for (const colleagues of (yield* sharedBy(compared, ({ orgIds }) => orgIds)).values()) {
        for (const inThread of (yield* sharedBy(colleagues, ({ threadKeys }) => threadKeys)).values()) yield* everyTwo(inThread, compare);
        yield;
      }
    }
    const isTime = pauseCounter();
    for (const [, second, ...others] of kinds) {
      const oldest = second ? oldestFor.get(second) : null;
      if (!oldest) continue;
      for (const fact of others) {
        compare(oldest, fact);
        if (isTime()) yield;
      }
    }
  }

  const candidates: DuplicateCandidate[] = [];
  const isTime = pauseCounter();
  for (const pair of uncertain) {
    if (isWanted(pair)) candidates.push(toCandidate([pair.a, pair.b], pair));
    if (isTime()) yield;
  }
  // Two people whose names differ can also come together through a third contact of tier 2 or 3.
  const doubts = exact ? yield* exact.doubts((at) => linked.rootOf(at)) : new Map<number, PairEvidence>();
  const weakened = new Set<number>();
  for (const { root, facts, weakest } of linked.groups()) {
    if (isTime()) yield;
    // A group is only as strong as its weakest link, so report the lowest
    // confidence and the tier that produced it.
    const doubt = doubts.get(root);
    const reported = doubt ? { ...doubt, confidence: Math.min(doubt.confidence, weakest.confidence) } : weakest;
    if (isWanted(reported)) candidates.push(toCandidate(facts, reported));
    else weakened.add(root);
  }
  if (exact && weakened.size > 0) {
    // Two people make these groups weaker than what was asked for. The certain duplicates in them still count.
    const sure = new LinkedGroups(all);
    for (const pair of wantedCertain) if (weakened.has(linked.rootOf(pair.a.at))) sure.add(pair);
    for (const { facts, weakest } of sure.groups()) candidates.push(toCandidate(yield* fromTheFirst(facts, exact.isCertain), weakest));
  }
  yield;

  return { ...(yield* firstOf(candidates, limit)), searched: all.length, notSearched, leftOut };
}

/** Compares all contacts, or the given ones. It takes a while, and lets other work run in between. */
export function searchDuplicates(options: FindDuplicatesOptions = {}, signal?: AbortSignal): Promise<DuplicateSearch> {
  return inSlices(search(options), signal);
}
