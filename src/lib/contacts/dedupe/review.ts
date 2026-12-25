import { needsOwnDecision } from "@/lib/workflows/dedupe-template";
import { getContactsByIds } from "@/lib/db/queries/contacts";
import type { ContactDTO } from "@/lib/db/queries/contact-dto";
import {
  search,
  type DuplicateCandidate,
  type DuplicateGroupMember,
  type DuplicateSearch,
  type DuplicateTier,
  type FindDuplicatesOptions,
} from "./detect";
import { readGroupStates } from "./group-state";
import { inSlices, type Paused } from "./in-slices";
import { pagesOf, readLive, readVersion } from "./scan-facts";

/**
 * Display shape for the in-app dedupe review panel.
 *
 * `searchDuplicates` returns the decision fields an agent needs and nothing more. A human
 * reviewing the same group needs enough of each record on screen to tell the two apart, so the
 * members are hydrated here rather than by widening the agent-tool contract.
 */
export interface DedupeReviewMember extends DuplicateGroupMember {
  email: string | null;
  company: string | null;
  title: string | null;
  /** `platform:handle` pairs, e.g. `x:sama`. */
  handles: string[];
  isPrimary: boolean;
}

export interface DedupeReviewGroup {
  primaryContactId: string;
  secondaryContactIds: string[];
  tier: DuplicateTier;
  confidence: number;
  reason: string;
  /** Goes back with the merge, so that it can tell whether these are still the same people. */
  state: string;
  members: DedupeReviewMember[];
}

function formatHandles(contact: ContactDTO | undefined): string[] {
  if (!contact) return [];
  const seen = new Set<string>();
  for (const identity of contact.identities) {
    const handle = identity.platformHandle?.trim() || identity.platformUserId.trim();
    if (!handle) continue;
    seen.add(`${identity.platform}:${handle.replace(/^@/, "")}`);
  }
  return [...seen];
}

/**
 * Members render primary-first, then richest record first — the same order the reviewer reads
 * them in, so "keep this one" is always the top row.
 */
function sortMembers(
  members: DedupeReviewMember[],
  primaryContactId: string
): DedupeReviewMember[] {
  return [...members].sort((a, b) => {
    if (a.contactId === primaryContactId) return -1;
    if (b.contactId === primaryContactId) return 1;
    if (a.enrichmentScore !== b.enrichmentScore) return b.enrichmentScore - a.enrichmentScore;
    if (a.identityCount !== b.identityCount) return b.identityCount - a.identityCount;
    return a.name.localeCompare(b.name);
  });
}

function hydrateGroup(
  candidate: DuplicateCandidate,
  state: string,
  byId: Map<string, ContactDTO>
): DedupeReviewGroup {
  const members = candidate.members.map<DedupeReviewMember>((member) => {
    const contact = byId.get(member.contactId);
    return {
      ...member,
      email: contact?.email ?? null,
      company: contact?.company ?? null,
      title: contact?.title ?? null,
      handles: formatHandles(contact),
      isPrimary: member.contactId === candidate.primaryContactId,
    };
  });

  return {
    primaryContactId: candidate.primaryContactId,
    secondaryContactIds: candidate.secondaryContactIds,
    tier: candidate.tier,
    confidence: candidate.confidence,
    reason: candidate.reason,
    state,
    members: sortMembers(members, candidate.primaryContactId),
  };
}

/** What the review panel shows: the first groups, and the numbers of the whole search. */
export interface DedupeReview extends Pick<DuplicateSearch, "found" | "searched" | "leftOut"> {
  groups: DedupeReviewGroup[];
}

/** A group can have thousands of contacts, so they are read in pages too. */
function* reviewOnce(options: FindDuplicatesOptions): Paused<DedupeReview> {
  const { candidates, found, searched, leftOut } = yield* search(options);
  yield;

  const contactIds = candidates.map((candidate) => candidate.members.map((member) => member.contactId));
  const states = yield* readGroupStates(contactIds);
  const ids = [...new Set(contactIds.flat())];
  const byId = new Map<string, ContactDTO>();
  for (const page of pagesOf(ids)) {
    for (const contact of getContactsByIds(page)) byId.set(contact.id, contact);
    yield;
  }
  const groups: DedupeReviewGroup[] = [];
  for (const [i, candidate] of candidates.entries()) {
    groups.push(hydrateGroup(candidate, states[i]!, byId));
    yield;
  }

  // Once more without a pause, because a contact can have been deleted or merged while they were read. One that got
  // another name since it was compared is left out too: its state has the new name, and the card would show the old one.
  const live = new Set([...pagesOf(ids)].flatMap(readLive));
  const isSame = ({ contactId, name }: DedupeReviewMember) => live.has(contactId) && byId.get(contactId)?.name === name;
  const shown = groups.filter(({ members }) => members.every(isSame));
  return { groups: shown, found: found - (groups.length - shown.length), searched, leftOut };
}

/**
 * What the panel shows. A merge doesn't compare a group again that a person decided about, so its state has to be
 * from before its comparison. When something was written meanwhile, all is compared once more, and such a group is
 * left out if its state isn't the one from the first time.
 */
export function* review(options: FindDuplicatesOptions): Paused<DedupeReview> {
  const version = readVersion();
  const first = yield* reviewOnce(options);
  if (readVersion() === version || !first.groups.some(needsOwnDecision)) return first;

  const states = new Set(first.groups.map(({ state }) => state));
  const { groups, ...numbers } = yield* reviewOnce(options);
  const shown = groups.filter((group) => !needsOwnDecision(group) || states.has(group.state));
  return { ...numbers, groups: shown, found: numbers.found - (groups.length - shown.length) };
}

/** Detect duplicates and hydrate each member for review. Read-only. */
export function buildDedupeReview(options: FindDuplicatesOptions = {}, signal?: AbortSignal): Promise<DedupeReview> {
  return inSlices(review(options), signal);
}
