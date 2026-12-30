import type { XLinkEntity, XMedia, XTweet } from "@/lib/platforms/x/client";

/** "right" and "not_right" are things X showed; everything else is "not_checked". */
export type CheckState = "right" | "not_right" | "not_checked";

export interface CheckFinding {
  state: CheckState;
  detail: string;
}

export interface PostLink {
  /** The address in the post. */
  url: string;
  /** Where X says it ends after redirects, when that is another address. */
  endsAt?: string;
}

/** What Signals sent. Without it there is nothing to compare a post with. */
export interface SentPost {
  text: string;
  /** MIME type of each attached file; null when Signals no longer has the file. */
  mediaTypes: (string | null)[];
  /** The files belong to a whole thread. Nothing says which of them the first post has. */
  isThread?: boolean;
  /** For a quote post: the ID of the quoted post, whose link X can add to the text. */
  quotedPostId?: string | null;
}

export interface PostComparison {
  text: CheckFinding;
  media: CheckFinding;
  links: CheckFinding;
  linkTargets: PostLink[];
}

const NOT_SENT_HERE = "Signals has no copy of this post as it was sent.";

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** X has two names for its own site and can return either. */
const siteOf = (url: URL) => url.host.replace(/^(?:(?:www|mobile)\.)?(?:x|twitter)\.com$/, "x.com");

/** Accented letters in an address, written one way: X can return them escaped or in two parts. */
const evenLetters = (part: string) =>
  part
    .replace(/(?:%[89a-f][\da-f])+/gi, (escaped) => {
      try {
        return decodeURIComponent(escaped);
      } catch {
        return escaped;
      }
    })
    .normalize("NFC");

/** Whether X's address is the one in the text. X adds http:// to an address written without it. */
function isSameLink(written: string, expanded: string): boolean {
  const hasScheme = /^https?:\/\//i.test(written);
  const a = parseUrl(hasScheme ? written : `http://${written}`);
  const b = parseUrl(expanded);
  if (!a || !b || (hasScheme && a.protocol !== b.protocol)) return false;
  return (
    siteOf(a) === siteOf(b) &&
    evenLetters(a.pathname + a.search + a.hash) === evenLetters(b.pathname + b.search + b.hash)
  );
}

/**
 * Whether the last character belongs to the sentence. "example.com/a?" is the same address as
 * "example.com/a", but X keeps the "?" in the text and not in the link.
 */
function endsWithMark(written: string, expanded: string): boolean {
  const last = written.slice(-1);
  return last !== "/" && !expanded.endsWith(last) && isSameLink(written.slice(0, -1), expanded);
}

/** How many more characters than the whole address a written link can have, "http://" included. */
const LINK_ALLOWANCE = 40;

/** The link as it is written at this position of the text, or null when it isn't there. */
function linkWrittenAt(text: string, position: number, expanded: string): string | null {
  // A text without spaces is one long word: only the part a link can fill is worth trying.
  const longest = Math.max(expanded.length, parseUrl(expanded)?.href.length ?? 0) + LINK_ALLOWANCE;
  const word = /^\S+/.exec(text.slice(position, position + longest))?.[0] ?? "";
  // A sentence can end right after the link, so a shorter part of the word can be the link.
  for (let end = word.length; end > 0; end--) {
    const written = word.slice(0, end);
    if (isSameLink(written, expanded) && !endsWithMark(written, expanded)) return written;
  }
  return null;
}

/** The link as it is written anywhere in the text. */
function linkWrittenIn(text: string, expanded: string): string | null {
  // Other characters can stand right before a link: a bracket, or text in a language without spaces.
  const starts = [
    ...[...text.matchAll(/https?:\/\//gi)].map((match) => match.index),
    ...[...text.matchAll(/(?<!\S)[^\p{L}\p{N}\s]*(?=[\p{L}\p{N}])/gu)].map(
      (match) => match.index + match[0].length
    ),
  ];
  const host = parseUrl(expanded)?.host;
  if (host) {
    const lower = text.toLowerCase();
    for (let at = lower.indexOf(host); at >= 0; at = lower.indexOf(host, at + 1)) starts.push(at);
  }
  for (const start of starts) {
    const written = linkWrittenAt(text, start, expanded);
    if (written) return written;
  }
  return null;
}

const decodeHtml = (text: string) =>
  text.replace(/&(amp|lt|gt);/g, (_, name: "amp" | "lt" | "gt") => ({ amp: "&", lt: "<", gt: ">" })[name]);

/** Same line ends, no spaces before them, and one way to write accented letters. */
const evenLines = (text: string) => text.replace(/\r\n?/g, "\n").replace(/[^\S\n]+(?=\n)/g, "").normalize("NFC");

function statusIdInUrl(url: string | undefined): string | null {
  return /\/status\/(\d+)/.exec(url ?? "")?.[1] ?? null;
}

/** The text X has, and its links without the ones X adds itself for media or a quoted post. */
function readPostText(tweet: XTweet, sent: SentPost | null) {
  const long = typeof tweet.note_tweet?.text === "string" ? tweet.note_tweet : null;
  const raw = long?.text ?? tweet.text;
  const entities = (long ? long.entities?.urls : tweet.entities?.urls) ?? [];
  // A link the author wrote stays, also when it leads to someone's video or to the quoted post.
  const isWritten = (link: XLinkEntity) =>
    !!sent && !!link.expanded_url && !!linkWrittenIn(sent.text, link.expanded_url);
  const leadsToMedia = (link: XLinkEntity) => /\/status\/\d+\/(photo|video)\/\d+/.test(link.expanded_url ?? "");
  const isMediaLink = (link: XLinkEntity) =>
    !!link.media_key || (statusIdInUrl(link.expanded_url) === tweet.id && leadsToMedia(link));
  const isQuoteLink = (link: XLinkEntity) =>
    !!sent?.quotedPostId && statusIdInUrl(link.expanded_url) === sent.quotedPostId;
  // X can add its own link to the quoted post behind the one in the text: only as many stay as were sent.
  let quotesLeft = [...(sent?.text ?? "").matchAll(/\/status\/(\d+)/g)].filter(([, id]) => id === sent?.quotedPostId).length;
  const added = new Set(
    entities.filter((link) => {
      if (!isMediaLink(link) && !isQuoteLink(link)) return false;
      return !isWritten(link) || (isQuoteLink(link) && --quotesLeft < 0);
    })
  );
  const links = entities.filter((link) => !added.has(link));
  // X ends the short form of a long post with a link to the post itself.
  const gap = !long && links.some((link) => statusIdInUrl(link.expanded_url) === tweet.id)
    ? "X sent only the beginning of this long post."
    : links.some((link) => !link.expanded_url)
      ? "X didn't say where a link in the post goes."
      : null;
  // What hangs on a link in the text was not attached by Signals. X's short form can name it alone.
  const all = [...new Set([...entities, ...(tweet.entities?.urls ?? [])])];
  const written = all.filter(isWritten);
  return {
    raw,
    links,
    addedUrls: new Set([...added].map((link) => link.url)),
    gap,
    linkedMedia: new Set(written.map((link) => link.media_key)),
    /** The files X names on its own link to this post's pictures or video: they are attached for sure. */
    ownMedia: new Set(
      all.flatMap((link) => (!isWritten(link) && statusIdInUrl(link.expanded_url) === tweet.id ? [link.media_key] : []))
    ),
    /** A link to a post's picture or video, without X saying whether it counts that as attached. */
    unclearMedia: written.some((link) => !link.media_key && leadsToMedia(link)),
  };
}

type PostText = ReturnType<typeof readPostText>;

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** X's text with the short links written out the way the sent text has them. */
function writeOutLinks(
  { raw, links, addedUrls }: PostText,
  sentText: string,
  decode: (text: string) => string
): string {
  const expanded = new Map(links.map((link) => [link.url, link.expanded_url ?? link.url]));
  const shortUrls = [...expanded.keys(), ...addedUrls].sort((a, b) => b.length - a.length);
  const parts = shortUrls.length
    ? raw.split(new RegExp(`(${shortUrls.map(escapeRegExp).join("|")})`))
    : [raw];
  let text = "";
  // The link X added can have the same short form as the one in the text, and stands behind it.
  const kept = new Map<string, number>();
  for (const { url } of links) kept.set(url, (kept.get(url) ?? 0) + 1);
  for (const part of parts) {
    if (addedUrls.has(part)) {
      const left = kept.get(part) ?? 0;
      if (left === 0) continue;
      kept.set(part, left - 1);
    }
    const target = expanded.get(part);
    text += target
      ? linkWrittenAt(sentText, text.length, target) ?? linkWrittenIn(sentText, target) ?? target
      : evenLines(decode(part));
    if (!text.trim()) text = "";
  }
  return evenLines(text).trim();
}

const excerpt = (characters: string[], at: number) => {
  const start = Math.max(0, at - 15);
  const part = characters.slice(start, at + 25).join("").replace(/\n/g, "↵");
  return `${start > 0 ? "…" : ""}${part}${at + 25 < characters.length ? "…" : ""}`;
};

/** Whether X escapes &, < and > in a long post is not documented, so both ways count. */
const readings = (post: PostText, sentText: string) =>
  [decodeHtml, (text: string) => text].map((decode) => writeOutLinks(post, sentText, decode));

function compareText(texts: string[], sentText: string): CheckFinding {
  const [onX] = texts;
  if (texts.includes(sentText)) {
    return { state: "right", detail: "The text on X is the text that was sent." };
  }
  const a = Array.from(sentText);
  const b = Array.from(onX);
  let at = 0;
  while (at < a.length && a[at] === b[at]) at++;
  const show = (characters: string[]) =>
    at < characters.length ? `"${excerpt(characters, at)}"` : "the text ends there";
  const spacing = sentText.replace(/\s+/g, "") === onX.replace(/\s+/g, "");
  return {
    state: "not_right",
    detail:
      `${spacing ? "Only spaces or line breaks differ" : "The text differs"}, first at character ${at + 1}. ` +
      `Sent: ${show(a)}. On X: ${show(b)}.`,
  };
}

const KIND_LABELS: Record<string, [string, string]> = {
  photo: ["picture", "pictures"],
  video: ["video", "videos"],
  animated_gif: ["GIF", "GIFs"],
};

function describeMedia(types: string[]): string {
  const counts = new Map<string, number>();
  for (const type of types) counts.set(type, (counts.get(type) ?? 0) + 1);
  return [...counts]
    .map(([type, count]) => `${count} ${(KIND_LABELS[type] ?? ["file", "files"])[count === 1 ? 0 : 1]}`)
    .join(" and ");
}

/** The kinds X can turn a file into. A GIF without movement can arrive as a picture. */
function possibleKinds(mimeType: string): string[] {
  if (mimeType === "image/gif") return ["animated_gif", "photo"];
  return [mimeType.startsWith("video/") ? "video" : "photo"];
}

function compareMedia(tweet: XTweet, media: XMedia[], sent: SentPost, post: PostText): CheckFinding {
  const keys = (tweet.attachments?.media_keys ?? []).filter((key) => !post.linkedMedia.has(key));
  const types = keys.map((key) => media.find((item) => item.media_key === key)?.type);
  const known = types.filter((type): type is string => !!type);
  const playback = known.includes("video") ? " Playback was not checked." : "";
  const files = (count: number) => (count === 1 ? "1 file" : `${count} files`);

  if (sent.isThread && sent.mediaTypes.length > 0) {
    return {
      state: "not_checked",
      detail:
        `The thread was sent with ${files(sent.mediaTypes.length)}, and X shows ${keys.length ? files(keys.length) : "none"} ` +
        `on its first post. Signals doesn't know which file belongs to which post.${playback}`,
    };
  }
  if (post.unclearMedia && keys.length > sent.mediaTypes.length) {
    return {
      state: "not_checked",
      detail:
        `Sent with ${sent.mediaTypes.length ? files(sent.mediaTypes.length) : "no files"}, X shows ${files(keys.length)}. ` +
        `X can count the picture or video that a link in the text leads to.${playback}`,
    };
  }
  if (keys.length !== sent.mediaTypes.length) {
    return {
      state: "not_right",
      detail: `Sent with ${sent.mediaTypes.length ? files(sent.mediaTypes.length) : "no files"}, X shows ${
        keys.length ? files(keys.length) : "none"
      }.${playback}`,
    };
  }
  if (keys.length === 0) return { state: "right", detail: "No picture or video, as sent." };
  if (known.length < keys.length || sent.mediaTypes.includes(null)) {
    return {
      state: "not_checked",
      detail: `X shows ${files(keys.length)}, as many as were sent, but ${
        known.length < keys.length ? "didn't say of which kind" : "Signals no longer has the sent files to compare"
      }.${playback}`,
    };
  }
  const left = [...known];
  // Files with one possible kind choose first, so a GIF can't take a picture's place.
  const wanted = sent.mediaTypes.map((type) => possibleKinds(type!)).sort((a, b) => a.length - b.length);
  const same = wanted.every((kinds) => {
    const index = left.findIndex((type) => kinds.includes(type));
    if (index >= 0) left.splice(index, 1);
    return index >= 0;
  });
  if (same && post.unclearMedia && !keys.every((key) => post.ownMedia.has(key))) {
    return {
      state: "not_checked",
      detail:
        `X shows ${describeMedia(known)}, as many as were sent. X can count the picture or video that a link ` +
        `in the text leads to, so a sent file can still be missing.${playback}`,
    };
  }
  return same
    ? { state: "right", detail: `${describeMedia(known)} attached, as sent. What it shows was not compared.${playback}` }
    : {
        state: "not_right",
        detail: `X shows ${describeMedia(known)}, which are not the kinds of files that were sent.${playback}`,
      };
}

const listLinks = (links: string[]) => links.join(", ");

function compareLinks(links: PostLink[], sent: SentPost, texts: string[]): CheckFinding {
  const written = [...sent.text.matchAll(/https?:\/\/\S+/gi)];
  const missing = written.filter(
    (match) => !links.some((link) => linkWrittenAt(sent.text, match.index, link.url))
  );
  const strange = links.filter((link) => !linkWrittenIn(sent.text, link.url));
  // X makes no link of some addresses, such as http://localhost:3000. Which ones, it doesn't say.
  const isPlainText = ([word]: RegExpExecArray) =>
    texts.some((text) => new RegExp(`${escapeRegExp(word)}(?!\\S)`).test(text));
  const plain = missing.filter(isPlainText);
  const gone = missing.filter((match) => !isPlainText(match));
  const addresses = (matches: RegExpExecArray[]) =>
    listLinks(
      matches.map(({ 0: word, index }) => {
        // A link that X does have can stand right behind it, without a space.
        const next = [...word.matchAll(/(?!^)https?:\/\//gi)].find((inner) =>
          links.some((link) => linkWrittenAt(sent.text, index + inner.index, link.url))
        );
        return word.slice(0, next?.index).replace(/[.,;:!?)\]}"'»”’]+$/u, "");
      })
    );
  if (missing.length || strange.length) {
    return {
      state: gone.length || strange.length ? "not_right" : "not_checked",
      detail: [
        gone.length && `Not a link on X: ${addresses(gone)}.`,
        strange.length && `On X but not in the sent text: ${listLinks(strange.map((link) => link.url))}.`,
        plain.length &&
          `X shows ${addresses(plain)} as plain text, not as a link. X doesn't make a link of every address, ` +
            "so Signals can't say whether something is wrong.",
      ]
        .filter(Boolean)
        .join(" "),
    };
  }
  return links.length === 0
    ? { state: "right", detail: "No links, as sent." }
    : { state: "right", detail: "X has the links that were sent. Signals didn't open them." };
}

/**
 * Whether a post has the text that was sent. In a list of posts X cuts a long one short: then the
 * part X did send has to be the beginning of the sent text.
 */
export function hasSentText(tweet: XTweet, original: SentPost): boolean {
  const sent = { ...original, text: evenLines(original.text).trim() };
  const post = readPostText(tweet, sent);
  const more = post.links.find((link) => statusIdInUrl(link.expanded_url) === tweet.id);
  if (!more) return comparePost(tweet, [], original).text.state === "right";
  const raw = post.raw.slice(0, post.raw.lastIndexOf(more.url)).replace(/[\s…]+$/, "");
  const beginning = writeOutLinks({ ...post, raw }, sent.text, decodeHtml);
  return beginning !== "" && sent.text.startsWith(beginning);
}

/** Compare a post as X returned it with what Signals sent. */
export function comparePost(tweet: XTweet, media: XMedia[], original: SentPost | null): PostComparison {
  const sent = original && { ...original, text: evenLines(original.text).trim() };
  const post = readPostText(tweet, sent);
  const linkTargets = (post.gap ? [] : post.links).map((link) => {
    const url = link.expanded_url ?? link.url;
    return { url, ...(link.unwound_url && link.unwound_url !== url ? { endsAt: link.unwound_url } : {}) };
  });
  if (!sent) {
    const unknown: CheckFinding = { state: "not_checked", detail: NOT_SENT_HERE };
    return { text: unknown, media: unknown, links: unknown, linkTargets };
  }
  const gap: CheckFinding | null = post.gap ? { state: "not_checked", detail: post.gap } : null;
  const texts = gap ? [] : readings(post, sent.text);
  return {
    text: gap ?? compareText(texts, sent.text),
    media: compareMedia(tweet, media, sent, post),
    links: gap ?? compareLinks(linkTargets, sent, texts),
    linkTargets,
  };
}
