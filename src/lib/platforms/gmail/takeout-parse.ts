import { createHash } from "node:crypto";
import { normalizeChannelValue } from "@/lib/db/channel-types";
import { parseCsv } from "@/lib/platforms/csv-records";
import { nameWords, takeoutNameKey } from "@/lib/platforms/gmail/name-words";

export { nameWords, takeoutNameKey };

/** Parsed contact row from Google Takeout vCard or Contacts CSV. */
export interface TakeoutContactRow {
  resourceId: string;
  firstName: string;
  lastName: string;
  displayName: string;
  email: string | null;
  /** Every email address of the card, to find its contact by. Only `email`, the first of them, is stored. */
  emails?: string[];
  phone: string | null;
  company: string | null;
  title: string | null;
  /** What versions up to 0.2.47 read from the same card, when it is something else: the department as the title, and escaped characters as they are written. */
  earlier?: { company: string; title: string };
  location: string | null;
  notes: string | null;
  /**
   * Only on a card with neither an id of its own nor an address in the first place. It is a known contact's when
   * one of these names (see `takeoutNameKey`) and one of these phone numbers are equal. The contact
   * gets all of the numbers, because a later card of the same person can have only one of them.
   */
  match?: { names: string[]; phones: string[] };
}

/** The parts of a name in the order they are read. */
type NameParts = Record<"prefix" | "first" | "middle" | "last" | "suffix", string>;

const joinName = (...parts: string[]) => parts.filter(Boolean).join(" ");

/** The full name of a card that doesn't write one itself. */
function fullNameOf({ prefix, first, middle, last, suffix }: NameParts): string {
  return first || last ? joinName(prefix, first, middle, last, suffix) : "";
}

/** Scripts that write a first and a last name without a space between them. */
const WITHOUT_SPACES = /^[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]+$/u;

/**
 * Whether one word of a name is the first and the last name written together, in either order, as in
 * "王伟". Never in other scripts, where such a word is another name: "Joan" isn't An Jo.
 */
export function isWrittenTogether(word: string, first: string, last: string): boolean {
  if (![first, last].every((part) => WITHOUT_SPACES.test(part)) || word.length < first.length + last.length) return false;
  return (word.startsWith(last) && word.endsWith(first)) || (word.startsWith(first) && word.endsWith(last));
}

/** Whether every one of these words is among the others, a word that comes twice also twice. */
export function hasWords(words: string[], wanted: string[]): boolean {
  const left = new Map<string, number>();
  for (const word of words) left.set(word, (left.get(word) ?? 0) + 1);
  return wanted.every((word) => {
    const count = left.get(word) ?? 0;
    left.set(word, count - 1);
    return count > 0;
  });
}

/**
 * The full name of a card, and the other way to write it when its shown name and its name fields say
 * the same: every part, with the given or the family name first, or written together as in "王伟".
 * Family members can share a phone number and differ only in a middle name or a suffix, so when the
 * shown name only leaves something out, the parts count, and when the two disagree, the shown name.
 */
function fullNames(shown: string, parts: NameParts): string[] {
  const { prefix, first, middle, last, suffix } = parts;
  const made = fullNameOf(parts);
  const together = last + first + middle;
  const orders = [
    made,
    joinName(prefix, last, first, middle, suffix),
    joinName(prefix, last, middle, first, suffix),
    ...(WITHOUT_SPACES.test(together) ? [joinName(prefix, together, suffix)] : []),
  ];
  const said = nameWords(shown);
  if (said && orders.some((order) => nameWords(order) === said)) return [shown, made];
  const madeWords = nameWords(made).split(" ");
  const shownWords = said.split(" ");
  const shownIsShorter = madeWords.length > shownWords.length && hasWords(madeWords, shownWords);
  return [shownIsShorter ? made : shown];
}

function unfoldVcardLines(text: string): string[] {
  const raw = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines: string[] = [];
  for (const line of raw.split("\n")) {
    if ((line.startsWith(" ") || line.startsWith("\t")) && lines.length > 0) {
      lines[lines.length - 1] += line.slice(1);
    } else {
      lines.push(line);
    }
  }
  return lines;
}

function parseVcardProperty(line: string): { key: string; value: string } | null {
  const colon = line.indexOf(":");
  if (colon === -1) return null;
  const left = line.slice(0, colon);
  const value = line.slice(colon + 1).trim();
  const key = left.split(";")[0]?.toUpperCase() ?? "";
  if (!key) return null;
  return { key, value };
}

/** A value without the backslashes that a vCard writes before some characters. */
const unescaped = (text: string) => text.replace(/\\([\\,;:n])/gi, (_, char: string) => (char.toLowerCase() === "n" ? "\n" : char)).trim();

/**
 * The first company of a card and the title there. `ORG` has the company in front, and departments behind it, which are no
 * title. A line with a label of its own is written as "item1.ORG". The plain ones come first. A title with the label
 * of another company belongs to that one.
 */
function readJob(props: Map<string, string[]>): Pick<TakeoutContactRow, "company" | "title" | "earlier"> {
  const read = (field: string) =>
    [...props]
      .flatMap(([key, [value = ""]]) => {
        const [, label = "", name] = /^(?:(ITEM\d+)\.)?(.+)$/.exec(key) ?? [];
        return name === field ? [{ label, value }] : [];
      })
      .sort((a, b) => Number(a.label !== "") - Number(b.label !== ""));
  const orgs = read("ORG");
  const titles = read("TITLE");
  const own = titles.find(({ label }) => label === orgs[0]?.label) ?? titles.find(({ label }) => orgs.every((org) => org.label !== label));
  const company = unescaped(/^(?:\\.|[^;])*/.exec(orgs[0]?.value ?? "")![0]);
  const [earlierCompany = "", department = ""] = (props.get("ORG")?.[0] ?? "").split(";").map((part) => part.trim());
  return {
    company: company || null,
    title: unescaped(own?.value ?? "") || null,
    ...(department || earlierCompany !== company ? { earlier: { company: earlierCompany, title: department } } : {}),
  };
}

function parseStructuredName(value: string): NameParts {
  const [last = "", first = "", middle = "", prefix = "", suffix = ""] = value.split(";").map((part) => part.trim());
  return { prefix, first, middle, last, suffix };
}

/** The phone numbers of a card as it writes them, by their normalized form. Text without a digit is none. */
function phoneNumbers(values: string[]): Map<string, string> {
  const numbers = new Map<string, string>();
  for (const value of values) {
    if (!/\d/.test(value)) continue;
    const normalized = normalizeChannelValue("phone", value);
    if (!numbers.has(normalized)) numbers.set(normalized, value.trim());
  }
  return numbers;
}

/** Email addresses without blanks and repetitions. */
function addresses(values: string[]): string[] {
  return [...new Set(values.flatMap((value) => value.trim().toLowerCase() || []))];
}

/**
 * What a card is recognized by when it is imported again: its own id, else its email address, else
 * its content, which is the full name and the phone numbers, or everything on the card when it has
 * no phone number. Never its place in the file: the card in the same place of another file is another
 * person. Earlier versions stored that place (`takeout:unknown-<n>`); no card gets such an id now.
 */
function recognition(card: {
  uid: string | null;
  /** The address in the first place. One that only stands behind it is no id: earlier versions didn't read it. */
  email: string | null;
  displayName: string;
  nameParts: NameParts;
  phones: Map<string, string>;
  /** Every value on the card, with the name of its field. */
  content: string[];
}): Pick<TakeoutContactRow, "resourceId" | "match"> {
  if (card.uid && !/^unknown-\d+$/.test(card.uid)) return { resourceId: `takeout:${card.uid}` };
  if (card.email) return { resourceId: `takeout:${card.email.toLowerCase()}` };

  const ways = fullNames(card.displayName, card.nameParts);
  const names = [...new Set(ways.map(takeoutNameKey))];
  const content = card.phones.size > 0 ? [...card.phones.keys()] : [...card.content];
  const hash = createHash("sha256")
    .update(JSON.stringify([names[0], content.sort()]))
    .digest("hex");
  return { resourceId: `takeout:card-${hash}`, match: { names, phones: [...card.phones.values()] } };
}

/** Parse one or more vCard blocks from Takeout export text. */
export function parseTakeoutVcards(text: string): TakeoutContactRow[] {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const blocks = normalized.split(/BEGIN:VCARD/i).slice(1);
  const rows: TakeoutContactRow[] = [];

  for (const block of blocks) {
    const body = block.split(/END:VCARD/i)[0] ?? "";
    const props = new Map<string, string[]>();
    const content: string[] = [];

    for (const unfolded of unfoldVcardLines(body)) {
      const line = unfolded.trim();
      // These say how and when the file was written, not who the card is.
      if (line && !/^(VERSION|PRODID|REV)[;:]/i.test(line)) content.push(line);
      const parsed = parseVcardProperty(line);
      if (!parsed || !parsed.value) continue;
      const existing = props.get(parsed.key) ?? [];
      existing.push(parsed.value);
      props.set(parsed.key, existing);
    }

    const fn = props.get("FN")?.[0] ?? "";
    const n = props.get("N")?.[0];
    const nameParts = parseStructuredName(n ?? "");
    const firstEmail =
      props.get("EMAIL")?.find(Boolean)?.toLowerCase() ??
      props.get("ITEM1.EMAIL")?.find(Boolean)?.toLowerCase() ??
      null;
    // An address with a label of its own is written as "item2.EMAIL", and that can be the only one.
    const emails = addresses([
      firstEmail ?? "",
      ...[...props].flatMap(([key, values]) => (/^(ITEM\d+\.)?EMAIL$/.test(key) ? values : [])),
    ]);
    const email = emails[0] ?? null;
    // A number with a label of its own is written as "item1.TEL". The plain ones come first.
    const phones = phoneNumbers([
      ...(props.get("TEL") ?? []),
      ...[...props].flatMap(([key, values]) => (/^ITEM\d+\.TEL$/.test(key) ? values : [])),
    ]);
    const location = props.get("ADR")?.[0]?.split(";").filter(Boolean).join(", ") ?? null;
    const notes = props.get("NOTE")?.[0] ?? null;
    const uid = props.get("UID")?.[0] ?? props.get("X-ABUID")?.[0] ?? null;

    const displayName =
      fn ||
      fullNameOf(nameParts) ||
      email ||
      "";

    if (!displayName && !email) continue;

    rows.push({
      ...recognition({
        uid,
        email: firstEmail,
        displayName,
        nameParts,
        phones,
        content,
      }),
      firstName: nameParts.first,
      lastName: nameParts.last,
      displayName: displayName || "Unknown",
      email,
      emails,
      phone: [...phones.values()][0] ?? null,
      ...readJob(props),
      location,
      notes,
    });
  }

  return rows;
}

/** Records with at least one non-blank cell, read with the shared CSV reader. */
function parseCsvRecords(text: string): string[][] {
  const rows: string[][] = [];
  for (const { fields } of parseCsv(text).records) {
    if (fields.some((value) => value.trim().length > 0)) rows.push(fields);
  }
  return rows;
}

/** Parse Google Contacts CSV export (Takeout or direct CSV). */
export function parseTakeoutContactsCsv(text: string): TakeoutContactRow[] {
  const records = parseCsvRecords(text);
  if (records.length < 2) return [];

  const headerFields = records[0]!;
  const colMap = new Map<string, number>();
  const phoneColumns: number[] = [];
  const emailColumns: number[] = [];
  for (let i = 0; i < headerFields.length; i++) {
    const name = headerFields[i].trim().toLowerCase();
    colMap.set(name, i);
    if (/^phone( \d+ - value)?$/.test(name)) phoneColumns.push(i);
    if (/^e-mail \d+ - value$/.test(name)) emailColumns.push(i);
  }

  const pick = (...names: string[]) => {
    for (const name of names) {
      const idx = colMap.get(name.toLowerCase());
      if (idx !== undefined) return (fields: string[]) => (fields[idx] ?? "").trim();
    }
    return () => "";
  };

  const getGiven = pick("given name", "first name");
  const getFamily = pick("family name", "last name");
  const getMiddle = pick("middle name", "additional name");
  const getPrefix = pick("name prefix");
  const getSuffix = pick("name suffix");
  const getName = pick("name");
  const getEmail = pick("e-mail 1 - value", "email", "e-mail address");
  const getOrg = pick(
    "organization 1 - name",
    "organization name",
    "organization",
    "company"
  );
  const getTitle = pick("organization 1 - title", "organization title", "title", "position");
  const getLocation = pick("address 1 - formatted", "location");

  const rows: TakeoutContactRow[] = [];

  for (let i = 1; i < records.length; i++) {
    const fields = records[i]!;
    const nameParts: NameParts = {
      prefix: getPrefix(fields),
      first: getGiven(fields),
      middle: getMiddle(fields),
      last: getFamily(fields),
      suffix: getSuffix(fields),
    };
    const firstEmail = getEmail(fields).toLowerCase() || null;
    const emails = addresses([firstEmail ?? "", ...emailColumns.map((idx) => fields[idx] ?? "")]);
    const email = emails[0] ?? null;
    const displayName = getName(fields) || fullNameOf(nameParts) || getEmail(fields) || email || "";

    if (!displayName && !email) continue;
    const phones = phoneNumbers(phoneColumns.map((idx) => fields[idx] ?? ""));

    rows.push({
      ...recognition({
        uid: null,
        email: firstEmail,
        displayName,
        nameParts,
        phones,
        content: [...colMap].flatMap(([name, idx]) => {
          const value = (fields[idx] ?? "").trim();
          return value ? [`${name}: ${value}`] : [];
        }),
      }),
      firstName: nameParts.first,
      lastName: nameParts.last,
      displayName: displayName || "Unknown",
      email,
      emails,
      phone: [...phones.values()][0] ?? null,
      company: getOrg(fields) || null,
      title: getTitle(fields) || null,
      location: getLocation(fields) || null,
      notes: null,
    });
  }

  return rows;
}

/** Parse Takeout text as vCard or Google Contacts CSV. */
export function parseTakeoutContactsText(text: string, fileName: string): TakeoutContactRow[] {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".csv")) {
    return parseTakeoutContactsCsv(text);
  }
  if (/BEGIN:VCARD/i.test(text)) {
    return parseTakeoutVcards(text);
  }
  return parseTakeoutContactsCsv(text);
}
