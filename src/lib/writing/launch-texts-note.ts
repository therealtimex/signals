/** What `upsert_launch` says about the texts and private things of a launch (#8): names and IDs, never a text. */
import { canonicalJson } from "@/lib/writing/hash";
import {
  asJudged, hiddenLaunchTexts, keysOfText, SELECTION, type LaunchRow, type SentLaunch, type StoredText, textsOf, textsWrittenWith,
} from "@/lib/writing/launch-texts";
import { type SettledSources, settleSentSources } from "@/lib/writing/sent-sources";
import { isHiddenSource, storedSourceSensitivity } from "@/lib/writing/source-sensitivity";
import { briefSensitivity, isOwnBrief, launchEntries, readEntryCheck } from "@/lib/writing/text-judgement-record";

type Entry = Record<string, unknown>;

export type LaunchTextsNote = {
  /** Texts that this caller can't read now. */
  hidden?: string[];
  /** Sources that the person can approve to open them. */
  waitingForApproval?: string[];
  /** Texts that were hidden from this caller and that the call replaced or took out. */
  replaced?: string[];
  /** Hidden texts that the call left out and that stay, in a launch without a schema version. */
  stayed?: string[];
};

function object(value: unknown): Entry {
  if (typeof value === "string") {
    try { return object(JSON.parse(value)); } catch { return {}; }
  }
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Entry : {};
}

function valueAt(container: unknown, path: string[]): unknown {
  return path.reduce<unknown>((value, field) => object(value)[field], container);
}

function isBriefHidden(launch: LaunchRow, includeLocalOnly: boolean): boolean {
  if (!launch.brief?.trim()) return false;
  const { level, contextApproval } = briefSensitivity(asJudged(launch));
  return (level === "private" && contextApproval !== true) || (launch.scope === "local_only" && !includeLocalOnly);
}

function storedSources(launch: LaunchRow): Entry[] {
  const writing = object(object(launch.metadata).writing);
  return [writing.sources, object(writing.spine).sources].flatMap((list) => Array.isArray(list) ? list.map(object) : []);
}

/** What the call names public in one of the lists, and what is hidden in one of them after it. */
function readStillPrivate(after: LaunchRow, sent: SentLaunch): Entry[] {
  const named = new Set(storedSources({ ...after, metadata: sent.metadata })
    .flatMap((source) => object(source.sensitivity).level === "public" ? [source.id] : []));
  return storedSources(after).filter((source) => named.has(source.id) && isHiddenSource(source, after.scope));
}

/** An email, an inbound item and every source of a private launch are private, whatever a call says. */
function canBePublic(source: Entry, scope: string): boolean {
  return storedSourceSensitivity({ ...source, sensitivity: { level: "public" } }, scope).level === "public";
}

/** The texts that such a call has to bring as well. */
function sayWrittenWith(after: LaunchRow, starts: string[]): string[] {
  const all = launchEntries(asJudged(after));
  const ids = [...new Set(starts.flatMap((start) => textsWrittenWith(after, start, all).map(({ id }) => id)))];
  return ids.length === 0 ? [] : [`These texts were written while that was private: ${ids.join(", ")}. The same call has to send each of them, or, except for the core, an empty text or list in its place. If you can't read them, write them anew when the person agrees, or ask the person for the approval, which normally opens them, too.`];
}

function idsOf(sources: Entry[]): string {
  return [...new Set(sources.map(({ id }) => String(id)))].join(", ");
}

/** What a call finds. It is read before the write, because an approval of the brief holds only for the brief that is there. */
export type LaunchBefore = {
  launch: LaunchRow;
  /** Texts hidden from this caller, and from a caller without the flag. */
  hidden: Set<string>;
  hiddenFromAll: Set<string>;
  isBriefHidden: boolean;
  settled: SettledSources;
};

export function readLaunchBefore(launch: LaunchRow, sent: SentLaunch, includeLocalOnly: boolean): LaunchBefore {
  return {
    launch,
    hidden: hiddenLaunchTexts(launch, includeLocalOnly),
    hiddenFromAll: hiddenLaunchTexts(launch, false),
    isBriefHidden: isBriefHidden(launch, includeLocalOnly),
    settled: settleSentSources(sent, launch.id, launch),
  };
}

/** What the call replaced although its caller couldn't read it. Whether the new text is the same isn't said. */
function readReplaced(before: LaunchBefore, after: LaunchRow, sent: SentLaunch): string[] {
  const { spine } = object(object(sent.metadata).writing);
  const left = new Map(textsOf(after).map((text) => [text.id, canonicalJson(text.value)]));
  const isReplaced = (text: StoredText) => !left.has(text.id) || (text.id === SELECTION
    ? left.get(text.id) !== canonicalJson(text.value)
    : (valueAt(spine, text.path) ?? null) !== null);
  return [
    ...textsOf(before.launch).flatMap((text) => before.hidden.has(text.id) && isReplaced(text) ? [text.id] : []),
    ...(sent.brief !== undefined && before.isBriefHidden ? ["brief"] : []),
  ];
}

/** Hidden texts that the call left out. Without a schema version a spine is stored as it is sent, except for these. */
function readStayed(before: LaunchBefore, after: LaunchRow, sent: SentLaunch): string[] {
  const { spine, schemaVersion } = object(object(sent.metadata).writing);
  if (spine === undefined || schemaVersion === 1 || object(object(before.launch.metadata).writing).schemaVersion === 1) return [];
  const left = new Set(textsOf(after).map(({ id }) => id));
  return textsOf(before.launch).flatMap(({ id, path }) => before.hiddenFromAll.has(id) && left.has(id) && valueAt(spine, path) === undefined ? [id] : []);
}

export function describeLaunchTexts(input: {
  before: LaunchBefore | null;
  after: LaunchRow;
  sent: SentLaunch;
  includeLocalOnly: boolean;
}): { texts: LaunchTextsNote | null; sentences: string[] } {
  const { before, after, sent, includeLocalOnly } = input;
  const texts: LaunchTextsNote = {};
  const sentences: string[] = [];
  const all = launchEntries(asJudged(after));
  const ownBriefs = all.filter((entry) => entry.isOwnBrief);
  // Each private entry of the brief hides it, so all of them have to be opened.
  const closedBriefs = ownBriefs.filter((entry) => entry.needsApproval);
  const briefIds = [...new Set((closedBriefs.length > 0 ? closedBriefs : ownBriefs.slice(0, 1)).map((entry) => String(entry.sourceId)))];
  const briefId = briefIds.length > 0 ? briefIds.join(", ") : undefined;

  if (before) {
    const replaced = readReplaced(before, after, sent);
    if (replaced.length > 0) {
      texts.replaced = replaced;
      sentences.push(`This call replaced texts that were hidden from you: ${replaced.join(", ")}. The earlier texts are gone.`);
    }
    const stayed = readStayed(before, after, sent);
    if (stayed.length > 0) {
      texts.stayed = stayed;
      sentences.push(`The call left out texts that agents can't read, and they stay: ${stayed.join(", ")}. An empty text or list in their place removes them.`);
    }
    const { isBriefLeft, keptForClaims, heldPrivate } = before.settled;
    const stillPrivate = readStillPrivate(after, sent);
    const isBriefHeld = briefId !== undefined && isBriefHidden(after, true)
      && (isBriefLeft || [...stillPrivate.map(({ id }) => id), ...heldPrivate].some((id) => ownBriefs.some((entry) => entry.sourceId === id)));
    if (isBriefHeld) {
      sentences.push(`The brief stays private as ${briefId}. Agents read it when the person approves ${briefId}${after.scope === "local_only" ? "." : ", or when a call sends the brief's text together with this entry, level public in each list that has it, and claims in which each one taken from it has its text or is left out."}`);
      if (after.scope !== "local_only") sentences.push(...sayWrittenWith(after, ["brief:", ...briefIds.map((id) => `source:${id}:`)]));
    }
    const heldIds = new Set(heldPrivate);
    const held = [...stillPrivate, ...storedSources(after).filter(({ id }) => heldIds.has(String(id)))]
      .filter((source) => !(isBriefHeld && isOwnBrief(source, after.id)));
    const byLevel = idsOf(held.filter((source) => canBePublic(source, after.scope)));
    const byApproval = idsOf(held.filter((source) => !canBePublic(source, after.scope)));
    if (byLevel) {
      sentences.push(`These sources stay private: ${byLevel}. Agents read them when the person approves them, or when a call sends them with level public in each list that has them, the text of a page or note, and claims in which each one taken from them has its text or is left out.`);
      sentences.push(...sayWrittenWith(after, byLevel.split(", ").map((id) => `source:${id}:`)));
    }
    if (byApproval) sentences.push(`These sources stay private: ${byApproval}. Agents read them when the person approves them.`);
    if (keptForClaims.length > 0) {
      sentences.push(`These private sources stay, because claims are taken from them: ${keptForClaims.join(", ")}.`);
    }
  }

  const hidden = after.scope === "local_only" && !includeLocalOnly ? new Set<string>() : hiddenLaunchTexts(after, includeLocalOnly);
  const wasHidden = before?.hidden ?? new Set<string>();
  const existed = new Set((before ? textsOf(before.launch) : []).map(({ id }) => id));
  const lost = [...hidden].filter((id) => existed.has(id) && !wasHidden.has(id));
  if (hidden.size > 0 && (lost.length > 0 || object(sent.metadata).writing !== undefined || sent.brief !== undefined)) {
    texts.hidden = [...hidden];
    const keys = new Set(textsOf(after).flatMap((text) => hidden.has(text.id) ? keysOfText(after, text, all) : []));
    const closed = all.filter((entry) => entry.needsApproval && keys.has(entry.key));
    const waiting = [...new Set(closed.flatMap((entry) => entry.sourceId === undefined ? briefIds : String(entry.sourceId)))];
    sentences.push(`Agents don't see these texts in get_writing_context: ${[...hidden].join(", ")}. They can quote something private. A draft doesn't need them.`);
    if (lost.length > 0) sentences.push(`Before this call you could read ${lost.join(", ")}.`);
    if (waiting.length > 0) {
      texts.waitingForApproval = waiting;
      sentences.push(`They wait for the person's approval of ${waiting.join(", ")}. When the person has approved, record it with approve_launch_evidence.`);
    }
    if (briefId === undefined && closed.some((entry) => entry.sourceId === undefined)) {
      sentences.push("The private brief has no entry in sources. Add one of kind brief with this launch's ID, so that the person can approve it.");
    }
    if (![...keys].every(readEntryCheck(all, includeLocalOnly))) {
      sentences.push("Something private from the time they were written is gone or changed, so they normally stay hidden until they are written anew.");
    }
    if (!includeLocalOnly && all.some((entry) => entry.needsFlag && keys.has(entry.key))) {
      sentences.push("Some of it is shown with includeLocalOnly: true, for work on this launch.");
    }
  }
  return { texts: Object.keys(texts).length > 0 ? texts : null, sentences };
}
