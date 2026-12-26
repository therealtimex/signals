/**
 * What was private in a launch when a judgement of the text was stored (#552).
 *
 * A reason is free text and can quote what its writer had read. While `get_writing_context` hides
 * something, it leaves the reasons out. This record covers what is gone later: a private source, niche or
 * brief that was taken off, deleted or replaced leaves nothing to hide in the answer, but a reason can
 * still quote it. So the reasons come back only while each entry of the record is there unchanged, or with
 * a new judgement.
 *
 * The server alone writes the record, into the stored judgement. It is in no answer.
 */
import { getNicheById } from "@/lib/db/queries/niches";
import { listPrivateLaunchItemIds } from "@/lib/db/queries/private-entries";
import type { Launch } from "@/lib/db/types";
import { sourceBindingHash } from "@/lib/writing/evidence-approval";
import { canonicalJson, sha256Canonical } from "@/lib/writing/hash";
import { effectiveSourceSensitivity, storedSourceSensitivity, type Sensitivity } from "@/lib/writing/source-sensitivity";

type Entry = Record<string, unknown>;
type JudgedLaunch = Pick<Launch, "id" | "name" | "brief" | "scope" | "audienceSpec" | "metadata">;

/** Server-owned key inside `metadata.writing.textJudgement`. */
export const PRIVATE_THEN = "privateThen";

function object(value: unknown): Entry {
  if (typeof value === "string") {
    try { return object(JSON.parse(value)); } catch { return {}; }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Entry : {};
}

function entries(value: unknown): Entry[] {
  return Array.isArray(value) ? value.map(object) : [];
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/** The niches that a launch names, in its own audience or in that of its spine. */
export function launchNicheIds(launch: Pick<Launch, "audienceSpec" | "metadata">): string[] {
  const { spine } = object(object(launch.metadata).writing);
  return [...new Set([
    ...strings(object(launch.audienceSpec).nicheIds),
    ...strings(object(object(spine).audience).nicheIds),
  ])];
}

/** Whether a source stands for the launch's own brief. */
export function isOwnBrief(source: Entry, launchId: string): boolean {
  return source.kind === "brief" && source.launchId === launchId;
}

/** The brief's entry can stand in the launch's list and in the spine's: what hides it in one hides it. */
export function briefSensitivity(launch: Pick<Launch, "id" | "scope" | "metadata">): Sensitivity {
  const writing = object(object(launch.metadata).writing);
  const own = [...entries(writing.sources), ...entries(object(writing.spine).sources)]
    .filter((source) => isOwnBrief(source, launch.id))
    .map((stored) => effectiveSourceSensitivity({ stored, launchScope: launch.scope }));
  const isPrivate = own.filter(({ level }) => level === "private");
  if (own.length > 0) return isPrivate.find(({ contextApproval }) => contextApproval !== true) ?? isPrivate[0] ?? own[0];
  return launch.scope === "local_only"
    ? { level: "private", reason: "launch_local_only" }
    : { level: "public", reason: "public_default" };
}

/** IDs, counts and a seed: what is left of an audience is its text. */
const AUDIENCE_WITHOUT_TEXT = new Set(["nicheIds", "contactIds", "orgIds", "sampleSize", "seed"]);

export type LaunchEntry = {
  key: string;
  isPrivate: boolean;
  /** Hidden from every agent until the person approves it. */
  needsApproval: boolean;
  /** Hidden from an agent that doesn't pass `includeLocalOnly: true`. */
  needsFlag: boolean;
  /** Set for a source. */
  sourceId?: unknown;
  /** The start of the key, for something that a caller with the flag may read in any wording. */
  anyWording?: string;
  /** The launch's own brief as a source; `brief:` stands for the same text. */
  isOwnBrief?: true;
};

/**
 * Everything of a launch that can be private, each with the hash of its text, so that another text under
 * the same ID is another entry. What can't be read is an entry of its own: a judgement made before doesn't
 * match it, a new one does.
 */
export function launchEntries(launch: JudgedLaunch): LaunchEntry[] {
  const writing = object(object(launch.metadata).writing);
  const sources = [...entries(writing.sources), ...entries(object(writing.spine).sources)];
  const privateItems = listPrivateLaunchItemIds(sources.flatMap((source) =>
    source.kind === "content_item" && typeof source.contentItemId === "string" ? [source.contentItemId] : []));
  const isPrivateLaunch = launch.scope === "local_only";
  const withFlag = (start: string, text: unknown, isPrivate: boolean): LaunchEntry =>
    ({ key: `${start}${sha256Canonical(text)}`, anyWording: start, isPrivate, needsApproval: false, needsFlag: isPrivate });
  const audience = Object.fromEntries(Object.entries(object(launch.audienceSpec)).filter(([key]) => !AUDIENCE_WITHOUT_TEXT.has(key)));
  const brief = briefSensitivity(launch);
  return [
    withFlag("launch:", launch.name, isPrivateLaunch),
    ...(Object.keys(audience).length > 0 ? [withFlag("audience:", audience, isPrivateLaunch)] : []),
    ...(launch.brief?.trim()
      ? [{
          key: `brief:${sha256Canonical(launch.brief)}`,
          isPrivate: brief.level === "private",
          needsApproval: brief.level === "private" && brief.contextApproval !== true,
          needsFlag: false,
        }]
      : []),
    ...launchNicheIds(launch).flatMap((id) => {
      const niche = getNicheById(id);
      return niche ? [withFlag(`niche:${id}:`, [niche.name, niche.description], niche.scope === "local_only")] : [];
    }),
    ...sources.map((source): LaunchEntry => {
      const { level, contextApproval } = storedSourceSensitivity(source, launch.scope);
      const isApproved = contextApproval === true;
      const isPrivateItem = source.kind === "content_item" && privateItems.has(String(source.contentItemId));
      return {
        key: `source:${String(source.id)}:${sourceBindingHash(source) ?? "unreadable"}`,
        // An approval opens a source, but a text can still outlive it.
        isPrivate: level === "private" || isPrivateItem,
        needsApproval: level === "private" && !isApproved,
        needsFlag: isPrivateItem && !isPrivateLaunch && !isApproved,
        sourceId: source.id,
        ...(isOwnBrief(source, launch.id) ? { isOwnBrief: true as const } : {}),
      };
    }),
  ];
}

function isEntry(value: unknown): value is Entry {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function withoutRecord(judgement: Entry): Entry {
  const { [PRIVATE_THEN]: _record, ...rest } = judgement;
  return rest;
}

/**
 * The judgement as it is stored. One that the launch already has, sent once more, keeps what was private
 * when it was made: only a new judgement starts anew.
 */
export function recordPrivateEntries(judgement: unknown, launch: JudgedLaunch, stored: unknown[]): unknown {
  if (!isEntry(judgement)) return judgement;
  const sent = withoutRecord(judgement);
  const same = stored.filter((entry): entry is Entry =>
    isEntry(entry) && canonicalJson(withoutRecord(entry)) === canonicalJson(sent));
  if (same.some((entry) => !Array.isArray(entry[PRIVATE_THEN]))) return sent;
  const now = launchEntries(launch).flatMap((entry) => entry.isPrivate ? [entry.key] : []);
  return { ...sent, [PRIVATE_THEN]: [...new Set([...now, ...same.flatMap((entry) => strings(entry[PRIVATE_THEN]))])] };
}

/**
 * Whether something that was private then is still there. It has to be unchanged, with one exception: a
 * caller with the flag may read the launch's name and audience and the niches it names, whatever they say
 * now, so another wording of these hides nothing from it.
 */
export function readEntryCheck(all: LaunchEntry[], includeLocalOnly: boolean): (key: string) => boolean {
  const there = new Set(all.map((entry) => entry.key));
  const starts = includeLocalOnly ? all.flatMap((entry) => entry.anyWording ?? []) : [];
  return (key) => there.has(key) || starts.some((start) => key.startsWith(start));
}

/** Whether all that was private for a stored judgement is still there for this caller. Without a record: no. */
export function readPrivateEntriesCheck(launch: JudgedLaunch, includeLocalOnly: boolean): (judgement: unknown) => boolean {
  const isThere = readEntryCheck(launchEntries(launch), includeLocalOnly);
  return (judgement) => {
    const record = object(judgement)[PRIVATE_THEN];
    return Array.isArray(record) && record.every((key) => typeof key === "string" && isThere(key));
  };
}

function changeJudgement(metadata: Entry, change: (writing: Entry) => Entry): Entry {
  const { writing } = metadata;
  if (!isEntry(writing) || !("textJudgement" in writing)) return metadata;
  return { ...metadata, writing: change(writing) };
}

/** A variant's metadata for the operator's routes and pages: the judgement without the record. */
export function withoutPrivateRecord(metadata: Entry): Entry {
  return changeJudgement(metadata, (writing) => {
    const { textJudgement } = writing;
    return isEntry(textJudgement) ? { ...writing, textJudgement: withoutRecord(textJudgement) } : writing;
  });
}

/** A variant's metadata for an agent: it reads the judgement in `get_writing_context` only. */
export function withoutTextJudgement(metadata: Entry): Entry {
  return changeJudgement(metadata, ({ textJudgement: _judgement, ...writing }) => writing);
}
