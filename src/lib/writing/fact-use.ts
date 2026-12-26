/**
 * Which facts a message needs, and which a draft used (#551).
 *
 * The spine holds everything that was found. `message.proofClaimIds` names the few claims that this
 * message needs, and `message.selection` says why. Both are the agent's choice. This module only
 * compares them with a draft's claim map, so the approval card can show what was needed and what was
 * used on top, without a count that grows with every repeated fact.
 *
 * `selection` came later than the spine and `upsert_launch` stores any shape of it, so it is read
 * leniently: an entry that can't be read counts as no reason.
 */

type Entry = Record<string, unknown>;

export type NeededFact = {
  claimId: string;
  /** `null` while the claim's source is hidden from the agent. */
  text: string | null;
  reason: string | null;
  /** `not_approved`: a private claim that nobody approved for output, so leaving it out is right. */
  use: "used" | "left_out" | "not_approved";
};

export type UsedFact = { claimId: string; text: string | null };

export type FactUse = {
  needed: NeededFact[];
  /** Facts in the draft that the message doesn't need. */
  alsoUsed: UsedFact[];
  /** Used facts that come from the run's offering, by their `offering:<slug>#proof[i]` locator. */
  sellerProof: UsedFact[];
};

function object(value: unknown): Entry {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Entry : {};
}

function entries(value: unknown): Entry[] {
  return Array.isArray(value) ? value.map(object) : [];
}

type Selected = { stored: unknown; entry: Entry; readable: boolean; hidden: boolean };

/**
 * The stored entries of `message.selection` in their order. An entry is readable when it points to
 * one source or claim that the spine has. One that isn't counts as hidden, because nobody can tell
 * whose text it repeats.
 */
function readSelection(spine: Entry, hiddenSources: ReadonlySet<unknown> = new Set()): Selected[] {
  const sourceOfClaim = new Map(entries(spine.claims).map((claim) => [claim.id, claim.sourceId]));
  const sourceIds = new Set(entries(spine.sources).map((source) => source.id));
  const { selection } = object(spine.message);
  return (Array.isArray(selection) ? selection : []).map((stored: unknown) => {
    const entry = object(stored);
    const { claimId, sourceId } = entry;
    const readable = claimId !== undefined
      ? sourceId === undefined && sourceOfClaim.has(claimId)
      : sourceIds.has(sourceId);
    return { stored, entry, readable, hidden: !readable || hiddenSources.has(sourceId ?? sourceOfClaim.get(claimId)) };
  });
}

function reasonOf(entry: Entry): string | null {
  return typeof entry.reason === "string" && entry.reason.trim() ? entry.reason.trim() : null;
}

/**
 * `message` as `get_writing_context` shows it. The reason for a hidden source or claim is left out
 * like its text; every other entry comes as it is stored, so that sending it back changes nothing.
 */
export function messageView(spine: Entry, hiddenSources: ReadonlySet<unknown>): unknown {
  const { selection, ...message } = object(spine.message);
  if (selection === undefined) return spine.message;
  if (!Array.isArray(selection)) return message;
  return {
    ...message,
    selection: readSelection(spine, hiddenSources).map(({ stored, entry, readable, hidden }) => {
      if (!hidden) return stored;
      const { claimId, sourceId } = readable ? entry : {} as Entry;
      return { ...(claimId !== undefined ? { claimId } : {}), ...(sourceId !== undefined ? { sourceId } : {}), redacted: true };
    }),
  };
}

type SpineState = { spine: Entry; hiddenSources: ReadonlySet<unknown> };

/**
 * The `message` to store when a spine is written. `next.spine.message` holds what the write leaves:
 * the sent selection, or the stored one when the call sends none (`sentSelection: false`).
 *
 * An entry with the view's mark stands for the stored entry, and the mark is never stored. A stored
 * reason that was hidden stays only while it is hidden: otherwise a caller could read it by
 * pointing the claim to a public source.
 */
export function settleMessage(next: SpineState, stored: SpineState, sentSelection: boolean): unknown {
  const message = object(next.spine.message);
  if (!Array.isArray(message.selection)) return next.spine.message;
  const before = readSelection(stored.spine, stored.hiddenSources);
  const storedFor = (entry: Entry, index: number): Selected | undefined => {
    const isSame = ({ entry: prior, readable }: Selected) => readable
      ? prior.claimId === entry.claimId && prior.sourceId === entry.sourceId
      : entry.claimId === undefined && entry.sourceId === undefined;
    return before[index] && isSame(before[index]) ? before[index] : before.find(isSame);
  };
  const kept = message.selection.flatMap((value: unknown, index): Array<{ value: unknown; wasHidden: boolean }> => {
    const { redacted, ...entry } = object(value);
    if (sentSelection && redacted === undefined) return [{ value, wasHidden: false }];
    if (sentSelection && typeof entry.reason === "string") return [{ value: entry, wasHidden: false }];
    const prior = sentSelection ? storedFor(entry, index) : before[index];
    return prior ? [{ value: prior.stored, wasHidden: prior.hidden }] : [];
  });
  const after = readSelection(
    { ...next.spine, message: { selection: kept.map(({ value }) => value) } },
    next.hiddenSources,
  );
  return {
    ...message,
    selection: kept.filter(({ wasHidden }, index) => !wasHidden || after[index].hidden).map(({ value }) => value),
  };
}

/**
 * Compare a spine with a draft's claim map. Pass the spine as the reader may see it: texts and
 * reasons are taken from it as they are.
 */
export function describeFactUse(spineValue: unknown, claimMap: unknown): FactUse {
  const spine = object(spineValue);
  const claims = new Map(entries(spine.claims).map((claim) => [claim.id, claim]));
  const used = new Set(entries(claimMap).filter((entry) => entry.present === true).map((entry) => entry.claimId));
  const reasons = new Map(readSelection(spine).flatMap(({ entry, readable }) =>
    readable && entry.claimId !== undefined && reasonOf(entry) ? [[entry.claimId, reasonOf(entry)] as const] : []));
  const { proofClaimIds } = object(spine.message);
  const needed = new Set((Array.isArray(proofClaimIds) ? proofClaimIds : []).filter((id) => claims.has(id)));
  const fact = (claim: Entry): UsedFact => ({
    claimId: String(claim.id),
    text: typeof claim.text === "string" ? claim.text : null,
  });
  const usedClaims = [...claims.values()].filter((claim) => used.has(claim.id));
  return {
    needed: [...needed].map((id) => {
      const claim = claims.get(id)!;
      return {
        ...fact(claim),
        reason: reasons.get(id) ?? null,
        use: used.has(id)
          ? "used"
          : claim.sensitivity === "private" && claim.includeInOutput !== true ? "not_approved" : "left_out",
      };
    }),
    alsoUsed: usedClaims.filter((claim) => !needed.has(claim.id)).map(fact),
    sellerProof: usedClaims
      .filter((claim) => typeof claim.locator === "string" && /^offering:[^#]+#proof\[\d+\]$/.test(claim.locator))
      .map(fact),
  };
}
