/**
 * Which texts of a launch an agent may read (#8).
 *
 * The message core, the audience and the other texts of a spine are free text. They can quote a private
 * source, the brief, a private niche or anything else that their writer had read. So Signals records, when
 * a text is stored, what was private in the launch then, normally except a source or brief that agents
 * couldn't read before and of which the call brings nothing. An agent reads the text while each of these is
 * open to it: approved, shared, or shown by `includeLocalOnly: true`. What was taken off since, or needed an
 * approval and changed, opens nothing; a new text does.
 *
 * A text that comes back as `null` with its mark is the stored one. An agent that can't read the core can
 * store one of its own when the person agrees.
 *
 * Stored texts without a record are judged by what is private now. The REST route returns everything.
 */
import type { Launch } from "@/lib/db/types";
import { EVIDENCE_KEY } from "@/lib/writing/evidence-approval";
import { canonicalJson, sha256Canonical } from "@/lib/writing/hash";
import { launchEntries, readEntryCheck, type LaunchEntry } from "@/lib/writing/text-judgement-record";

type Entry = Record<string, unknown>;
export type LaunchRow = Pick<Launch, "id" | "name" | "brief" | "scope" | "audienceSpec"> & { metadata: unknown };

/** Server-owned key inside `launches.metadata.writing`. It holds hashes and IDs, and is in no answer. */
export const TEXT_RECORD_KEY = "textRecord";

type Rule = { [field: string]: Rule | "no_text" };

/**
 * The parts of a spine that hold free text. In them **every** field is a text, except those that are
 * named here as IDs or choices. So a field that is added later is hidden until somebody decides about it.
 * `selection` has a rule of its own on top: each reason also follows its source (`fact-use.ts`).
 */
export const SPINE_TEXTS: Rule = {
  message: { proofClaimIds: "no_text", selection: "no_text", cta: { intent: "no_text" } },
  audience: { nicheIds: "no_text" },
  extractedBy: { model: "no_text", workflowRunId: "no_text", at: "no_text" },
};

/** The fields of a claim that say nothing of its text; the others are hidden with it. */
export const CLAIM_WITHOUT_TEXT: ReadonlySet<string> = new Set([
  "id", "kind", "sourceId", "verbatimRequired", "sensitivity", "includeInOutput", "outputApproval",
]);

export const SELECTION = "message.selection";

export type StoredText = { id: string; path: string[]; value: unknown };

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

function holdsWords(value: unknown): boolean {
  if (typeof value === "string") return value.trim() !== "";
  if (Array.isArray(value)) return value.some(holdsWords);
  return isObject(value) && Object.values(value).some(holdsWords);
}

function collect(container: Entry, rule: Rule, path: string[]): StoredText[] {
  return Object.entries(container).flatMap(([field, value]): StoredText[] => {
    const inner = rule[field];
    if (inner === "no_text") return [];
    const at = [...path, field];
    if (inner && isObject(value)) return collect(value, inner, at);
    return holdsWords(value) ? [{ id: at.join("."), path: at, value }] : [];
  });
}

/** The free texts of a spine, without the reasons of its selection. */
export function spineTexts(spineValue: unknown): StoredText[] {
  const spine = object(spineValue);
  return collect(Object.fromEntries(Object.keys(SPINE_TEXTS).flatMap((part) => part in spine ? [[part, spine[part]]] : [])), SPINE_TEXTS, []);
}

export function textsOf(launch: LaunchRow): StoredText[] {
  const { spine } = object(object(launch.metadata).writing);
  const { selection } = object(object(spine).message);
  return [
    ...spineTexts(spine),
    ...(holdsWords(selection) ? [{ id: SELECTION, path: SELECTION.split("."), value: selection }] : []),
  ];
}

/** What was private for a stored text, or `null` when no record fits it: an older version may have changed it. */
function recordOf(launch: LaunchRow, text: StoredText): string[] | null {
  const record = object(object(object(object(launch.metadata).writing)[TEXT_RECORD_KEY])[text.id]);
  return record.of === sha256Canonical(text.value) && Array.isArray(record.private) ? record.private.map(String) : null;
}

/** The keys that have to be open for a text, whether they come from its record or from what is private now. */
export function keysOfText(launch: LaunchRow, text: StoredText, all: LaunchEntry[]): string[] {
  return recordOf(launch, text) ?? keysOf(quotable(launch, text.id, all));
}

/** What a text can quote. A reason of the selection follows its own source as long as the spine has it. */
function quotable(launch: LaunchRow, textId: string, all: LaunchEntry[]): LaunchEntry[] {
  const inSpine = new Set(entries(object(object(object(launch.metadata).writing).spine).sources).map((source) => source.id));
  return all.filter((entry) => entry.isPrivate && !entry.isOwnBrief
    && !(textId === SELECTION && entry.sourceId !== undefined && inSpine.has(entry.sourceId)));
}

function keysOf(list: LaunchEntry[]): string[] {
  return [...new Set(list.map((entry) => entry.key))];
}

export function asJudged(launch: LaunchRow) {
  return { ...launch, metadata: typeof launch.metadata === "string" ? launch.metadata : JSON.stringify(launch.metadata ?? {}) };
}

/** The IDs of the texts that `get_writing_context` leaves out, with `message.selection` for all its reasons. */
export function hiddenLaunchTexts(launch: LaunchRow, includeLocalOnly: boolean): Set<string> {
  const texts = textsOf(launch);
  if (launch.scope === "local_only" && !includeLocalOnly) return new Set(texts.map(({ id }) => id));
  if (texts.length === 0) return new Set();
  const all = launchEntries(asJudged(launch));
  const isHidden = (entry: LaunchEntry) => entry.needsApproval || (entry.needsFlag && !includeLocalOnly);
  const isThere = readEntryCheck(all, includeLocalOnly);
  const hidden = new Set(all.flatMap((entry) => isHidden(entry) ? [entry.key] : []));
  return new Set(texts.flatMap((text) => {
    const record = keysOfText(launch, text, all);
    return record.some((key) => !isThere(key) || hidden.has(key)) ? [text.id] : [];
  }));
}

function markOf(field: string): string {
  return `${field}Redacted`;
}

/** The spine without the texts in `hidden`: each is `null`, with a mark next to it. */
export function withoutHiddenTexts(spine: Entry, hidden: ReadonlySet<string>): Entry {
  const view = structuredClone(spine);
  for (const { id, path } of spineTexts(spine)) {
    if (!hidden.has(id)) continue;
    const holder = path.slice(0, -1).reduce((value, field) => value[field] as Entry, view);
    const field = path[path.length - 1];
    holder[field] = null;
    holder[markOf(field)] = true;
  }
  return view;
}

/** A hidden claim without its text and everything else that can hold words of it. */
export function hiddenClaimView(claim: Entry): Entry {
  const view: Entry = { ...claim, text: null, redacted: true };
  for (const [field, value] of Object.entries(claim)) {
    if (field === "text" || CLAIM_WITHOUT_TEXT.has(field) || !holdsWords(value)) continue;
    view[field] = null;
    view[markOf(field)] = true;
  }
  return view;
}

/**
 * What a sent part means when its writer read it in `get_writing_context`: a field that comes as `null`
 * with its mark stands for the stored one. So does one that is still hidden and comes as `null` without
 * the mark, or not at all. The mark itself is never stored, and a field that comes with a value replaces
 * the stored one.
 */
function settle(sent: Entry, stored: Entry, isHidden: (field: string) => boolean): Entry {
  const settled: Entry = Object.fromEntries(Object.entries(stored).filter(([field]) => sent[field] === undefined && isHidden(field)));
  for (const [field, value] of Object.entries(sent)) {
    if (value === true && field.endsWith("Redacted")) continue;
    if (value === null && (sent[markOf(field)] === true || isHidden(field))) {
      if (stored[field] !== undefined) settled[field] = stored[field];
      continue;
    }
    settled[field] = value;
  }
  return settled;
}

export function settleSentTexts(sentSpine: Entry, storedSpine: Entry, hidden: ReadonlySet<string>): Entry {
  const walk = (sent: Entry, stored: Entry, rule: Rule, path: string[]): Entry => {
    // A part that holds a hidden text, such as `message` or `cta`, stays like the text itself.
    const isHidden = (field: string) => {
      const id = [...path, field].join(".");
      return [...hidden].some((text) => text === id || (rule[field] !== "no_text" && text.startsWith(`${id}.`)));
    };
    return Object.fromEntries(Object.entries(settle(sent, stored, isHidden)).map(([field, value]) => {
      const inner = rule[field];
      return [field, inner && inner !== "no_text" && isObject(value) ? walk(value, object(stored[field]), inner, [...path, field]) : value];
    }));
  };
  return walk(sentSpine, storedSpine, SPINE_TEXTS, []);
}

/** A claim as its writer sent it, without the marks of a view and the empty fields that they stand for. */
export function withoutClaimMarks(sent: Entry): Entry {
  return Object.fromEntries(Object.entries(sent).filter(([field, value]) =>
    !(value === true && field.endsWith("Redacted")) && !(value === null && sent[markOf(field)] === true)));
}

/** The same for a claim whose source is hidden. Without its text it is the stored claim, so nothing of it is missing. */
export function settleHiddenClaim(sent: Entry, stored: Entry): Entry {
  const hasText = typeof sent.text === "string";
  const { redacted: _redacted, ...claim } = settle(sent, stored, (field) =>
    !CLAIM_WITHOUT_TEXT.has(field) && (!hasText || sent[field] === null));
  if (hasText) return claim;
  const { text: _text, ...rest } = claim;
  return rest;
}

/** What a call sent, which tells what its writer knew. */
export type SentLaunch = { brief?: string | null; metadata?: Entry };

/** Whether the call sends the text, anew or as it is, or an empty value for it. A `null` or a mark stands for the stored one. */
export function bringsText(sent: SentLaunch, text: StoredText): boolean {
  const { spine } = object(object(sent.metadata).writing);
  const value = text.path.reduce<unknown>((part, field) => object(part)[field], spine);
  if (text.id !== SELECTION) return value !== undefined && value !== null;
  return Array.isArray(value) && value.every((entry) => object(entry).redacted === undefined && typeof object(entry).reason === "string");
}

/** The stored texts that were written while a source or the brief was private: `start` is the start of its key. */
export function textsWrittenWith(launch: LaunchRow, start: string, all = launchEntries(asJudged(launch))): StoredText[] {
  return textsOf(launch).filter((text) => keysOfText(launch, text, all).some((key) => key.startsWith(start)));
}

/** Whether the call brings the source's text, or that of a claim taken from it. */
function bringsSource(sent: SentLaunch, sourceId: unknown): boolean {
  const writing = object(sent.metadata?.writing);
  const spine = object(writing.spine);
  return [...entries(writing.sources), ...entries(spine.sources)].some((source) =>
    source.id === sourceId && ["text", "excerpt", "title", "body"].some((field) => typeof source[field] === "string"))
    || entries(spine.claims).some((claim) => claim.sourceId === sourceId && typeof claim.text === "string");
}

function sharesPart(left: unknown, right: unknown): boolean {
  if (!Array.isArray(left) || !Array.isArray(right)) return false;
  const parts = new Set(left.map(canonicalJson));
  return right.some((part) => parts.has(canonicalJson(part)));
}

/**
 * The metadata to store, with the record of what each text of the launch can quote. A text that stays
 * keeps its record; one from before the record gets what was private before this call. A caller's record
 * never survives.
 */
export function recordLaunchTexts(input: { before: LaunchRow | null; after: LaunchRow; sent: SentLaunch }): Entry {
  const { before, after, sent } = input;
  const metadata = object(after.metadata);
  if (!isObject(metadata.writing)) return metadata;
  const { [TEXT_RECORD_KEY]: _record, ...writing } = metadata.writing;
  const texts = textsOf(after);
  if (texts.length === 0) return { ...metadata, writing };

  const earlier = before ? launchEntries(asJudged(before)) : [];
  const now = launchEntries(asJudged({ ...after, metadata: { ...metadata, writing } }));
  const wasHidden = new Set(earlier.flatMap((entry) => entry.needsApproval ? [entry.key] : []));
  const bringsBrief = typeof sent.brief === "string";
  const isUnread = (entry: LaunchEntry) => wasHidden.has(entry.key)
    && !(entry.sourceId === undefined ? bringsBrief : bringsSource(sent, entry.sourceId));
  const stored = new Map((before ? textsOf(before) : []).map((text) => [text.id, text]));
  // A name or an audience that stood in a shared launch is shared for good, also when it changes later.
  const shared = new Set(earlier.flatMap((entry) => !entry.isPrivate && /^(launch|audience):/.test(entry.key) ? [entry.key] : []));

  // The call that turns a source public brings each text that was written with it, so none waits for it any more.
  const isPublic = (key: string) => {
    const start = key.startsWith("source:") ? key.slice(0, key.lastIndexOf(":") + 1) : key.startsWith("brief:") ? "brief:" : null;
    const same = start === null ? [] : now.filter((entry) => entry.key.startsWith(start));
    return same.length > 0 && same.every((entry) => !entry.isPrivate);
  };

  const record = Object.fromEntries(texts.map((text) => {
    const prior = stored.get(text.id);
    const kept = prior && before
      ? keysOfText(before, prior, earlier).filter((key) => !shared.has(key) && !(bringsText(sent, text) && isPublic(key)))
      : [];
    const isSame = prior !== undefined && canonicalJson(prior.value) === canonicalJson(text.value);
    const keys = isSame ? kept : [
      ...(prior && sharesPart(prior.value, text.value) ? kept : []),
      ...keysOf(quotable({ ...after, metadata }, text.id, now).filter((entry) => !isUnread(entry))),
    ];
    return [text.id, { of: sha256Canonical(text.value), private: [...new Set(keys)] }];
  }));
  return { ...metadata, writing: { ...writing, [TEXT_RECORD_KEY]: record } };
}

/** A launch's metadata for the routes of the operator: without what belongs to the server alone. */
export function withoutServerKeys(metadata: Entry): Entry {
  const { writing } = metadata;
  if (!isObject(writing) || !(EVIDENCE_KEY in writing || TEXT_RECORD_KEY in writing)) return metadata;
  const { [EVIDENCE_KEY]: _key, [TEXT_RECORD_KEY]: _record, ...rest } = writing;
  return { ...metadata, writing: rest };
}
