import * as cheerio from "cheerio";
import { extractXHandleFromProfileHref, urlMatchesPlatformHost } from "@/lib/platforms/browser-connection";
import type { XMedia, XTweet } from "@/lib/platforms/x/client";
import { comparePost, escapeRegExp, type CheckFinding, type PostComparison, type SentPost } from "@/lib/platforms/x/post-compare";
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
  /** The post has a label of X's translation, so its text can be a translated one. */
  isTranslated: boolean;
  /** The links, by their short address, whose address the page shows with "…" at its end. */
  cutLinks: ReadonlySet<string>;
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

/**
 * The pages that X itself puts in front of a post, with the pages below them. "/login_x" is a profile.
 * The onboarding page is a sign-in only with "mode=login". It hasn't been confirmed on the real X.
 */
const SIGN_IN = /^\/(login|i\/flow\/(login|signup))(\/|$)/i;
const ONBOARDING = /^\/i\/jf\/onboarding\/web\/?$/i;
const CHALLENGE = /^\/account\/access(\/|$)/i;

/**
 * Whose page an address is: the post's, one that X itself puts in front of it, X's start page, or any
 * other. X can lead a visitor to its start page, but anybody can open it, too.
 */
export function placeOf(address: string, wanted: WantedPost): "post" | "signed_out" | "challenge" | "start" | "elsewhere" {
  const url = URL.parse(address);
  if (!url || !urlMatchesPlatformHost(address, "x.com")) return "elsewhere";
  if (isAddressOf(url.pathname, wanted)) return "post";
  if (!/^((www|mobile)\.)?x\.com$/.test(url.hostname)) return "elsewhere";
  if (url.pathname === "/") return "start";
  if (SIGN_IN.test(url.pathname)) return "signed_out";
  if (ONBOARDING.test(url.pathname) && url.searchParams.get("mode") === "login") return "signed_out";
  return CHALLENGE.test(url.pathname) ? "challenge" : "elsewhere";
}

/** The text as X stores it: emoji are pictures on the page, and links have their short address. */
function readText($: cheerio.CheerioAPI, node: Selection) {
  const urls: { url: string; expanded_url?: string }[] = [];
  const cutLinks = new Set<string>();
  const read = (part: Selection): string =>
    part.contents().toArray().map((child) => {
      const item = $(child);
      if (child.type === "text") return item.text();
      if (item.is("img")) return item.attr("alt") ?? "";
      if (item.is("br")) return "\n";
      const url = item.is("a") ? item.attr("href") : undefined;
      if (!url?.startsWith("https://t.co/")) return read(item);
      // With its "https://", the page has an address as a whole, unless "…" stands for a part of it.
      const written = item.text().trim();
      const shown = written.replace(/…$/, "");
      if (shown !== written) cutLinks.add(url);
      urls.push({ url, ...(/^https?:\/\/\S+$/.test(shown) ? { expanded_url: shown } : {}) });
      return url;
    }).join("");
  return { text: read(node), urls, cutLinks };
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
 * publish scripts use. Those for pictures, links, numbers and a translation haven't been confirmed on a
 * real page.
 */
export function readPostPage(html: string, address: string, wanted: WantedPost): PostPage {
  const place = placeOf(address, wanted);
  if (place === "start") return { state: "signed_out" };
  if (place !== "post") return { state: address.startsWith("chrome-error:") ? "error" : place };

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
  const { text, urls, cutLinks } = readText($, textNode);
  const around = own.clone();
  around.find(`[data-testid="tweetText"], ${QUOTED}`).remove();
  const isTranslated = /translated (from|by)|show (original|translation)/i.test(around.text());
  const media = readMedia($, own);
  const { public_metrics, rounded } = isEnglish ? readNumbers($, own) : { public_metrics: {}, rounded: [] };
  return {
    state: "post", account, media, rounded, isEnglish, isTranslated, cutLinks,
    tweet: {
      id: wanted.id, text, entities: { urls }, public_metrics, attachments: { media_keys: media.map((item) => item.media_key) },
    },
  };
}

/**
 * Three ways to leave the addresses out of a text, because the page can hide one that was sent: only those
 * with "https://"; also those without, but not the words next to them; and every word with a dot inside
 * and letters behind it, for addresses with other letters. A price has digits there and stays.
 */
const ADDRESSES = [
  /https?:\/\/\S+/gi,
  /(?:https?:\/\/)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?::\d+)?(?:[/?#][!-~]*)?/gi,
  /(?<!\S)\S+\.\p{L}{2,}\S*/gu,
];
/** Letters and digits only: what is left has to be the same words. X can write a name in its own spelling. */
const words = (text: string, addresses: RegExp) =>
  text.normalize("NFC").replace(addresses, " ").replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();

/** X counts up to 2 for a character and 23 for an address. It can cut a post over 280 short on its page. */
const canBeCut = (text: string) => [...text].length * 2 + (text.match(ADDRESSES[1])?.length ?? 0) * 23 > 280;

/** Whether an address stands in the text up to its end, and nowhere as the beginning of a longer one. */
function hasWhole(text: string, address: string): boolean {
  const written = `(?<![\\p{L}\\p{N}.-])${escapeRegExp(address.replace(/^https?:\/\//, ""))}`;
  const count = (pattern: string) => text.match(new RegExp(pattern, "giu"))?.length ?? 0;
  const whole = count(`${written}(?=[.,;:!)\\]}"'»”’。、，！）」』]*(?:\\s|$))`);
  return whole > 0 && whole === count(written);
}

/**
 * Compare the page with what was sent. A page leaves things out and X changes it, so only other words
 * are wrong. Everything else that differs is unknown.
 */
export function comparePostPage(page: ShownPost, sent: SentPost | null): PostComparison {
  const urls = page.tweet.entities?.urls?.map((link) =>
    page.cutLinks.has(link.url) && !(sent && link.expanded_url && hasWhole(sent.text, link.expanded_url))
      ? { url: link.url }
      : link);
  const compared = comparePost({ ...page.tweet, entities: { urls } }, page.media, sent);
  if (!sent) return compared;
  const notChecked = (detail: string): CheckFinding => ({ state: "not_checked", detail });
  const unsure = (finding: CheckFinding) =>
    finding.state === "not_right"
      ? notChecked(`${finding.detail} X's page doesn't show everything, so this can still be right.`)
      : finding;
  const media = unsure(compared.media);
  if (page.isTranslated && compared.text.state !== "right") {
    const why = (part: string) => notChecked(`X shows this post translated or offers to, so its ${part} can't be compared.`);
    return { ...compared, text: why("text"), media, links: why("links") };
  }
  const hasSameWords = ADDRESSES.some((addresses) => {
    const [onPage, asSent] = [words(page.tweet.text, addresses), words(sent.text, addresses)];
    return onPage === asSent || (canBeCut(sent.text) && asSent.startsWith(onPage));
  });
  let text = hasSameWords ? unsure(compared.text) : compared.text;
  if (!page.tweet.text.trim() && sent.text.trim()) text = notChecked("Signals found no text of the post on X's page.");
  else if (text.state === "not_right" && !page.isEnglish) {
    text = notChecked("The text differs, but X's page isn't in English, so Signals can't tell whether X translated it.");
  }
  return { ...compared, text, media, links: unsure(compared.links) };
}
