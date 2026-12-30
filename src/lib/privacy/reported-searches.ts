/**
 * The check at the end of a contact's web research (#743): did the agent report a web search with one
 * of the contact's own phone numbers or email addresses? And the cut of such a value in every web
 * address of the report. It knows only what the agent reports.
 */
import { IDENTITY_PLATFORM_HOSTS } from "@/lib/identity-handle-validation";

export type PrivateValues = { emails: RegExp[]; numbers: string[] };

const REMOVED = "removed";
const EMAIL = /[^\s<>()"',;:@]+@[^\s<>()"',;:@]+\.[^\s<>()"',;:@]+/gu;
/** Digits with nothing but separators between them. */
const DIGITS = /\p{Nd}(?:[\s\p{Pd}.()+/]{0,4}\p{Nd})*/gu;
/** A web address in a text ends at a space or a quote, and without the marks that close the sentence. */
const ADDRESS = /https?:\/\/[^\s<>"]*[^\s<>":;,.!?)\]}'’]/giu;
/** What is one address as a whole, also with spaces and quotes in it: an entry of these fields, and what stands behind these errors. */
const ADDRESS_FIELD = /urls?$|^emailPagesVisited$/i;
/** Also with a label of the agent before it, such as "Google: ". */
const ADDRESS_ENTRY = /^(\s*(?:[a-z][\w .-]*:\s*)?)(https?:.*)$/is;
const ADDRESS_ERROR = /^((?:source_blocked|auth_state_lost):\s*)(https?:.*)$/is;
/** What the agent reports as opened. A page that it only found is no search of its own. */
const OPENED_FIELDS = new Set(["visitedUrls", "blockedUrls", "emailPagesVisited", "errors"]);
const OTHER_ADDRESS = /^(?:mailto|tel|sms|whatsapp):\S+$/i;

const IS_DIGIT = /^\p{Nd}$/u;

/** Text with the digits of every script as 0 to 9. Unicode has the ten digits of a script in a row, so counting back gives the value. */
function plainDigits(text: string): string {
  return text.normalize("NFKC").replace(/(?![0-9])\p{Nd}/gu, (digit) => {
    const code = digit.codePointAt(0)!;
    let before = 0;
    while (IS_DIGIT.test(String.fromCodePoint(code - before - 1))) before++;
    return String(before % 10);
  });
}

/** The email addresses and numbers in stored details of a contact. A number counts by its last eight digits, so the country code normally doesn't matter. */
export function readPrivateValues(details: readonly (string | null | undefined)[]): PrivateValues {
  const emails = new Set<string>();
  const numbers = new Set<string>();
  for (const detail of details) {
    if (!detail) continue;
    const text = plainDigits(detail.replace(/\p{Cf}/gu, "")).toLowerCase();
    for (const [email] of text.matchAll(EMAIL)) emails.add(email.replace(/^mailto:/, ""));
    // The part of a WhatsApp ID before its @ is a number, too.
    const parts = text.replace(/@s\.whatsapp\.net|@c\.us/g, " ").replace(EMAIL, " ").split("+");
    for (const [run] of parts.flatMap((part) => [...part.matchAll(DIGITS)])) {
      const digits = run.replace(/\D/g, "");
      if (digits.length >= 7 && digits.length <= 15) numbers.add(digits.slice(-8));
    }
  }
  return {
    emails: [...emails].map((email) => new RegExp(
      `(?<![\\p{L}\\p{N}._-])${email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}-]|\\.[\\p{L}\\p{N}])`, "iu",
    )),
    numbers: [...numbers],
  };
}

/** The text as written, and decoded once, twice and so on: a search can stand inside another address. */
function readings(text: string): string[] {
  const all = [text];
  for (let round = 0; round < 4; round++) {
    const next = all.at(-1)!.replace(/(?:%[0-9a-f]{2})+/gi, (part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });
    if (next === all.at(-1)) break;
    all.push(next);
  }
  return all;
}

function holds(text: string, { emails, numbers }: PrivateValues): boolean {
  return readings(text).some((reading) => {
    const plain = plainDigits(reading.replace(/\p{Cf}/gu, ""));
    if (emails.some((email) => email.test(plain))) return true;
    return numbers.length > 0 && [...plain.matchAll(DIGITS)].some(([run]) => {
      const digits = run.replace(/\D/g, "");
      return numbers.some((number) => digits.includes(number));
    });
  });
}

const SEARCH_ENGINE = new RegExp(`^(?:${[
  // Google's calendar, forms and sites are no searches.
  String.raw`(?:(?:www|m|news|images|maps|scholar)\.)?google\.[a-z]{2,3}(?:\.[a-z]{2})?`,
  String.raw`(?:[a-z0-9-]+\.)*(?:bing\.com|duckduckgo\.com|search\.brave\.com|search\.yahoo\.com|qwant\.com|search\.naver\.com)`,
  String.raw`(?:(?:www|m)\.)?baidu\.com`,
].join("|")})$`);
const SEARCH_PAGE = /[/?&]search(?:_query|\.[a-z]+)?(?:[/?=&#]|$)/i;
const MESSENGER_HOSTS = [...IDENTITY_PLATFORM_HOSTS.whatsapp, ...IDENTITY_PLATFORM_HOSTS.telegram];

/** A search engine, the search of any site, a login or CAPTCHA page on the way to one, or a messenger's page for a number. */
function isSearch(address: string): boolean {
  if (!URL.canParse(address)) return false;
  const { hostname, protocol } = new URL(address);
  if (!/^https?:$/.test(protocol)) return false;
  return SEARCH_ENGINE.test(hostname) ||
    MESSENGER_HOSTS.some((host) => hostname === host || hostname.endsWith(`.${host}`)) ||
    readings(address).some((reading) => SEARCH_PAGE.test(reading));
}

/** The address without the value: the part of the path or query that has it goes, or else the whole path or query. */
function cutAddress(address: string, values: PrivateValues): string {
  const has = (text: string) => holds(text, values);
  const nothingLeft = /^https?:/i.test(address) ? `https://${REMOVED}.invalid/` : `${address.slice(0, address.indexOf(":"))}:${REMOVED}`;
  if (!URL.canParse(address)) return nothingLeft;
  const url = new URL(address);
  if (has(`${url.username}@${url.host}`) || has(`${url.username}:${url.password}@${url.host}`)) url.username = url.password = "";
  if (has(url.hash)) url.hash = "";
  if (has(url.search)) {
    url.search = new URLSearchParams(
      [...url.searchParams].map(([name, value]) => [has(name) ? REMOVED : name, has(name) || has(value) ? REMOVED : value]),
    ).toString();
    if (has(url.search)) url.search = "";
  }
  if (has(url.pathname)) {
    url.pathname = url.pathname.split("/").map((part) => (has(part) ? REMOVED : part)).join("/");
    if (has(url.pathname)) url.pathname = `/${REMOVED}`;
  }
  return has(url.href) ? nothingLeft : url.href;
}

/**
 * A report without the contact's own values in its web addresses, at any depth, and whether the agent opened
 * a search with one. An email address or a number in the words around them stays: a found one is reported there.
 */
export function cutPrivateSearches<T>(report: T, values: PrivateValues): { report: T; hasSearch: boolean } {
  let hasSearch = false;
  const cutText = (text: string, isAddress: boolean, isOpened: boolean): string => {
    const cutOne = (address: string) => {
      if (!holds(address, values)) return address;
      hasSearch ||= isOpened && isSearch(address);
      return cutAddress(address, values);
    };
    if (OTHER_ADDRESS.test(text) || (isAddress && !/https?:/i.test(text) && URL.canParse(text))) return cutOne(text);
    const [, before = "", address] = (isAddress ? ADDRESS_ENTRY : ADDRESS_ERROR).exec(text) ?? [];
    return address && URL.canParse(address) ? before + cutOne(address) : text.replace(ADDRESS, cutOne);
  };
  const cut = (value: unknown, isAddress: boolean, isOpened: boolean): unknown => {
    if (typeof value === "string") return cutText(value, isAddress, isOpened);
    if (Array.isArray(value)) return value.map((entry) => cut(entry, isAddress, isOpened));
    if (!value || typeof value !== "object") return value;
    const names = new Map<string, number>();
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => {
      const name = cutText(key, /^https?:/i.test(key), false);
      // Two names can become the same: the second one gets a number, so that no entry is lost.
      let count = (names.get(name) ?? 0) + 1;
      while (count > 1 && names.has(`${name} (${count})`)) count++;
      names.set(name, count);
      const own = count === 1 ? name : `${name} (${count})`;
      names.set(own, names.get(own) ?? 1);
      return [own, cut(entry, ADDRESS_FIELD.test(key), isOpened || OPENED_FIELDS.has(key))];
    }));
  };
  return { report: cut(report, false, false) as T, hasSearch };
}
