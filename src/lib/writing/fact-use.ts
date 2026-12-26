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
import type { AccountObjective } from "@/lib/writing/account-objective";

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
  /** Used facts whose locator says that they come from the offering. */
  sellerProof: SellerProof[];
  /** The draft is a connection request without a note, so it states nothing. */
  noNote?: true;
};

/**
 * `inOffering` is false when the run's offering doesn't show the claim. That needn't be an invention:
 * the excerpt is cut, and a claim can be reworded. It is `null` while the text is hidden.
 */
export type SellerProof = UsedFact & { inOffering: boolean | null };

function object(value: unknown): Entry {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Entry : {};
}

function entries(value: unknown): Entry[] {
  return Array.isArray(value) ? value.map(object) : [];
}

type Selected = {
  stored: unknown;
  entry: Entry;
  claimId: unknown;
  sourceId: unknown;
  readable: boolean;
  hidden: boolean;
};

/** The IDs that an entry names. Agents often send the other one as `null`. */
function idsOf(entry: Entry): { claimId: unknown; sourceId: unknown } {
  return { claimId: entry.claimId ?? undefined, sourceId: entry.sourceId ?? undefined };
}

/**
 * The stored entries of `message.selection` in their order. An entry is readable when it points to a
 * claim or a source that the spine has; it may name both when the source is the claim's own. One
 * that isn't counts as hidden, because nobody can tell whose text it repeats.
 */
function readSelection(spine: Entry, hiddenSources: ReadonlySet<unknown> = new Set()): Selected[] {
  const sourceOfClaim = new Map(entries(spine.claims).map((claim) => [claim.id, claim.sourceId]));
  const sourceIds = new Set(entries(spine.sources).map((source) => source.id));
  const { selection } = object(spine.message);
  return (Array.isArray(selection) ? selection : []).map((stored: unknown) => {
    const entry = object(stored);
    const { claimId, sourceId } = idsOf(entry);
    const readable = claimId !== undefined
      ? sourceOfClaim.has(claimId) && (sourceId === undefined || sourceId === sourceOfClaim.get(claimId))
      : sourceIds.has(sourceId);
    const about = claimId !== undefined ? sourceOfClaim.get(claimId) : sourceId;
    return { stored, entry, claimId, sourceId, readable, hidden: !readable || hiddenSources.has(about) };
  });
}

function reasonOf(entry: Entry): string | null {
  return typeof entry.reason === "string" && entry.reason.trim() ? entry.reason.trim() : null;
}

/**
 * `message` as `get_writing_context` shows it. The reason for a hidden source or claim is left out
 * like its text; every other entry comes as it is stored, so that sending it back changes nothing.
 *
 * `privateParts` is what only `includeLocalOnly: true` shows: every reason of a private launch, and in
 * a shared one the reason for an item of another, private launch.
 */
export function messageView(
  spine: Entry,
  hiddenSources: ReadonlySet<unknown>,
  privateParts: { isLaunchPrivate?: boolean; items?: ReadonlySet<unknown> } = {},
): unknown {
  const { selection, ...message } = object(spine.message);
  if (selection === undefined) return spine.message;
  if (!Array.isArray(selection)) return message;
  return {
    ...message,
    selection: readSelection(spine, hiddenSources).map(({ stored, claimId, sourceId, readable, hidden }) => {
      if (!hidden && !privateParts.isLaunchPrivate && !privateParts.items?.has(sourceId)) return stored;
      if (!readable) return { redacted: true };
      return { ...(claimId !== undefined ? { claimId } : {}), ...(sourceId !== undefined ? { sourceId } : {}), redacted: true };
    }),
  };
}

type SpineState = { spine: Entry; hiddenSources: ReadonlySet<unknown> };

const SOURCE_PLACE_AND_TEXT = ["kind", "url", "contentItemId", "path", "launchId", "text", "excerpt"];

function byId(value: unknown, id: unknown): Entry | undefined {
  return entries(value).find((entry) => entry.id === id);
}

function isSameSource(before: Entry | undefined, after: Entry | undefined): boolean {
  if (!before || !after || SOURCE_PLACE_AND_TEXT.some((key) => before[key] !== after[key])) return false;
  // The older launch format doesn't hash every source; its text is compared above.
  return before.sha256 === undefined || after.sha256 === undefined || before.sha256 === after.sha256;
}

/** Whether a stored reason is still about the thing that it was written for. */
function isAboutTheSame({ claimId, sourceId, readable }: Selected, before: Entry, after: Entry): boolean {
  if (!readable) return true;
  if (claimId === undefined) return isSameSource(byId(before.sources, sourceId), byId(after.sources, sourceId));
  const claim = byId(before.claims, claimId)!;
  const next = byId(after.claims, claimId);
  return next !== undefined && next.text === claim.text && next.sourceId === claim.sourceId
    && isSameSource(byId(before.sources, claim.sourceId), byId(after.sources, claim.sourceId));
}

/**
 * The `message` to store when a spine is written. `next.spine.message` holds what the write leaves:
 * the sent selection, or the stored one when the call sends none (`sentSelection: false`).
 *
 * An entry with the view's mark stands for the stored entry, and the mark is never stored. A reason
 * that the call doesn't contain stays only while its source or claim is the same, and one that was
 * hidden only while it is hidden. Otherwise a caller could read it by putting something else, which
 * may be read, in the place of what it was written for.
 */
export function settleMessage(next: SpineState, stored: SpineState, sentSelection: boolean): unknown {
  const message = object(next.spine.message);
  if (!Array.isArray(message.selection)) return next.spine.message;
  const before = readSelection(stored.spine, stored.hiddenSources);
  const storedFor = (entry: Entry, index: number): Selected | undefined => {
    const { claimId, sourceId } = idsOf(entry);
    const isSame = (prior: Selected) => prior.readable
      ? prior.claimId === claimId && prior.sourceId === sourceId
      : claimId === undefined && sourceId === undefined;
    return before[index] && isSame(before[index]) ? before[index] : before.find(isSame);
  };
  const kept = message.selection.flatMap((value: unknown, index): Array<{ value: unknown; wasHidden: boolean }> => {
    const { redacted, ...entry } = object(value);
    if (sentSelection && redacted === undefined) return [{ value, wasHidden: false }];
    if (sentSelection && typeof entry.reason === "string") return [{ value: entry, wasHidden: false }];
    const prior = sentSelection ? storedFor(entry, index) : before[index];
    if (!prior || !isAboutTheSame(prior, stored.spine, next.spine)) return [];
    return [{ value: prior.stored, wasHidden: prior.hidden }];
  });
  const after = readSelection(
    { ...next.spine, message: { selection: kept.map(({ value }) => value) } },
    next.hiddenSources,
  );
  // An entry that pointed to nothing must not start to point to something.
  return {
    ...message,
    selection: kept.filter(({ wasHidden }, index) => !wasHidden || after[index].hidden).map(({ value }) => value),
  };
}

function withoutExtraSpace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Whether the run's offering has this proof point and shows the claim's words. */
function isInOffering(claim: Entry, objective: AccountObjective | null | undefined): boolean {
  const offering = objective?.offering;
  const [, slug, position] = /^offering:([^#]+)#proof\[(\d+)\]$/.exec(String(claim.locator)) ?? [];
  if (!offering || slug !== offering.slug || Number(position) >= offering.proofPointCount) return false;
  const excerpt = objective.mentions[offering.mentionIndex]?.resolved?.excerpt ?? "";
  const text = withoutExtraSpace(String(claim.text ?? ""));
  return text !== "" && withoutExtraSpace(excerpt).includes(text);
}

/**
 * Compare a spine with a draft's claim map. Pass the spine as the reader may see it: texts and
 * reasons are taken from it as they are. `objective` is the run's, with the offering it carries.
 */
export function describeFactUse(
  spineValue: unknown,
  claimMap: unknown,
  objective?: AccountObjective | null,
): FactUse {
  const spine = object(spineValue);
  const claims = new Map(entries(spine.claims).map((claim) => [claim.id, claim]));
  const used = new Set(entries(claimMap).filter((entry) => entry.present === true).map((entry) => entry.claimId));
  const reasons = new Map(readSelection(spine).flatMap(({ entry, claimId, readable }) =>
    readable && claimId !== undefined && reasonOf(entry) ? [[claimId, reasonOf(entry)] as const] : []));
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
      .filter((claim) => typeof claim.locator === "string" && claim.locator.startsWith("offering:"))
      .map((claim) => ({ ...fact(claim), inOffering: typeof claim.text === "string" ? isInOffering(claim, objective) : null })),
  };
}
