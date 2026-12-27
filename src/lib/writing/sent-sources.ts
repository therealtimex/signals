/**
 * What a sent list of sources means for the private things of a launch (#8). Whoever leaves an entry out or
 * calls it public hasn't approved it.
 */
import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { AgentToolError } from "@/lib/agent-tools/types";
import { db } from "@/lib/db/client";
import { launches } from "@/lib/db/schema";
import { asJudged, bringsText, type LaunchRow, type SentLaunch, textsWrittenWith } from "@/lib/writing/launch-texts";
import { samePlace, staysPrivate } from "@/lib/writing/launch-writing";
import { isHiddenSource, storedSourceSensitivity } from "@/lib/writing/source-sensitivity";
import { briefSensitivity, isOwnBrief, launchEntries } from "@/lib/writing/text-judgement-record";

type Entry = Record<string, unknown>;

export type SettledSources = {
  metadata: Entry | undefined;
  /** The brief stays private although the call left its entry out or named it public. */
  isBriefLeft: boolean;
  /** Private sources that the call left out and that stay, because claims are taken from them. */
  keptForClaims: string[];
  /** Hidden sources that stay private although the call names them public. */
  heldPrivate: string[];
};

/** Where the stored text of a source stands that a call can bring. */
const OWN_TEXT: Record<string, string> = { url: "excerpt", note: "text" };

function isObject(value: unknown): value is Entry {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function object(value: unknown): Entry {
  if (typeof value === "string") {
    try { return object(JSON.parse(value)); } catch { return {}; }
  }
  return isObject(value) ? value : {};
}

function entries(value: unknown): Entry[] {
  return Array.isArray(value) ? value.map(object) : [];
}

function isPrivateEntry(source: Entry): boolean {
  return object(source.sensitivity).level === "private";
}

function isLaunch(id: string): boolean {
  return db.select({ id: launches.id }).from(launches).where(eq(launches.id, id)).get() !== undefined;
}

/**
 * A note in the launch's own list needs its text. Only one that the caller reads without it can come back
 * like that, and keeps the stored text.
 */
export function assertNoteTexts(sent: SentLaunch, existing: LaunchRow | null): void {
  const stored = object(object(existing?.metadata).writing);
  const storedEntry = (list: unknown, id: unknown) => entries(list).findLast((source) => source.id === id);
  for (const note of entries(object(sent.metadata?.writing).sources)) {
    if (note.kind !== "note" || typeof note.text === "string") continue;
    const prior = storedEntry(stored.sources, note.id) ?? storedEntry(object(stored.spine).sources, note.id);
    if (existing && prior?.kind === "note" && isHiddenSource(prior, existing.scope)) continue;
    throw new AgentToolError(
      "VALIDATION_ERROR",
      "A note in metadata.writing.sources needs its text. Only a note that get_writing_context shows without its text can be sent back without it.",
      { reason: "note_text_required", sourceIds: [note.id] },
    );
  }
}

/**
 * The metadata of a call with its lists of sources as they count.
 *
 * - A private brief stays private when a list comes without its entry. `public` counts for a brief that no
 *   agent may read only when the call brings the brief's text.
 * - A call that makes a launch can't know its ID, so an ID that belongs to no launch means this one.
 * - Without a schema version a sent spine replaces the stored one. A private source stays in one of the
 *   lists while a claim is taken from it whose text the call doesn't bring.
 * - A hidden source turns public when the call brings the text of a page or note, each text of the launch that was
 *   written while the source was private, and each claim that is taken from it, or leaves the claim out. Until
 *   then it stays private; the call goes through. An approval by the person opens all of it, except
 *   a text that was also written with something that agents can't read.
 */
export function settleSentSources(sent: SentLaunch, launchId: string, existing: LaunchRow | null): SettledSources {
  const settled: SettledSources = { metadata: sent.metadata, isBriefLeft: false, keptForClaims: [], heldPrivate: [] };
  if (!isObject(sent.metadata?.writing)) return settled;
  const writing = sent.metadata.writing;
  const spine = isObject(writing.spine) ? writing.spine : null;
  const stored = object(object(existing?.metadata).writing);
  const storedSpine = object(stored.spine);
  const replaces = writing.schemaVersion !== 1 && stored.schemaVersion !== 1;
  const brief = existing ? briefSensitivity(asJudged(existing)) : null;
  const isBriefHidden = Boolean(existing?.brief?.trim()) && brief?.level === "private" && brief.contextApproval !== true;
  const claims = entries(spine && (replaces || Array.isArray(spine.claims)) ? spine.claims : storedSpine.claims);
  const isSent = Array.isArray(spine?.claims);
  const claimed = new Set(claims.flatMap((claim) => !isSent || typeof claim.text !== "string" ? [claim.sourceId] : []));

  const all = existing ? launchEntries(asJudged(existing)) : [];
  /** Whether the launch still has a text that was written with it and that the call doesn't bring. */
  const isInText = (start: string) => existing !== null && textsWrittenWith(existing, start, all).some((text) => !bringsText(sent, text));
  /** A claim or text keeps no trace of what it was taken from, so what the source holds now can't open it. */
  const isUsed = (id: unknown) => claimed.has(id) || isInText(`source:${String(id)}:`);

  /** The stored entry if it is hidden, in the list being written or else in the other one. */
  const hiddenEntry = (id: unknown, storedList: unknown): Entry | undefined =>
    existing ? [storedList, stored.sources, storedSpine.sources].flatMap(entries)
      .find((source) => source.id === id && isHiddenSource(source, existing.scope)) : undefined;
  const isStored = (id: unknown) => [stored.sources, storedSpine.sources].flatMap(entries).some((source) => source.id === id);
  const isReleased = (source: Entry, prior: Entry | undefined, scope: string): boolean => {
    if (isPrivateEntry(source)) return true;
    // A source that was taken off and comes back is as private as the texts that were written with it.
    if (!prior) return isStored(source.id) || !isInText(`source:${String(source.id)}:`);
    if (staysPrivate(source, prior, scope)) return true;
    const field = OWN_TEXT[String(prior.kind)];
    const bringsOwnText = !field || !samePlace(source, prior) || typeof prior[field] !== "string" || typeof source[field] === "string";
    return bringsOwnText && !isUsed(prior.id);
  };
  const settleSource = (source: Entry, storedList: unknown): Entry => {
    const prior = hiddenEntry(source.id, storedList);
    if (!existing || isReleased(source, prior, existing.scope)) return source;
    settled.heldPrivate.push(String(source.id));
    const { reason } = object(prior?.sensitivity);
    return { ...source, sensitivity: { ...object(source.sensitivity), level: "private", reason: reason ?? "user_marked" } };
  };

  const settleEntry = (value: unknown, storedList: unknown): unknown => {
    if (!isObject(value)) return value;
    if (value.kind !== "brief" || typeof value.launchId !== "string") return settleSource(value, storedList);
    const isKnown = value.launchId === launchId || isLaunch(value.launchId)
      || entries(storedList).some((source) => source.id === value.id && source.launchId === value.launchId);
    const source: Entry = isKnown ? value : { ...value, launchId };
    if (!isOwnBrief(source, launchId) || !isBriefHidden) return settleSource(source, storedList);
    if (isPrivateEntry(source)) return source;
    if (typeof sent.brief === "string" && !isUsed(source.id) && !isInText("brief:")) return source;
    settled.isBriefLeft = true;
    return { ...source, sensitivity: { ...object(source.sensitivity), level: "private", reason: "user_marked" } };
  };
  const settleList = (sentList: unknown[], storedList: unknown, otherList: unknown): unknown[] => {
    const next = sentList.map((value) => settleEntry(value, storedList));
    const others = entries(otherList);
    const isPrivate = (source: Entry) => existing !== null && storedSourceSensitivity(source, existing.scope).level === "private";
    // An entry of the other list that calls the source public doesn't hold it for the claim.
    const isThere = (id: unknown) => entries(next).some((source) => source.id === id)
      || others.some((source) => source.id === id && isPrivate(source));
    for (const source of entries(storedList)) {
      if (replaces && claimed.has(source.id) && !isThere(source.id) && isPrivate(source)) {
        settled.keptForClaims.push(String(source.id));
        next.push(source);
      } else if (isOwnBrief(source, launchId)) {
        if (!isPrivateEntry(source) || entries(next).some((entry) => isOwnBrief(entry, launchId))
          || others.some((entry) => isOwnBrief(entry, launchId) && isPrivateEntry(entry))) continue;
        settled.isBriefLeft ||= isBriefHidden;
        next.push(entries(next).some((entry) => entry.id === source.id) ? { ...source, id: `src_${nanoid()}` } : source);
      }
    }
    return next;
  };

  const sentSpineSources = Array.isArray(spine?.sources) ? spine.sources : spine && replaces ? [] : null;
  const sources = Array.isArray(writing.sources)
    ? settleList(writing.sources, stored.sources, sentSpineSources ?? storedSpine.sources)
    : null;
  const spineSources = sentSpineSources && settleList(sentSpineSources, storedSpine.sources, sources ?? stored.sources);
  settled.metadata = {
    ...sent.metadata,
    writing: {
      ...writing,
      ...(sources ? { sources } : {}),
      ...(spine && spineSources && (Array.isArray(spine.sources) || spineSources.length > 0)
        ? { spine: { ...spine, sources: spineSources } }
        : {}),
    },
  };
  return settled;
}
