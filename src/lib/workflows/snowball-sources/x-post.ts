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
 * Titles X gives its own pages: "X", "Log in to X / X", "X. It's what's happening / X". A page with
 * such a title is about X, whatever its description says. In every saved read (#756), the empty
 * pages were titled "X" and none of the pages with post text was. A bare "x.com" is not in the list:
 * the extractor puts the host name there when a page has no title, and then the text decides.
 */
const X_OWN_TITLE =
  /^(?:x|twitter|(?:log ?in|sign ?in|sign ?up)(?: (?:to|for) (?:x|twitter))?|(?:x|twitter)\. it[’']s what[’']s happening|javascript is not available\.?|something went wrong(?:[.,] .*)?|page not found)$/i;

/** Descriptions and headings X puts on any of its pages. They say nothing about the post. */
const X_OWN_TEXT =
  /^(?:the everything app|from breaking news and entertainment to sports and politics, get the full story\b.*|(?:x|twitter)\. it[’']s what[’']s happening|(?:don[’']t miss )?what[’']s happening|see what[’']s happening in the world right now|happening now|join (?:x )?today|new to (?:x|twitter)\?|trending now|(?:x|twitter)(?:\.com)?|(?:log ?in|sign ?in|sign ?up)(?: (?:to|for) (?:x|twitter))?|javascript is not available|something went wrong(?:[.,] (?:try|but don[’']t fret)\b.*)?)$/i;

function isXOwnTitle(title: string): boolean {
  return X_OWN_TITLE.test(title.trim().replace(/\s*\/\s*(?:x|twitter)$/i, ""));
}

/**
 * Whether a finished read of an X post brought no post text. Links, a bare date and X's own texts
 * don't count. Every other source returns false: there, a page without facts is still usable.
 */
export function isUnreadableXPost(input: {
  requested: SourceIdentity;
  resolved: SourceIdentity;
  publicSource: Pick<PublicSnowballSourceEnvelope, "title" | "facts">;
}): boolean {
  if (!isXPostSource(input.requested) && !isXPostSource(input.resolved)) return false;
  // X sent the visitor to another of its pages, such as the sign-in page. Its text isn't the post.
  if (input.resolved.provider === "x" && input.resolved.kind !== "post") return true;
  // From here on the page is X's own, or a page of another site that the link led to.
  const fromX = input.resolved.provider === "x";
  if (fromX && isXOwnTitle(input.publicSource.title)) return true;
  return !input.publicSource.facts.some((fact) => {
    const value = fact.value.trim().replace(/[.!]+$/, "");
    return fact.label !== "date published" && value !== "" && !(fromX && X_OWN_TEXT.test(value));
  });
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
