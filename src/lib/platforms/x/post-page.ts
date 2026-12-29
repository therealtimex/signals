import * as cheerio from "cheerio";
import { extractXHandleFromProfileHref, isXLoggedOutUrl, urlMatchesPlatformHost } from "@/lib/platforms/browser-connection";
import type { XMedia, XTweet } from "@/lib/platforms/x/client";
import { comparePost, type CheckFinding, type PostComparison, type SentPost } from "@/lib/platforms/x/post-compare";
import { X_PROFILE_HANDLE_SELECTORS, X_SELECTORS } from "@/lib/publish/x-browser/x-publish-selectors";

/** The post a check is about: its ID and the profile that published it, without "@". */
export interface WantedPost {
  handle: string;
  id: string;
}

export interface ShownPost {
  state: "post";
  account: string;
  /** What the page shows, in the form of the X API. The page has no more than that says. */
  tweet: XTweet;
  media: XMedia[];
  /** Counters the page shows only shortened, such as "likes (1.2K)". */
  rounded: string[];
  isEnglish: boolean;
}

export type PostPage =
  | ShownPost
  | { state: "missing" | "other_account"; account: string }
  | { state: "signed_out" | "challenge" | "elsewhere" | "error" | "loading" };

type Counter = keyof NonNullable<XTweet["public_metrics"]>;
const COUNTERS: Record<string, Counter> = {
  repl: "reply_count", repo: "retweet_count", like: "like_count", book: "bookmark_count", view: "impression_count",
};
/** Where X says a post's numbers in words. The numbers next to the buttons are shortened. */
const LABELLED = ['[role="group"]', ...["reply", "retweet", "unretweet", "like", "unlike", "bookmark", "removeBookmark"]
  .map((name) => `[data-testid="${name}"]`), 'a[href$="/analytics"]'].join(", ");
/** A quoted post inside a post. */
const QUOTED = 'div[role="link"]';

type Selection = ReturnType<cheerio.CheerioAPI>;

const handleOf = (href: string | undefined) => extractXHandleFromProfileHref(href)?.slice(1).toLowerCase() ?? null;

function signedInAccount($: cheerio.CheerioAPI): string | null {
  for (const selector of X_PROFILE_HANDLE_SELECTORS) {
    const handle = handleOf($(selector).first().attr("href"));
    if (handle) return handle;
  }
  return /@(\w+)/.exec($(X_SELECTORS.accountSwitcher).attr("aria-label") ?? "")?.[1].toLowerCase() ?? null;
}

const isAddressOf = (path: string, { handle, id }: WantedPost) =>
  path.replace(/\/$/, "").toLowerCase() === `/${handle}/status/${id}`;

/** The text as X stores it: emoji are pictures on the page, and links have their short address. */
function readText($: cheerio.CheerioAPI, node: Selection) {
  const urls: { url: string; expanded_url?: string }[] = [];
  const read = (part: Selection): string =>
    part.contents().toArray().map((child) => {
      const item = $(child);
      if (child.type === "text") return item.text();
      if (item.is("img")) return item.attr("alt") ?? "";
      if (item.is("br")) return "\n";
      const url = item.is("a") ? item.attr("href") : undefined;
      if (!url?.startsWith("https://t.co/")) return read(item);
      // The page shows a long address cut short; the whole one starts with its "https://".
      const shown = item.text().replace(/…$/, "").trim();
      urls.push({ url, ...(/^https?:\/\/\S+$/.test(shown) ? { expanded_url: shown } : {}) });
      return url;
    }).join("");
  return { text: read(node), urls };
}

/** Only whole numbers count. "1.2K" isn't one, and two labels that disagree say nothing. */
function readNumbers($: cheerio.CheerioAPI, article: Selection) {
  const found = new Map<Counter, Set<number>>();
  const short = new Map<Counter, string>();
  for (const element of article.find(LABELLED).toArray()) {
    if ($(element).closest(QUOTED).length) continue;
    const label = $(element).attr("aria-label") ?? "";
    for (const [, value, word] of label.matchAll(/(?<![\w.,])(\d[\d.,]*[KMB]?) (repl(?:y|ies)|reposts?|likes?|bookmarks?|views?)\b/gi)) {
      const counter = COUNTERS[word.slice(0, 4).toLowerCase()];
      if (/^(\d+|\d{1,3}(,\d{3})+)$/.test(value)) {
        found.set(counter, (found.get(counter) ?? new Set()).add(Number(value.replaceAll(",", ""))));
      } else short.set(counter, `${word.toLowerCase()} (${value})`);
    }
  }
  const public_metrics: Partial<Record<Counter, number>> = {};
  for (const [counter, values] of found) if (values.size === 1) [public_metrics[counter]] = values;
  return { public_metrics, rounded: [...short].flatMap(([counter, words]) => (found.has(counter) ? [] : [words])) };
}

function readMedia($: cheerio.CheerioAPI, article: Selection): XMedia[] {
  const own = (selector: string) =>
    $(selector, article).toArray().filter((part) => !$(part).closest(`${QUOTED}, [data-testid="card.wrapper"]`).length);
  const players = own('[data-testid="videoPlayer"]');
  const photos = own('[data-testid="tweetPhoto"]').filter((part) => !$(part).find('[data-testid="videoPlayer"]').length);
  return [...players.map(() => "video"), ...photos.map(() => "photo")].map((type, at) => ({ media_key: `page_${at}`, type }));
}

/**
 * What a page of X says about one post. The marks for the post, its text and the account are those the
 * publish scripts use. Those for pictures, links and numbers haven't been confirmed on a real page.
 */
export function readPostPage(html: string, address: string, wanted: WantedPost): PostPage {
  const url = URL.parse(address);
  if (!url || !urlMatchesPlatformHost(address, "x.com")) return { state: "elsewhere" };
  if (isXLoggedOutUrl(address)) return { state: "signed_out" };
  if (url.pathname.startsWith("/account/access")) return { state: "challenge" };
  if (!isAddressOf(url.pathname, wanted)) return { state: "elsewhere" };

  const $ = cheerio.load(html);
  $("script, style, noscript").remove();
  const account = signedInAccount($);
  if (!account) {
    if ($(X_SELECTORS.loginButton).length) return { state: "signed_out" };
    return { state: /verify you are human|unusual activity/i.test($("body").text()) ? "challenge" : "loading" };
  }
  if (account !== wanted.handle) return { state: "other_account", account };

  const articles = $('article[data-testid="tweet"]');
  // A post that quotes this one links to it as well, but inside the quoted part.
  const own = articles.filter((_, article) =>
    $(article).find('a[href*="/status/"]').toArray().some((link) =>
      isAddressOf($(link).attr("href") ?? "", wanted) && $(link).find("time").length > 0 && !$(link).closest(QUOTED).length));
  const isEnglish = /^en\b/i.test($("html").attr("lang") ?? "");
  if (own.length !== 1) {
    // Next to other posts, the message can be about one of those.
    const message = articles.length ? "" : $(X_SELECTORS.primaryColumn).text();
    if (/(page|post) doesn['’]t exist/i.test(message)) return { state: "missing", account };
    return { state: /something went wrong/i.test(message) ? "error" : "loading" };
  }
  const textNode = own.find('[data-testid="tweetText"]').filter((_, node) => !$(node).closest(QUOTED).length).first();
  const { text, urls } = readText($, textNode);
  const media = readMedia($, own);
  const { public_metrics, rounded } = isEnglish ? readNumbers($, own) : { public_metrics: {}, rounded: [] };
  return {
    state: "post", account, media, rounded, isEnglish,
    tweet: {
      id: wanted.id, text, entities: { urls }, public_metrics, attachments: { media_keys: media.map((item) => item.media_key) },
    },
  };
}

/** Letters and digits only, without addresses: what is left has to be the same words. */
const words = (text: string) =>
  text.normalize("NFC").replace(/\S+\.\S{2,}/g, " ").replace(/[^\p{L}\p{N}]/gu, "");

/**
 * Compare the page with what was sent. A page leaves things out and X changes it, so only other words
 * are wrong. Everything else that differs is unknown.
 */
export function comparePostPage(page: ShownPost, sent: SentPost | null): PostComparison {
  const compared = comparePost(page.tweet, page.media, sent);
  if (!sent) return compared;
  const unsure = (finding: CheckFinding): CheckFinding =>
    finding.state === "not_right"
      ? { state: "not_checked", detail: `${finding.detail} X's page doesn't show everything, so this can still be right.` }
      : finding;
  const [onPage, asSent] = [words(page.tweet.text), words(sent.text)];
  // X can cut a long post short on its page.
  const isUnsure = onPage === asSent || (sent.text.length > 280 && asSent.startsWith(onPage));
  return {
    ...compared,
    text: !page.tweet.text.trim() && sent.text.trim()
      ? { state: "not_checked", detail: "Signals found no text of the post on X's page." }
      : isUnsure ? unsure(compared.text) : compared.text,
    media: unsure(compared.media),
    links: unsure(compared.links),
  };
}
