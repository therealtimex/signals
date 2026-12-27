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

export function briefSensitivity(launch: Pick<Launch, "id" | "scope" | "metadata">): Sensitivity {
  const stored = entries(object(object(launch.metadata).writing).sources)
    .find((source) => source.kind === "brief" && source.launchId === launch.id);
  if (stored) return effectiveSourceSensitivity({ stored, launchScope: launch.scope });
  return launch.scope === "local_only"
    ? { level: "private", reason: "launch_local_only" }
    : { level: "public", reason: "public_default" };
}

/**
 * Everything of a launch that can be private, each with the hash of its text, so that another text under
 * the same ID is another entry. What can't be read is an entry of its own: a judgement made before doesn't
 * match it, a new one does.
 */
function launchEntries(launch: JudgedLaunch): Array<{ key: string; isPrivate: boolean }> {
  const writing = object(object(launch.metadata).writing);
  const sources = [...entries(writing.sources), ...entries(object(writing.spine).sources)];
  const privateItems = listPrivateLaunchItemIds(sources.flatMap((source) =>
    source.kind === "content_item" && typeof source.contentItemId === "string" ? [source.contentItemId] : []));
  return [
    { key: `launch:${sha256Canonical(launch.name)}`, isPrivate: launch.scope === "local_only" },
    ...(launch.brief?.trim()
      ? [{ key: `brief:${sha256Canonical(launch.brief)}`, isPrivate: briefSensitivity(launch).level === "private" }]
      : []),
    ...launchNicheIds(launch).flatMap((id) => {
      const niche = getNicheById(id);
      return niche
        ? [{ key: `niche:${id}:${sha256Canonical([niche.name, niche.description])}`, isPrivate: niche.scope === "local_only" }]
        : [];
    }),
    ...sources.map((source) => ({
      key: `source:${String(source.id)}:${sourceBindingHash(source) ?? "unreadable"}`,
      // An approval opens a source, but the reason can still outlive it.
      isPrivate: storedSourceSensitivity(source, launch.scope).level === "private"
        || (source.kind === "content_item" && privateItems.has(String(source.contentItemId))),
    })),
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

/** Whether all that was private for a stored judgement is still there unchanged. Without a record: no. */
export function readPrivateEntriesCheck(launch: JudgedLaunch): (judgement: unknown) => boolean {
  const there = new Set(launchEntries(launch).map((entry) => entry.key));
  return (judgement) => {
    const record = object(judgement)[PRIVATE_THEN];
    return Array.isArray(record) && record.every((key) => typeof key === "string" && there.has(key));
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
