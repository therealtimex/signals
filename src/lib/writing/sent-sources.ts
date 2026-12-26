/**
 * What a sent list of sources means for the private things of a launch (#8). Whoever leaves an entry out or
 * calls it public hasn't approved it.
 */
import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db/client";
import { launches } from "@/lib/db/schema";
import { asJudged, type LaunchRow, type SentLaunch } from "@/lib/writing/launch-texts";
import { storedSourceSensitivity } from "@/lib/writing/source-sensitivity";
import { briefSensitivity, isOwnBrief } from "@/lib/writing/text-judgement-record";

type Entry = Record<string, unknown>;

export type SettledSources = {
  metadata: Entry | undefined;
  /** The brief stays private although the call left its entry out or called it public. */
  isBriefLeft: boolean;
  /** Private sources that the call left out and that stay, because claims are taken from them. */
  keptForClaims: string[];
};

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
 * The metadata of a call with its lists of sources as they count.
 *
 * - A private brief stays private when a list comes without its entry. `public` counts for a brief that no
 *   agent may read only when the call brings the brief's text.
 * - A call that makes a launch can't know its ID, so an ID that belongs to no launch means this one.
 * - Without a schema version a sent spine replaces the stored one. A private source stays in one of the
 *   lists while a claim is taken from it whose text the call doesn't bring.
 */
export function settleSentSources(sent: SentLaunch, launchId: string, existing: LaunchRow | null): SettledSources {
  const settled: SettledSources = { metadata: sent.metadata, isBriefLeft: false, keptForClaims: [] };
  if (!isObject(sent.metadata?.writing)) return settled;
  const writing = sent.metadata.writing;
  const spine = isObject(writing.spine) ? writing.spine : null;
  const stored = object(object(existing?.metadata).writing);
  const storedSpine = object(stored.spine);
  const replaces = writing.schemaVersion !== 1 && stored.schemaVersion !== 1;
  const brief = existing ? briefSensitivity(asJudged(existing)) : null;
  const isBriefHidden = brief?.level === "private" && brief.contextApproval !== true;
  const claims = entries(spine && (replaces || Array.isArray(spine.claims)) ? spine.claims : storedSpine.claims);
  const isSent = Array.isArray(spine?.claims);
  const claimed = new Set(claims.filter((claim) => !isSent || typeof claim.text !== "string").map((claim) => claim.sourceId));

  const settleEntry = (value: unknown, storedList: unknown): unknown => {
    if (!isObject(value) || value.kind !== "brief" || typeof value.launchId !== "string") return value;
    const isKnown = value.launchId === launchId || isLaunch(value.launchId)
      || entries(storedList).some((source) => source.id === value.id && source.launchId === value.launchId);
    const source: Entry = isKnown ? value : { ...value, launchId };
    if (!isOwnBrief(source, launchId) || !isBriefHidden || typeof sent.brief === "string" || isPrivateEntry(source)) return source;
    settled.isBriefLeft = true;
    return { ...source, sensitivity: { ...object(source.sensitivity), level: "private", reason: "user_marked" } };
  };
  const settleList = (list: unknown[], storedList: unknown, otherList: unknown): unknown[] => {
    const next = list.map((value) => settleEntry(value, storedList));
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
