import { extractPublicSnowballSource } from "@/lib/workflows/snowball-sources/extract";
import type { PublicSourceTransport } from "@/lib/workflows/snowball-sources/public-fetch";
import type {
  PublicSnowballSourceEnvelope,
  ResolvedSnowballSource,
  UnreadableSnowballSource,
} from "@/lib/workflows/snowball-sources/types";
import { resolveSnowballSourceUrl } from "@/lib/workflows/snowball-sources/url";

/** Machine-readable code for an X post that Signals can't read (#756). */
export const X_POST_UNREADABLE_CODE = "x_post_unreadable";

/** X answered, but without the post: since December 2026 visitors get a page titled only "X". */
export const X_POST_NO_TEXT: UnreadableSnowballSource = {
  reason: "no_text",
  message: "X did not show the text of this post to Signals, which reads X without signing in.",
};

/** The read itself failed: X refused, timed out, or the page could not be processed. */
export const X_POST_READ_FAILED: UnreadableSnowballSource = {
  reason: "read_failed",
  message: "Signals could not read this X post.",
};

type SourceIdentity = Pick<ResolvedSnowballSource, "provider" | "kind">;

export function isXPostSource(source: SourceIdentity | null | undefined): boolean {
  return source?.provider === "x" && source.kind === "post";
}

/**
 * Whether a finished read of an X post brought no post text. Links don't count, and neither does a
 * bare date. Every other source returns false: there, a page without facts is still usable.
 */
export function isUnreadableXPost(input: {
  requested: SourceIdentity;
  resolved: SourceIdentity;
  publicSource: Pick<PublicSnowballSourceEnvelope, "facts">;
}): boolean {
  if (!isXPostSource(input.requested) && !isXPostSource(input.resolved)) return false;
  // X sent the visitor to another of its pages, such as the sign-in page. Its text isn't the post.
  if (input.resolved.provider === "x" && input.resolved.kind !== "post") return true;
  return !input.publicSource.facts.some(
    (fact) => fact.label !== "date published" && fact.value.trim() !== "",
  );
}

/**
 * One anonymous read of an X post, made before the Scout proposes it. Returns why the post can't be
 * read, or null when it can. Nothing is stored: the run reads the post again when it starts.
 */
export async function checkXPostReadable(input: {
  url: string;
  transport: PublicSourceTransport;
  timeoutMs: number;
}): Promise<UnreadableSnowballSource | null> {
  const requested = resolveSnowballSourceUrl(input.url);
  if (!requested) return X_POST_READ_FAILED;
  try {
    const response = await input.transport(requested.canonicalUrl, { timeoutMs: input.timeoutMs });
    const extracted = extractPublicSnowballSource({
      source: resolveSnowballSourceUrl(response.url) ?? requested,
      finalUrl: response.url,
      html: response.body,
    });
    return isUnreadableXPost({
      requested,
      resolved: extracted.resolvedSource,
      publicSource: extracted.envelope,
    })
      ? X_POST_NO_TEXT
      : null;
  } catch {
    return X_POST_READ_FAILED;
  }
}
