/** What `upsert_launch` says about the texts and private things of a launch (#8): names and IDs, never a text. */
import { canonicalJson } from "@/lib/writing/hash";
import {
  asJudged, hiddenLaunchTexts, keysOfText, SELECTION, type LaunchRow, type SentLaunch, type StoredText, textsOf,
} from "@/lib/writing/launch-texts";
import { settleSentSources } from "@/lib/writing/sent-sources";
import { briefSensitivity, launchEntries, readEntryCheck } from "@/lib/writing/text-judgement-record";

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

/** What the call replaced although its caller couldn't read it. Whether the new text is the same isn't said. */
function readReplaced(before: LaunchRow, after: LaunchRow, sent: SentLaunch, includeLocalOnly: boolean): string[] {
  const { spine } = object(object(sent.metadata).writing);
  const hidden = hiddenLaunchTexts(before, includeLocalOnly);
  const left = new Map(textsOf(after).map((text) => [text.id, canonicalJson(text.value)]));
  const isReplaced = (text: StoredText) => !left.has(text.id) || (text.id === SELECTION
    ? left.get(text.id) !== canonicalJson(text.value)
    : (valueAt(spine, text.path) ?? null) !== null);
  return [
    ...textsOf(before).filter((text) => hidden.has(text.id) && isReplaced(text)).map(({ id }) => id),
    ...(sent.brief !== undefined && isBriefHidden(before, includeLocalOnly) ? ["brief"] : []),
  ];
}

/** Hidden texts that the call left out. Without a schema version a spine is stored as it is sent, except for these. */
function readStayed(before: LaunchRow, after: LaunchRow, sent: SentLaunch): string[] {
  const { spine, schemaVersion } = object(object(sent.metadata).writing);
  if (spine === undefined || schemaVersion === 1 || object(object(before.metadata).writing).schemaVersion === 1) return [];
  const hidden = hiddenLaunchTexts(before, false);
  const left = new Set(textsOf(after).map(({ id }) => id));
  return textsOf(before).filter(({ id, path }) => hidden.has(id) && left.has(id) && valueAt(spine, path) === undefined).map(({ id }) => id);
}

export function describeLaunchTexts(input: {
  before: LaunchRow | null;
  after: LaunchRow;
  sent: SentLaunch;
  includeLocalOnly: boolean;
}): { texts: LaunchTextsNote | null; sentences: string[] } {
  const { before, after, sent, includeLocalOnly } = input;
  const texts: LaunchTextsNote = {};
  const sentences: string[] = [];
  const all = launchEntries(asJudged(after));
  const ownBriefs = all.filter((entry) => entry.isOwnBrief);
  const briefId = [...ownBriefs.filter((entry) => entry.needsApproval), ...ownBriefs].map((entry) => String(entry.sourceId))[0];

  if (before) {
    const replaced = readReplaced(before, after, sent, includeLocalOnly);
    if (replaced.length > 0) {
      texts.replaced = replaced;
      sentences.push(`This call replaced texts that were hidden from you: ${replaced.join(", ")}. The earlier texts are gone.`);
    }
    const stayed = readStayed(before, after, sent);
    if (stayed.length > 0) {
      texts.stayed = stayed;
      sentences.push(`The call left out texts that agents can't read, and they stay: ${stayed.join(", ")}. An empty text or list in their place removes them.`);
    }
    const { isBriefLeft, keptForClaims } = settleSentSources(sent, before.id, before);
    if (isBriefLeft && briefId) {
      sentences.push(`The brief stays private as ${briefId}. Agents read it when the person approves ${briefId}, or when a call sends the brief's text together with this entry and level public.`);
    }
    if (keptForClaims.length > 0) {
      sentences.push(`These private sources stay, because claims are taken from them: ${keptForClaims.join(", ")}.`);
    }
  }

  const hidden = after.scope === "local_only" && !includeLocalOnly ? new Set<string>() : hiddenLaunchTexts(after, includeLocalOnly);
  const wasHidden = before ? hiddenLaunchTexts(before, includeLocalOnly) : new Set<string>();
  const existed = new Set((before ? textsOf(before) : []).map(({ id }) => id));
  const lost = [...hidden].filter((id) => existed.has(id) && !wasHidden.has(id));
  if (hidden.size > 0 && (lost.length > 0 || object(sent.metadata).writing !== undefined || sent.brief !== undefined)) {
    texts.hidden = [...hidden];
    const keys = new Set(textsOf(after).filter(({ id }) => hidden.has(id)).flatMap((text) => keysOfText(after, text, all)));
    const closed = all.filter((entry) => entry.needsApproval && keys.has(entry.key));
    const waiting = [...new Set(closed.flatMap((entry) => entry.sourceId === undefined ? briefId ?? [] : String(entry.sourceId)))];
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
