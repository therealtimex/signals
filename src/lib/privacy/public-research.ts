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
  "Never put a person's phone number or their email address, whole or masked, into a web search or into the address of a web page, and don't search for a person's WhatsApp, Telegram or Google account. Handles of public profiles are allowed.";

export function isResearchPlatform(platform: string): boolean {
  return (RESEARCH_PLATFORMS as readonly string[]).includes(platform);
}

const MASK = "•∙●·*＊○◦⋅‧■▪";
// U+2212 is the minus sign, which is no dash for Unicode.
const DASH = String.raw`\p{Pd}−`;
const BETWEEN = String.raw`[\s${DASH}.．()（）[\]_]`;
// A mask character counts beside a digit or another one, "#" only in a row. A single "•" between spaces separates words.
const DIGIT = String.raw`(?:\p{Nd}|[${MASK}](?=[${MASK}\p{Nd}])|(?<=[${MASK}\p{Nd}])[${MASK}]|#(?=#)|(?<=#)#)`;
const WORD = String.raw`\b(?:tel|phone|mobile|whatsapp)\b[\s:.]*`;
const PLUS = String.raw`[+＋][\s(（[]{0,2}`;
const RUN = String.raw`${DIGIT}(?:${BETWEEN}{0,4}${DIGIT})*`;
// Where the beginning says that it is a phone number, more characters can stand between the digits.
const MARKED_RUN = String.raw`${DIGIT}(?:(?:(?:${BETWEEN}|/){0,4}|[|:,~'’])${DIGIT})*`;
const TIGHT = String.raw`[${DASH}./|:,~'’]`;
const YEAR = String.raw`(?:19|20)\d\d`;
/** Digits and masks with nothing but separators between them. */
const NUMBER = new RegExp(
  [
    `${WORD}(?:${PLUS}|[(（[]{0,2})${MARKED_RUN}`,
    `(?:${PLUS}|[(（[]{1,2}(?=0)|(?<!\\p{Nd}|\\p{Nd}[:.,/])(?=00[\\s(（]{0,2}[1-9]))${MARKED_RUN}`,
    // An area code and a slash, but not a month and a year.
    `(?<!\\p{Nd})(?!\\d\\d/${YEAR}(?!\\d))0\\p{Nd}{1,4}\\s?/(?:[\\s${DASH}]?\\p{Nd}){5,12}`,
    `(?<!\\p{Nd}|\\p{Nd}${TIGHT})(?:1${TIGHT}?)?\\p{Nd}{3}[)）]?${TIGHT}\\p{Nd}{3}${TIGHT}\\p{Nd}{4}(?!${TIGHT}?\\p{Nd})`,
    RUN,
  ].join("|"),
  "giu",
);
const LABEL_IN_FRONT = new RegExp(`^(?:${WORD})?`, "iu");
const DATE = String.raw`(?:(?:\d{1,2}[${DASH}._/]){0,2}${YEAR}|${YEAR}[${DASH}._/]\d{1,2}(?:[${DASH}._/]\d{1,2})?)`;
/** What is no phone number, although it has as many digits. */
const NO_PHONE_NUMBER = [
  // Years and dates, also with a short number before them: "Top 100 2024", "Studio 54 (2019–2024)", "01/2019 - 03/2021".
  new RegExp(String.raw`^(?:[1-9]\d{0,2}[\s_]+[(（[]?)?${DATE}(?:[\s${DASH}_.()（）[\]/|,:${MASK}]+${DATE})*$`, "u"),
  // Round numbers: "10.000.000".
  /^\d{1,3}(?:[.\s]000)+$/,
  // Times: "09:00-17:00".
  new RegExp(String.raw`^\d{1,2}:\d\d(?:[\s${DASH}]+\d{1,2}:\d\d)*$`, "u"),
];
const LARGE_NUMBER = /^[1-9]\d{0,2}(?:[,'’]\d{3}){1,2}$/;
// The limits keep a long row of masks or letters fast.
const PRIVATE_ADDRESS = new RegExp(
  [
    // Behind the @ stands a dot or a mask: "Founder •@acme" is a mention.
    `[^\\s<>()@]{0,64}[${MASK}…][^\\s<>()@]{0,64}@[^\\s<>()@]{0,64}[.${MASK}…][^\\s<>()@]+`,
    `[^\\s<>()@]{1,64}@[^\\s<>()@]{0,64}[${MASK}…][^\\s<>()@]*`,
    // robin(at)example.com, robin [at] example [dot] com, robin%40example.com
    String.raw`[^\s<>()@[\]]{1,64}(?:\s?[([]at[)\]]\s?|%40)[\p{L}\p{N}-]{1,64}(?:(?:\.|\s?[([]dot[)\]]\s?)[\p{L}\p{N}-]{1,64}){1,5}`,
  ].join("|"),
  "giu",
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
    const masks = run.match(new RegExp(`[${MASK}#]`, "gu"))?.length ?? 0;
    // "50+ 2019" and "C++ 2019" have a plus sign that belongs to what is before it.
    const hasPlus = /^[+＋]/.test(run) && !/[\p{Nd}+＋]/u.test(before);
    const bare = run.replace(new RegExp(`^[${MASK}\\s+＋(（[]+|[${MASK}\\s]+$`, "gu"), "");
    // No list of years is longer than this, and the shapes get slow on long rows.
    if (!hasPlus && !/^tel/i.test(label) && bare.length <= 64 && NO_PHONE_NUMBER.some((shape) => shape.test(bare))) return [];
    if (LARGE_NUMBER.test(bare)) return [];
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
    else if (/[)）\]]/.test(text[at]!)) {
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
  let rest = withoutEmailAddresses(shown.replace(PRIVATE_ADDRESS, " ")) ?? "";
  for (const { start, end, digits, isMarked, before, after } of findNumbers(rest).reverse()) {
    // Seven to nine digits joined to a word or behind a currency sign are no phone number.
    if (!isMarked && digits < 10 && (/[\p{L}_#\p{Sc}]/u.test(before) || /[\p{L}_%]/u.test(after))) continue;
    rest = `${rest.slice(0, start)} ${rest.slice(end)}`;
  }
  if (rest === shown) return text;
  // A cut can take one bracket of a pair along: "Robin Sample (555) 010-0222".
  const unmatched = new Set(unmatchedBrackets(rest));
  if (unmatched.size > unmatchedBrackets(shown).length) {
    rest = Array.from({ length: rest.length }, (_, at) => (unmatched.has(at) ? " " : rest[at])).join("");
  }
  rest = rest
    .replace(/<\s*>|\(\s*\)|（\s*）|\[\s*\]/g, " ")
    .replace(/(?:^|\s)\.(?=[\s,;]|$)/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s"',;:|/<>@+~–—-]+|[\s"',;:|/<>@+~–—-]+$/g, "");
  return /[\p{L}\p{N}]/u.test(rest) ? rest : null;
}

/** The same for the name of a contact; also null for the stand-in that an X archive import stores. */
export function publicName(name: string | null | undefined): string | null {
  return /^X user \d+$/.test(name?.trim() ?? "") ? null : withoutPrivateIdentifiers(name);
}

/** Whether one part of a handle or of a web address is, or has in it, a phone number or an email address. */
function isPrivatePart(value: string): boolean {
  const part = visible(value).trim().replace(/^@+/, "");
  if (new RegExp(PRIVATE_ADDRESS.source, "iu").test(part) || withoutEmailAddresses(part) !== part) return true;
  const whole = part.replace(/^[\s._-]+|[\s._-]+$/g, "").length;
  // Fewer than ten digits inside a handle ("john-smith-12345678") are the platform's own.
  return findNumbers(part).some(({ start, end, digits, isMarked }) => isMarked || digits > 9 || end - start >= whole);
}

/** A number whose digits stand in several parts of the address. Nine digits or fewer can be a date and an ID. */
const hasNumberAcrossParts = (address: string) =>
  findNumbers(address).some(({ start, end, digits, isMarked }) => /[/:,]/.test(address.slice(start, end)) && (isMarked || digits > 9));

function decode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function hasPrivatePart(address: string): boolean {
  // A plus sign in the query of an address stands for a space.
  return [address, address.replaceAll("+", " ")]
    .flatMap((text) => [text, decode(text), decode(decode(text))])
    .map(visible)
    .some((text) => text.split(/[/?&=#:;,]+/).some(isPrivatePart) || hasNumberAcrossParts(text));
}

/** Whether research may search for this handle. */
export function isResearchHandle(platform: string, handle: string | null | undefined): boolean {
  if (!handle?.trim() || !isResearchPlatform(platform)) return false;
  // TikTok and YouTube name new accounts "user" and a long number.
  if ((platform === "tiktok" || platform === "youtube") && /^@?user\d{13,}$/i.test(handle.trim())) return true;
  return !hasPrivatePart(handle);
}

const hostOf = (url: URL) => url.hostname.toLowerCase().replace(/\.$/, "");

/** The account's own ID in a page address of X or Facebook. It can have as many digits as a phone number. */
export function pageAccountId(address: string): string | null {
  if (!URL.canParse(address)) return null;
  const url = new URL(address);
  const inQuery = (name: string) => /^\d+$/.exec(url.searchParams.get(name) ?? "")?.[0] ?? null;
  if (/^(?:(?:www|mobile)\.)?(?:x|twitter)\.com$/.test(hostOf(url))) {
    if (/^\/intent\/user\/?$/.test(url.pathname)) return inQuery("user_id");
    return /^\/i\/user\/(\d+)\/?$/.exec(url.pathname)?.[1] ?? null;
  }
  if (!/^(?:[a-z-]+\.)?facebook\.com$/.test(hostOf(url))) return null;
  if (url.pathname === "/profile.php") return inQuery("id");
  return /^(?:\/people\/[^/]+)?\/(1000\d{11}|61\d{12})\/?$/.exec(url.pathname)?.[1] ?? null;
}

/** Sites of private accounts that are no platform of an identity's page. */
const PRIVATE_HOSTS = ["telegram.dog", "web.telegram.org", "wa.link", "signal.me", "zalo.me", "contacts.google.com"];

/** Whether research may open this page: none of a platform that is left out, and no number or address in it. */
export function isResearchPage(address: string): boolean {
  if (!/^https?:\/\//i.test(address) || !URL.canParse(address)) return false;
  const url = new URL(address);
  if (url.username || url.password) return false;
  const leftOut = Object.entries(IDENTITY_PLATFORM_HOSTS)
    .flatMap(([platform, hosts]) => (isResearchPlatform(platform) ? [] : [...hosts]))
    .concat(PRIVATE_HOSTS);
  if (leftOut.some((host) => hostOf(url) === host || hostOf(url).endsWith(`.${host}`))) return false;
  // The names that TikTok and YouTube give new accounts, as in isResearchHandle.
  const newAccount = /^(?:(?:www|m)\.)?(tiktok|youtube)\.com$/.exec(hostOf(url))?.[1];
  if (newAccount && !url.search && !url.hash && isResearchHandle(newAccount, /^\/(@user\d{13,})\/?$/i.exec(url.pathname)?.[1])) return true;
  return !hasPrivatePart(address.replace(/^https?:\/\//i, "").replace(pageAccountId(address) ?? "", ""));
}
