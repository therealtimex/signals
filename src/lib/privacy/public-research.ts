/**
 * What research on the public web may use of a contact (#743): names, companies and the handles and
 * pages of public profiles. A phone number, also a masked one, and an email address never go into a
 * web search or into the list of pages to open, whatever field or platform they are stored in.
 */
import type { Platform } from "@/lib/db/platforms";
import { IDENTITY_PLATFORM_HOSTS } from "@/lib/identity-handle-validation";
import { withoutEmailAddresses } from "@/lib/privacy/email-in-text";

/** The platforms whose handles may be searched and whose pages may be opened. A new platform stays out until it is added here. */
export const RESEARCH_PLATFORMS: readonly Platform[] = [
  "x",
  "linkedin",
  "substack",
  "instagram",
  "facebook",
  "threads",
  "tiktok",
  "youtube",
  "bluesky",
];

/** For the prompts of agents that search the web on their own. */
export const RESEARCH_PRIVACY_RULE =
  "Never put a phone number or an email address of a person, whole or masked, into a web search or into the address of a web page you open. Of a person's handles, search only for those on X, LinkedIn, Substack, Instagram, Facebook, Threads, TikTok, YouTube and Bluesky.";

export function isResearchPlatform(platform: string): boolean {
  return (RESEARCH_PLATFORMS as readonly string[]).includes(platform);
}

const MASK = "•∙●·*＊";
// U+2212 is the minus sign, which is no dash for Unicode.
const DASH = String.raw`\p{Pd}−`;
const BETWEEN = String.raw`[\s${DASH}.．()（）[\]_]`;
// A mask character counts beside a digit or another one. A single "•" between spaces separates words.
const DIGIT = String.raw`(?:\p{Nd}|[${MASK}](?=[${MASK}\p{Nd}])|(?<=[${MASK}\p{Nd}])[${MASK}])`;
const LABEL = String.raw`(?:\b(?:tel|phone|mobile|whatsapp)\b[\s:.]*)?`;
/** Digits and masks with nothing but separators between them. A slash is one behind a plus sign or an area code. */
const NUMBER = new RegExp(
  String.raw`${LABEL}(?:(?<!\p{Nd})0\p{Nd}{1,4}\s?/(?:[\s${DASH}]?\p{Nd}){5,12}|[+＋][\s(（[]{0,2}\p{Nd}(?:(?:${BETWEEN}|/){0,4}${DIGIT})*|(?:[+＋][\s(（[]{0,2})?${DIGIT}(?:${BETWEEN}{0,4}${DIGIT})*)`,
  "giu",
);
const LABEL_IN_FRONT = new RegExp(`^${LABEL}`, "iu");
const YEAR = String.raw`(?:19|20)\d\d`;
/** Years, also with a short number before them ("Top 100 2024", "Studio 54 (2019–2024)"), dates, and round numbers ("10.000.000"). */
const NO_PHONE_NUMBER = [
  new RegExp(String.raw`^(?:[1-9]\d{0,2}[\s_]+[(（[]?)?${YEAR}(?:[\s${DASH}_.()（）[\]]+${YEAR})*$`, "u"),
  new RegExp(String.raw`^${YEAR}[${DASH}._]\d{1,2}[${DASH}._]\d{1,2}$`, "u"),
  new RegExp(String.raw`^\d{1,2}[${DASH}._]\d{1,2}[${DASH}._]${YEAR}$`, "u"),
  /^\d{1,3}(?:[.\s]000)+$/,
];
// The limits keep a long row of masks fast.
const MASKED_ADDRESS = new RegExp(
  String.raw`[^\s<>()@]{0,64}[${MASK}][^\s<>()@]{0,64}@[^\s<>()@]+|[^\s<>()@]{1,64}@[^\s<>()@]{0,64}[${MASK}][^\s<>()@]*`,
  "gu",
);

type Found = { start: number; end: number; digits: number; isMarked: boolean; before: string; after: string };

/** The phone numbers in a text: 7 to 15 digits, or several numbers in a row. */
function findNumbers(text: string): Found[] {
  return [...text.matchAll(NUMBER)].flatMap((match) => {
    const start = match.index;
    const end = start + match[0].length;
    const before = text.slice(0, start).at(-1) ?? "";
    const label = LABEL_IN_FRONT.exec(match[0])![0];
    // Stars right after a letter belong to that word.
    const run = match[0].slice(label.length).replace(label === "" && /\p{L}/u.test(before) ? new RegExp(`^[${MASK}]+`, "u") : /^$/, "");
    const digits = run.match(/\p{Nd}/gu)?.length ?? 0;
    const masks = run.match(new RegExp(`[${MASK}]`, "gu"))?.length ?? 0;
    const hasPlus = /^[+＋]/.test(run);
    const bare = run.replace(new RegExp(`^[${MASK}\\s]+|[${MASK}\\s]+$`, "gu"), "");
    if (!hasPlus && NO_PHONE_NUMBER.some((shape) => shape.test(bare))) return [];
    const isMasked = masks > 1 && digits > 1 && digits + masks >= 7;
    const isOneLongId = digits > 15 && /^\p{Nd}+$/u.test(bare);
    if (!isMasked && (digits < 7 || isOneLongId)) return [];
    return [{ start, end, digits, isMarked: isMasked || hasPlus || label !== "", before, after: text.charAt(end) }];
  });
}

const CLOSING: Record<string, string> = { "(": ")", "（": "）", "[": "]" };

/** Where the brackets stand that have no partner. */
function unmatchedBrackets(text: string): number[] {
  const open: number[] = [];
  const unmatched: number[] = [];
  for (let at = 0; at < text.length; at++) {
    if (CLOSING[text[at]!]) open.push(at);
    else if (Object.values(CLOSING).includes(text[at]!)) {
      if (open.length > 0 && CLOSING[text[open.at(-1)!]!] === text[at]) open.pop();
      else unmatched.push(at);
    }
  }
  return [...unmatched, ...open];
}

const visible = (text: string) => text.replace(/\p{Cf}/gu, "");

/**
 * A name, company, title, headline or place without the phone numbers and email addresses in it.
 * Null when nothing else is left; a text without any comes back unchanged.
 */
export function withoutPrivateIdentifiers(text: string | null | undefined): string | null {
  if (!text) return null;
  const shown = visible(text);
  let rest = withoutEmailAddresses(shown.replace(MASKED_ADDRESS, " ")) ?? "";
  for (const { start, end, digits, isMarked, before, after } of findNumbers(rest).reverse()) {
    // Seven to nine digits joined to a word or behind a currency sign are no phone number.
    if (!isMarked && digits < 10 && (/[\p{L}_#\p{Sc}]/u.test(before) || /[\p{L}_%]/u.test(after))) continue;
    rest = `${rest.slice(0, start)} ${rest.slice(end)}`;
  }
  if (rest === shown) return text;
  // A cut can take one bracket of a pair along: "Robin Sample (555) 010-0222".
  const unmatched = unmatchedBrackets(rest);
  if (unmatched.length > unmatchedBrackets(shown).length) {
    rest = Array.from({ length: rest.length }, (_, at) => (unmatched.includes(at) ? " " : rest[at])).join("");
  }
  rest = rest
    .replace(/<\s*>|\(\s*\)|（\s*）|\[\s*\]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s"',;:|/<>@+~–—-]+|[\s"',;:|/<>@+~–—-]+$/g, "");
  return /[\p{L}\p{N}]/u.test(rest) ? rest : null;
}

/** Whether one part of a handle or of a web address is, or has in it, a phone number or an email address. */
function isPrivatePart(value: string): boolean {
  const part = visible(value).trim().replace(/^@+/, "");
  // TikTok and YouTube name new accounts "user" and a long number.
  if (/^user\d+$/i.test(part)) return false;
  if (new RegExp(MASKED_ADDRESS.source, "u").test(part) || withoutEmailAddresses(part) !== part) return true;
  const whole = part.replace(/^[\s._-]+|[\s._-]+$/g, "").length;
  // Fewer than ten digits inside a handle ("john-smith-12345678") are the platform's own.
  return findNumbers(part).some(({ start, end, digits, isMarked }) => isMarked || digits > 9 || end - start >= whole);
}

function decode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

const hasPrivatePart = (address: string) =>
  [address, decode(address), decode(decode(address))].some((text) => text.split(/[/?&=#:;,]+/).some(isPrivatePart));

/** Whether research may search for this handle. */
export function isResearchHandle(platform: string, handle: string | null | undefined): boolean {
  return Boolean(handle?.trim()) && isResearchPlatform(platform) && !hasPrivatePart(handle!);
}

/** Pages that X and Facebook address by the account's own ID, which can have as many digits as a phone number. */
const ACCOUNT_ID_PAGE =
  /^https?:\/\/(?:(?:www\.|mobile\.)?(?:x|twitter)\.com\/i\/user\/\d+|(?:[a-z-]+\.)?facebook\.com\/(?:profile\.php\?id=\d+|(?:people\/[^/\d]+\/)?1000\d{11}))\/?$/i;

/** Whether research may open this page: none of a platform that is left out, and no number or address in it. */
export function isResearchPage(address: string): boolean {
  if (!/^https?:\/\//i.test(address) || !URL.canParse(address)) return false;
  const { hostname, username, password } = new URL(address);
  if (username || password) return false;
  const isLeftOut = Object.entries(IDENTITY_PLATFORM_HOSTS).some(
    ([platform, hosts]) =>
      !isResearchPlatform(platform) && hosts.some((host) => hostname === host || hostname.endsWith(`.${host}`)),
  );
  return !isLeftOut && (ACCOUNT_ID_PAGE.test(address) || !hasPrivatePart(address.replace(/^https?:\/\//i, "")));
}
