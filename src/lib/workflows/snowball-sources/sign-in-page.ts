import { classifyResearchPageUrl } from "@/lib/contacts/web-research-page-state";
import type { PublicSnowballSourceEnvelope } from "@/lib/workflows/snowball-sources/types";

/** What a person reads when a source is a sign-in page (#921). */
export const SIGN_IN_PAGE_MESSAGE =
  "Signals reads sources without signing in, and this link led to a sign-in page.";

const SOCIAL_HOST = /(?:^|\.)(?:linkedin\.com|x\.com|twitter\.com|facebook\.com|fb\.com)$/;

/** The hosts that show such pages: the bare one, www, mobile, or a country's or language's. */
const VISITOR_HOST = /^(?:(?:www|m|mobile|[a-z]{2}(?:-[a-z]{2})?)\.)?[a-z]+\.com$/;

/**
 * Host and path of further such pages. They aren't added to `classifyResearchPageUrl`, because agent
 * tools refuse addresses by it.
 */
const MORE_SIGN_IN_PAGES =
  /^(?:[^/]+\.)?(?:linkedin\.com\/(?:signup|reg|m\/login|checkpoint)|(?:x|twitter)\.com\/(?:(?:i\/flow\/)?signup|account\/access)|(?:facebook|fb)\.com\/(?:login|login\.php|r\.php|checkpoint))(?:\/|$)/;

const SIGN_IN_WORDS =
  /(?<![\p{L}\p{N}])(?:log ?in(?:to)?|sign (?:in|up)|join(?= (?:linkedin|x|twitter|facebook)(?![\p{L}\p{N}]))|đăng nhập|đăng ký)(?![\p{L}\p{N}])/gu;
const PLATFORM_NAMES = ["linkedin", "x", "twitter", "facebook"];
const WORDS_BESIDE = new Set(["", "to", "for", "on", "or", "hoặc", "vào", ...PLATFORM_NAMES]);
const SIGN_IN_WORD_IN_ADDRESS = /login|signin|signup|join|dangnhap|dangky/;

/** "Log in to X / X", "Sign Up | LinkedIn": the platform, words for signing in, and no others. */
function isSignInTitle(title: string): boolean {
  const text = title.normalize("NFC").toLowerCase();
  const rest = text.replace(SIGN_IN_WORDS, " ");
  const words = rest.split(/[^\p{L}\p{N}]+/u);
  return rest !== text && !text.includes("@") && words.every((word) => WORDS_BESIDE.has(word))
    && words.some((word) => PLATFORM_NAMES.includes(word));
}

/**
 * Whether a finished read ended at a sign-in page of LinkedIn, X, Facebook or Google. The final address
 * decides. Only where it says nothing, and only on LinkedIn, X and Facebook, the title does, unless it
 * is the name or the topic of the page: then the address normally has the word, too ("/company/login"),
 * or the page's structured data has an author or a date.
 */
export function isSignInPage(input: {
  finalUrl: string;
  publicSource: Pick<PublicSnowballSourceEnvelope, "title" | "facts">;
}): boolean {
  const url = new URL(input.finalUrl);
  const host = url.hostname.replace(/\.$/, "");
  const path = url.pathname.toLowerCase();
  // Without the query: it names the page to return to, and any word can stand in that.
  const state = classifyResearchPageUrl(`https://${host}${path}`);
  if (state === "login" || state === "authwall") return true;
  if (!SOCIAL_HOST.test(host)) return false;
  if (MORE_SIGN_IN_PAGES.test(host + path)) return true;
  return VISITOR_HOST.test(host)
    && !SIGN_IN_WORD_IN_ADDRESS.test(path.replace(/[^a-z]/g, ""))
    && isSignInTitle(input.publicSource.title)
    && !input.publicSource.facts.some(({ label }) => label === "author" || label === "date published");
}
