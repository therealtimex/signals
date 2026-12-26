import { z } from "zod";
import { AgentToolError } from "@/lib/agent-tools/types";
import type { EvidenceSpine } from "@/lib/writing/contracts";
import { isHiddenSource, storedSourceSensitivity } from "@/lib/writing/source-sensitivity";
import { REPOST_SURFACE } from "@/lib/writing/surfaces";

/**
 * The post that a LinkedIn repost with own words repeats (#563). It is part of what the person
 * approves: the audit hash covers it, and the approved item carries the same record.
 */
export type RepostOf = {
  sourceId: string;
  /** The post's own address on LinkedIn, without what a copied link adds to it. */
  url: string;
  /** As the agent read it on the page. */
  author: string;
  /** The post's first words as the agent read them; empty for a post without a text. */
  opening: string;
  /** Its source was private when the draft was stored. The server alone sets it, and no answer to an agent has it. */
  wasPrivate?: true;
};

export const REPOST_OPENING_LIMIT = 200;
const PATH = ["metadata", "writing", "repostOf"];

type Entry = Record<string, unknown>;

const oneLine = z.string().transform((value) => value.replace(/\s+/g, " ").trim());
const repostInputSchema = z.object({
  sourceId: z.string().min(1),
  url: z.string().min(1).optional(),
  author: oneLine.pipe(z.string().min(1).max(200)),
  opening: oneLine.pipe(z.string().max(REPOST_OPENING_LIMIT)),
}).strict();
const repostSchema = z.object({
  sourceId: z.string().min(1), url: z.string().min(1), author: z.string().min(1), opening: z.string(),
  wasPrivate: z.literal(true).optional(),
}).strict();

function object(value: unknown): Entry {
  if (typeof value === "string") {
    try { return object(JSON.parse(value)); } catch { return {}; }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Entry : {};
}

function parseUrl(value: unknown): URL | null {
  try { return new URL(String(value)); } catch { return null; }
}

/**
 * The address of one LinkedIn post, or null. It takes the two forms that LinkedIn gives out and makes
 * the address again from the post's number, so nothing else in a copied link stays. Nothing is opened
 * to find out more: a short link stays unknown.
 */
export function linkedInPostAddress(value: unknown): string | null {
  const url = parseUrl(value);
  if (!url || !/^https?:$/.test(url.protocol)) return null;
  if (!/(?:^|\.)linkedin\.com$/.test(url.hostname)) return null;
  let path: string;
  try { path = decodeURIComponent(url.pathname); } catch { return null; }
  const feed = /^\/feed\/update\/urn:li:(activity|share|ugcPost):(\d+)\/?$/i.exec(path);
  // A post's words can hold an older address: the last one counts.
  const match = feed ?? (/^\/posts\/[^/]+\/?$/.test(path)
    ? [...path.matchAll(/[-_](activity|share|ugcPost)-(\d{15,})(?=[-/]|$)/gi)].at(-1)
    : null);
  if (!match) return null;
  const kind = match[1].toLowerCase() === "ugcpost" ? "ugcPost" : match[1].toLowerCase();
  return `https://www.linkedin.com/feed/update/urn:li:${kind}:${match[2]}/`;
}

function refuse(message: string, reason: string, path: string[] = PATH): never {
  throw new AgentToolError("VALIDATION_ERROR", message, { reason, path });
}

function whatIsWrong(issue: z.ZodIssue): string {
  if (issue.code === "unrecognized_keys") return `repostOf has fields that don't belong there: ${issue.keys.join(", ")}`;
  if (issue.path.length === 0) return "repostOf is missing or isn't an object";
  const field = `repostOf.${issue.path.join(".")}`;
  if (issue.code === "too_big") return `${field} has more than ${issue.maximum} characters`;
  return `${field} must be a text${issue.path[0] === "opening" ? "" : " that isn't empty"}`;
}

/** A launch keeps its sources in two lists, and an agent can change one of them alone. */
function copiesOf(sourceId: string, launchMetadata: unknown): Entry[] {
  const writing = object(object(launchMetadata).writing);
  return [object(writing.spine).sources, writing.sources]
    .flatMap((list) => Array.isArray(list) ? list.map(object) : [])
    .filter((source) => source.id === sourceId);
}

/** Checks the reposted post of a draft against the launch's sources, and returns what is stored. */
export function resolveRepostOf(
  writing: { repostOf?: unknown; units: { texts: string[] }; media?: { assetIds: string[] }; lineage: { sourceIds: string[] } },
  sources: EvidenceSpine["sources"],
  launch: { scope: string; metadata: unknown },
): RepostOf {
  if (!writing.units.texts[0]?.trim()) {
    refuse("A LinkedIn repost without your own words isn't supported: write the text that stands above the reposted post", "repost_text_required", ["metadata", "writing", "units", "texts"]);
  }
  if (writing.media?.assetIds.length) {
    refuse("A LinkedIn repost shows the reposted post, so it can't have images or videos of its own", "repost_media_unsupported", ["metadata", "writing", "media"]);
  }
  const parsed = repostInputSchema.safeParse(writing.repostOf);
  if (!parsed.success) {
    refuse(
      writing.repostOf === null
        ? "repostOf is needed. When it was read as null, its source is usually private: the person has to approve that source before an agent can read it (approve_launch_evidence). If the source is public by now, read the post again and send a new repostOf"
        : `${whatIsWrong(parsed.error.issues[0])}. A LinkedIn repost needs repostOf with sourceId, author and opening: the post's first words as the page shows them, at most ${REPOST_OPENING_LIMIT} characters, empty only when the post has no text`,
      "repost_source_required",
    );
  }
  const { sourceId, url: sentUrl, author, opening } = parsed.data;
  const source = sources.find((entry) => entry.id === sourceId);
  if (!source) refuse("repostOf names a source that the launch doesn't have", "repost_source_unknown", [...PATH, "sourceId"]);
  const url = source.kind === "url" ? linkedInPostAddress(source.url) : null;
  if (!url) {
    refuse(
      source.kind === "url" && parseUrl(source.url)?.hostname === "lnkd.in"
        ? "Signals doesn't open short links (lnkd.in). Store the address of the post itself as the source: open the post on LinkedIn and copy its link"
        : "The source must have the address of a LinkedIn post: https://www.linkedin.com/feed/update/urn:li:activity:… or https://www.linkedin.com/posts/…-activity-…",
      "repost_source_invalid", [...PATH, "sourceId"],
    );
  }
  if (!writing.lineage.sourceIds.includes(sourceId)) {
    refuse("The reposted post must be one of the draft's own sources (lineage.sourceIds)", "repost_source_not_in_lineage", ["metadata", "writing", "lineage", "sourceIds"]);
  }
  if (sentUrl !== undefined && linkedInPostAddress(sentUrl) !== url) {
    refuse("repostOf.url is another post than its source", "repost_source_mismatch", [...PATH, "url"]);
  }
  const isPrivate = copiesOf(sourceId, launch.metadata).some((copy) => storedSourceSensitivity(copy, launch.scope).level === "private");
  return { sourceId, url, author, opening, ...(isPrivate ? { wasPrivate: true as const } : {}) };
}

/** The reposted post of a stored draft or approved item. Other surfaces have none. */
export function readRepostOf(writing: unknown): RepostOf | null {
  const entry = object(writing);
  if (entry.surface !== REPOST_SURFACE) return null;
  const parsed = repostSchema.safeParse(entry.repostOf);
  return parsed.success ? parsed.data : null;
}

/**
 * Whether an agent may read it. It says who wrote what, so it follows its source, and goes with it. When
 * the source was private as the draft was stored, agents read it once the person has approved that source.
 * An approval stands only on the copies that are private.
 */
function isHiddenRepost(repostOf: RepostOf, launch: { scope: string; metadata: unknown } | null | undefined): boolean {
  if (!launch) return true;
  const sources = copiesOf(repostOf.sourceId, launch.metadata);
  return sources.length === 0
    || sources.some((source) => linkedInPostAddress(source.url) !== repostOf.url || isHiddenSource(source, launch.scope))
    || (repostOf.wasPrivate === true
      && !sources.some((source) => storedSourceSensitivity(source, launch.scope).contextApproval === true));
}

/** What an agent reads of the reposted post; nothing for a draft of another surface. */
export function repostForAgent(
  writing: unknown,
  launch: { scope: string; metadata: unknown } | null | undefined,
): { repostOf?: RepostOf | null; repostOfRedacted?: true } {
  if (object(writing).surface !== REPOST_SURFACE) return {};
  const repostOf = readRepostOf(writing);
  if (!repostOf || isHiddenRepost(repostOf, launch)) return { repostOf: null, repostOfRedacted: true };
  const { wasPrivate: _wasPrivate, ...view } = repostOf;
  return { repostOf: view };
}
