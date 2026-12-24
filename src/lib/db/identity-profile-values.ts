import { liftIdentityStatsFromPlatformData } from "@/lib/db/identity-stats";
import { profileValueOrNull } from "@/lib/db/queries/resolve-contact-profile";
import type { ContactIdentity, NewContactIdentity } from "@/lib/db/types";

/** The account columns a person or an agent can fill as well as the platform. */
export const PROFILE_VALUE_COLUMNS = ["headline", "bio", "location", "websiteUrl", "avatarUrl"] as const;
export type ProfileValueColumn = (typeof PROFILE_VALUE_COLUMNS)[number];

/**
 * Key in `platform_data` that says where each profile value came from (#754). Internal: it leaves
 * no API route or tool, and is ignored when a caller sends it.
 *
 * - text: the value Signals took from the platform. A column that still equals it was not changed
 *   here and follows the platform.
 * - null: a person or an agent decided the field here, typed or cleared. Nothing automatic writes it.
 * - missing: not known, for accounts stored by an earlier version.
 */
const NOTES_KEY = "signalsProfile";
/**
 * Beside the notes, the data itself as it was sent, when it is no JSON object and so can't take a
 * key: a list, a single value or text that is not JSON. Internal like the notes.
 */
const TEXT_KEY = "signalsProfileData";
type Notes = Partial<Record<ProfileValueColumn, string | null>>;

/** Picture addresses that only the platform itself hands out. They expire, so they must follow it. */
const PICTURE_HOSTS: Partial<Record<ContactIdentity["platform"], string>> = {
  x: "twimg.com",
  linkedin: "licdn.com",
};

function parseObject(json: string | null | undefined): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(json ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function readNotes(platformData: string | null | undefined): Notes {
  const stored = parseObject(platformData)?.[NOTES_KEY];
  const notes: Notes = {};
  if (!stored || typeof stored !== "object") return notes;
  for (const column of PROFILE_VALUE_COLUMNS) {
    const note = (stored as Record<string, unknown>)[column];
    if (note === null || typeof note === "string") notes[column] = note;
  }
  return notes;
}

/** Either key as text, or a JSON escape that could spell it. Lists run this on every account. */
const MAY_HOLD_NOTES = new RegExp(`${NOTES_KEY}|\\\\u`);

/**
 * The text of a JSON object without the internal keys. The rest stays as it is written: parsing it
 * and writing it again would round every number that is too long for JavaScript.
 */
function cutInternalKeys(json: string): string {
  const members: string[] = [];
  let depth = 0;
  let start = 0;
  let key: string | undefined;
  for (let i = 0; i < json.length; i++) {
    const char = json[i];
    if (char === '"') {
      const open = i;
      while (json[++i] !== '"') if (json[i] === "\\") i++;
      if (depth === 1) key ??= JSON.parse(json.slice(open, i + 1)) as string;
    } else if (char === "{" || char === "[") {
      if (++depth === 1) start = i + 1;
    } else if (depth === 1 && (char === "," || char === "}")) {
      if (key !== undefined && key !== NOTES_KEY && key !== TEXT_KEY) members.push(json.slice(start, i));
      key = undefined;
      start = i + 1;
      if (char === "}") break;
    } else if (char === "}" || char === "]") {
      depth--;
    }
  }
  return `{${members.join(",")}}`;
}

/** Stored text with the notes: at the end of a JSON object, else beside the data. */
function withNotes(platformData: string | null | undefined, notes: Notes): string {
  const data = parseObject(platformData);
  if (!data) return JSON.stringify({ [TEXT_KEY]: platformData, [NOTES_KEY]: notes });
  const added = `${JSON.stringify(NOTES_KEY)}:${JSON.stringify(notes)}}`;
  if (!platformData || Object.keys(data).length === 0) return `{${added}`;
  return `${platformData.slice(0, platformData.lastIndexOf("}"))},${added}`;
}

/** Data that a caller sends, without the internal keys. */
function withoutInternalKeys<T extends string | null | undefined>(platformData: T): T | string {
  if (!platformData || !MAY_HOLD_NOTES.test(platformData)) return platformData;
  const data = parseObject(platformData);
  if (!data || !(NOTES_KEY in data || TEXT_KEY in data)) return platformData;
  return cutInternalKeys(platformData);
}

/**
 * Stored `platform_data` without what Signals keeps in it: for everything that leaves the database
 * layer. Data that is no JSON object comes back as the text that was sent.
 */
export function publicPlatformData<T extends string | null | undefined>(platformData: T): T | string {
  if (!platformData || !MAY_HOLD_NOTES.test(platformData)) return platformData;
  const data = parseObject(platformData);
  const text = data && NOTES_KEY in data ? data[TEXT_KEY] : undefined;
  return typeof text === "string" ? text : withoutInternalKeys(platformData);
}

export function publicIdentity(identity: ContactIdentity): ContactIdentity {
  const platformData = publicPlatformData(identity.platformData);
  return platformData === identity.platformData ? identity : { ...identity, platformData };
}

/**
 * Whether the platform sent the text in this column, so that nobody here typed it. False when that
 * isn't known. Needs the account as stored: an answer of the API has no notes.
 */
export function isTextFromPlatform(stored: ContactIdentity, column: Exclude<ProfileValueColumn, "avatarUrl">): boolean {
  const notes = readNotes(stored.platformData);
  const sent = column in notes ? notes[column] : liftIdentityStatsFromPlatformData(stored.platformData)[column];
  return !!sent && sent === stored[column];
}

function isPlatformPicture(platform: ContactIdentity["platform"], url: string | null): boolean {
  const host = PICTURE_HOSTS[platform];
  if (!host || !url || !URL.canParse(url)) return false;
  const { hostname } = new URL(url);
  return hostname === host || hostname.endsWith(`.${host}`);
}

/**
 * The one rule for writing a profile value to an account. Every writer of these columns goes
 * through it, so none can bring a value over one that was typed or cleared here.
 *
 * Returns `data` with only the profile columns that may be written, and with the notes in
 * `platformData`. A column of `data` counts as set here, unless `fromPlatform` names it; a value
 * inside `data.platformData` always counts as sent by the platform, and as nothing when it is the
 * one already stored there.
 */
export function resolveProfileValues<T extends Partial<NewContactIdentity>>(
  stored: ContactIdentity | undefined,
  data: T,
  fromPlatform: readonly ProfileValueColumn[] = [],
): T {
  const notes = readNotes(stored?.platformData);
  const before = JSON.stringify(notes);
  const storedData = liftIdentityStatsFromPlatformData(stored?.platformData);
  const sentData = liftIdentityStatsFromPlatformData(data.platformData);
  const result: Partial<NewContactIdentity> = { ...data };

  for (const column of PROFILE_VALUE_COLUMNS) {
    const given = data[column];
    const current = profileValueOrNull(stored?.[column]);
    delete result[column];

    if (given !== undefined && !fromPlatform.includes(column)) {
      const value = profileValueOrNull(given);
      // Text of only spaces is no value (#754); "" is already empty and stays as sent.
      result[column] = given && column !== "avatarUrl" ? value : given;
      if (value !== current) notes[column] = null;
      continue;
    }

    // An earlier version stored what the platform sent only in its data. A picture there says
    // nothing: hydration kept one the account already had.
    const inData = storedData[column];
    if (!(column in notes) && inData && column !== "avatarUrl") notes[column] = inData;
    const note = notes[column];
    if (note === null) continue;
    if (note !== undefined && note !== current) {
      notes[column] = null;
      continue;
    }

    // Data that is only written back is no news: the column may hold a newer value by now.
    const inSent = sentData[column] === storedData[column] ? null : sentData[column];
    const sent = profileValueOrNull(given === undefined ? inSent : given);
    if (sent === null) continue;
    const isKnown =
      note !== undefined || current === null || current === sent ||
      (column === "avatarUrl" && stored !== undefined && isPlatformPicture(stored.platform, current));
    if (!isKnown) continue;
    result[column] = sent;
    notes[column] = sent;
  }

  const isNoted = JSON.stringify(notes) !== before;
  if (data.platformData === undefined && !isNoted) return result as T;
  const target = data.platformData === undefined
    ? publicPlatformData(stored?.platformData)
    : withoutInternalKeys(data.platformData);
  result.platformData = Object.keys(notes).length > 0 ? withNotes(target, notes) : target;
  return result as T;
}
