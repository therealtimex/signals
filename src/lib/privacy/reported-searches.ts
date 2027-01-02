/**
 * The check at the end of a contact's web research (#743): did the agent report a web search with one
 * of the contact's own phone numbers or email addresses? And the cut of such a value in every web
 * address of the report. It knows only what the agent reports.
 */
import { IDENTITY_PLATFORM_HOSTS } from "@/lib/identity-handle-validation";
import { withoutPrivateIdentifiers } from "@/lib/privacy/public-research";

export type PrivateValues = { emails: RegExp[]; numbers: string[] };

const REMOVED = "removed";
/** Without the signs that stand around it in a web address. */
const EMAIL = /[^\s<>()[\]|"',;:@/?&=#]+@[\p{L}\p{N}\p{M}_-]+(?:\.[\p{L}\p{N}\p{M}_-]+)+/gu;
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

const plainText = (text: string) => plainDigits(text.replace(/\p{Cf}/gu, "")).toLowerCase();
const countDigits = (text: string) => text.replace(/\D/g, "").length;
/** The part of a WhatsApp ID before its @ is a number, too. */
const withoutEmails = (text: string) => text.replace(/@s\.whatsapp\.net|@c\.us/g, " ").replace(EMAIL, ";");
/** Plain text, decoded up to four times. What can't be decoded counts as a space. */
const decoded = (text: string) => withoutEmails(plainText(readings(text).at(-1)!.replace(/%[0-9a-f]{2}/gi, " ")));

/** Every row of digits in a detail that is a number, an address or an account. */
const allNumbers = (text: string) => text.split("+").flatMap((part) => part.match(DIGITS) ?? []);

const NUMBER_IN_TEXT = /\p{Nd}(?:[\s\p{Pd}.()/]{0,4}\p{Nd})*/gu;
const YEAR = String.raw`(?:19|20)\d\d(?:\p{Pd}\d\d)?`;
const YEAR_FIRST = new RegExp(String.raw`^\D*${YEAR}(?!\d)`, "u");
const ONLY_YEARS = new RegExp(String.raw`^${YEAR}(?:\D+${YEAR})*$`, "u");
const YEARS_BESIDE = [new RegExp(String.raw`^${YEAR}[\s\p{Pd}.()/]+`, "u"), new RegExp(String.raw`[\s\p{Pd}.()/]+${YEAR}$`, "u")];

/** A number can end like a year. So it counts as it is, and also without the years when ten digits are left. */
function withAndWithoutYears(found: string): string[] {
  const all = [found];
  for (const year of YEARS_BESIDE) {
    let rest = all.at(-1)!.replace(year, "");
    while (rest !== all.at(-1) && countDigits(rest) >= 10) {
      all.push(rest);
      rest = rest.replace(year, "");
    }
  }
  return all;
}

/** The phone numbers in a text that can have years in it, too, such as a name. */
function numbersInText(text: string): string[] {
  return [...text.matchAll(NUMBER_IN_TEXT)].flatMap(({ 0: found, index }) => {
    const around = text.slice(Math.max(0, index - 1), index + found.length + 1);
    return withoutPrivateIdentifiers(around) === around ? [] : withAndWithoutYears(found);
  });
}

/** A messenger's page for a phone number. */
const NUMBER_PAGE = String.raw`(?<![\w-])(?:wa\.me(?::\d+)?/(?:c/|p/\d+/)?|(?:t|telegram|zalo)\.me(?::\d+)?/|signal\.me(?::\d+)?/?#p/)`;
/** An address with a phone number in it: such a page, or a parameter whose name ends with "phone". What follows is read up to the next part of the address. */
const NUMBER_ADDRESS = new RegExp(`(?:(${NUMBER_PAGE})|phone=)(?=([^?&#=]{0,99}))`, "gu");
/** One that ends within its number, or before it: "https://wa.me/1 555 010 0222". */
const NUMBER_START = new RegExp(String.raw`(?:${NUMBER_PAGE}|phone=)([\s\d\p{Pd}.()+/]*)$`, "u");
/** A name in a page's address, with digits joined to it and the pages below it. */
const HANDLE = /(?:(?<=^|\/)\+?[\d\p{Pd}]+)?(?:[\p{L}@]|_(?=[\p{L}\d]))[^\s,;|()+/]*(?:\/.*)?/gsu;

/** One number with the signs of `DIGITS` between its digits, or more than one with a plus sign, space or slash between them. Years count only when nothing else is there. */
function numbersWithSigns(text: string, hasName: boolean): string[] {
  const counts = (found: string) => !ONLY_YEARS.test(found) || (!hasName && countDigits(found) === countDigits(text));
  const parts = [text, ...["+", /\s/, "/"].flatMap((sign) => text.split(sign))];
  return parts.flatMap((part) => (part.match(DIGITS) ?? []).flatMap((digits) => withAndWithoutYears(digits).filter(counts)));
}

/** The phone numbers in the addresses of a channel, however the signs between their digits are written. */
function numbersInAddresses(text: string): string[] {
  return [...text.matchAll(/[^\s<>"]+/g)].flatMap(({ 0: written, index }) => {
    const address = decoded(written);
    const numbers = [...address.matchAll(NUMBER_ADDRESS)].flatMap(([, page, value = ""]) => {
      // Another address can follow behind a comma.
      const own = page ? value.replace(HANDLE, ";") : value.split(/[,;|]\s*(?=\p{L})/u)[0]!;
      return numbersWithSigns(own.replace(/[[\]]/g, " "), own !== value);
    });
    const start = NUMBER_START.exec(address)?.[1];
    if (start === undefined) return numbers;
    const end = index + written.length;
    const [rest] = /^[\s\d\p{Pd}.()+/]*/u.exec(decoded(text.slice(end, end + 200)))!;
    if (countDigits(start) >= 10 && YEAR_FIRST.test(rest)) return numbers;
    return [...numbers, ...numbersWithSigns(start + rest, !/\d/.test(start))];
  });
}

/** "Zalo:", or what else can stand before the plus sign. */
const LABEL = /^(?:[\p{L}/.]+:|[\p{L}.@]+(?=\+))/u;
/** A handle, an ID or the address of a page. A bare number of 14 or more digits counts as the ID of an account. */
const NO_NUMBER = /[\p{L}@#]|^[1-9]\d{13,}$/u;

/** The phone numbers that stand by themselves in a channel of any other kind. Words outside an address are read as written and decoded: an encoded space can also stand between two numbers. */
const numbersInChannel = (text: string) => [...numbersInAddresses(text), ...[(word: string) => word, decoded].flatMap((read) => numbersInText(
  text.replace(/(?<![\w+.-])[a-z][\w+.-]*:\/\/[^\s<>"]*/g, ";").replace(/[^\s,;|<>()[\]"']+/g, (written) => {
    const word = read(written);
    return NO_NUMBER.test(word.replace(LABEL, "")) ? ";" : word;
  }),
))];

type Stored = readonly (string | null | undefined)[];

/**
 * The email addresses and numbers in stored details of a contact. A number counts by its last eight digits, so the
 * country code normally doesn't matter. `names` can have years in them, and `channels` IDs and addresses of profiles, too.
 */
export function readPrivateValues(details: Stored, names: Stored = [], channels: Stored = []): PrivateValues {
  const emails = new Set<string>();
  const numbers = new Set<string>();
  for (const [stored, numbersIn] of [[details, allNumbers], [names, numbersInText], [channels, numbersInChannel]] as const) {
    for (const detail of stored) {
      if (!detail) continue;
      for (const [email] of readings(detail).flatMap((reading) => [...plainText(reading).matchAll(EMAIL)])) emails.add(email);
      for (const found of numbersIn(withoutEmails(plainText(detail)))) {
        const digits = found.replace(/\D/g, "");
        if (digits.length >= 7 && digits.length <= 15) numbers.add(digits.slice(-8));
      }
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
