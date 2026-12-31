import { classifyResearchPageUrl } from "@/lib/contacts/web-research-page-state";
import type { PublicSnowballSourceEnvelope } from "@/lib/workflows/snowball-sources/types";

/** What a person reads when a source is a sign-in page (#921). */
export const SIGN_IN_PAGE_MESSAGE =
  "Signals reads sources without signing in, and this link led to a sign-in page.";

/** The same when the page is empty: since December 2026 X answers profile links with a page titled only "X". */
export const EMPTY_PAGE_MESSAGE =
  "Signals reads sources without signing in, and found only the name of the site at this link.";

const SOCIAL_HOST = /(?:^|\.)(linkedin\.com|x\.com|twitter\.com|facebook\.com|fb\.com)$/;

/** The hosts that show such pages: the bare one, www, mobile, or a country's or language's. */
const VISITOR_HOST = /^(?:(?:www|web|m|mobile|mbasic|[a-z]{2}(?:-[a-z]{2})?)\.)?[a-z]+\.com$/;

/**
 * Host and path of further such pages. They aren't added to `classifyResearchPageUrl`, because agent
 * tools refuse addresses by it.
 */
const MORE_SIGN_IN_PAGES =
  /^(?:[^/]+\.)?(?:linkedin\.com\/(?:signup|reg|start\/join|learning-login|sales\/login|m\/login|checkpoint)|(?:x|twitter)\.com\/(?:(?:i\/flow\/)?signup|account\/access)|(?:facebook|fb)\.com\/(?:login|login\.php|signup|reg|r\.php|checkpoint))(?:\/|$)/;

const SIGN_IN_WORDS =
  /(?<![\p{L}\p{N}])(?:log ?in(?:to)?|sign (?:in|up)|join(?= (?:linkedin|x|twitter|facebook)(?![\p{L}\p{N}]))|đăng nhập|đăng ký)(?![\p{L}\p{N}])/gu;
const WORDS_BESIDE = new Set(["", "to", "for", "on", "or", "hoặc", "vào"]);

/** A name in an address that has the word: "/company/login", "/loginworks", but not "/sign-inc" or "/design-institute". */
const SIGN_IN_WORD_IN_ADDRESS =
  /(?<![a-z])(?:(?:log[-._]in|sign[-._](?:in|up)|join|dang[-._](?:nhap|ky))(?![a-z])|login|signin(?!g)|signup|dangnhap|dangky)/;

/** The names of the platform that a host belongs to. */
function platformNames(domain: string): ReadonlySet<string> {
  if (domain === "linkedin.com") return new Set(["linkedin"]);
  return new Set(domain === "x.com" || domain === "twitter.com" ? ["x", "twitter"] : ["facebook"]);
}

/** "Log in to X / X", "Sign Up | LinkedIn": the page's own platform, words for signing in, and no others. */
function isSignInTitle(title: string, platforms: ReadonlySet<string>): boolean {
  const rest = title.replace(SIGN_IN_WORDS, " ");
  const words = rest.split(/[^\p{L}\p{N}]+/u);
  return rest !== title && !title.includes("@")
    && words.every((word) => WORDS_BESIDE.has(word) || platforms.has(word))
    && words.some((word) => platforms.has(word));
}

/**
 * Why a finished read ended at a page of LinkedIn, X, Facebook or Google that only asks the visitor to
 * sign in, or null for another page. The final address decides. Only where it says nothing, and only on
 * LinkedIn, X and Facebook, the title does: the platform's name alone when the page has no text either,
 * or words for signing in. Those don't count when they are the name or the topic of the page: then the
 * address normally has the word, too ("/company/login"), or the page's structured data has an author or
 * a date.
 */
export function signInPageMessage(input: {
  finalUrl: string;
  publicSource: Pick<PublicSnowballSourceEnvelope, "title" | "facts">;
}): string | null {
  const url = new URL(input.finalUrl);
  const host = url.hostname.replace(/\.$/, "");
  const path = url.pathname.toLowerCase();
  // Without the query: it names the page to return to, and any word can stand in that.
  const state = classifyResearchPageUrl(`https://${host}${path}`);
  if (state === "login" || state === "authwall") return SIGN_IN_PAGE_MESSAGE;
  const domain = SOCIAL_HOST.exec(host)?.[1];
  if (!domain) return null;
  if (MORE_SIGN_IN_PAGES.test(host + path)) return SIGN_IN_PAGE_MESSAGE;
  if (!VISITOR_HOST.test(host)) return null;
  const { facts } = input.publicSource;
  const title = input.publicSource.title.normalize("NFC").toLowerCase();
  const platforms = platformNames(domain);
  if (facts.length === 0 && platforms.has(title)) return EMPTY_PAGE_MESSAGE;
  return !SIGN_IN_WORD_IN_ADDRESS.test(path) && isSignInTitle(title, platforms)
    && !facts.some(({ label }) => label === "author" || label === "date published")
    ? SIGN_IN_PAGE_MESSAGE
    : null;
}
