import { foldLatinLetters } from "@/lib/contacts/dedupe/normalize";
import { FAMILY_NAMES_IN_FRONT, isRealName, saysLess, withoutCredentials, type PersonName } from "@/lib/platforms/gmail/same-person";

const IN_CHARACTERS = /^[\p{Script=Han}\p{Script=Hangul}]/u;

/** The full name: the shown one, or the first and last name when they say more. */
function longerName({ name, firstName, lastName }: PersonName): string {
  const parts = [firstName, lastName].filter(isRealName).join(" ").trim();
  const shown = isRealName(name) ? name!.trim() : "";
  return shown && !(parts && saysLess({ name: shown }, { name: parts })) ? shown : parts;
}

/**
 * Whether a first name can be the family name: its first word is a usual one that stands in front, as in Nguyễn Văn Đức,
 * it is what stands before the comma of "Hill, Bob", or it begins a name in Chinese or Korean characters.
 */
function mayBeFamilyName(first: string, full: string): boolean {
  return (
    FAMILY_NAMES_IN_FRONT.has(foldLatinLetters(first.split(/\s+/)[0]!)) ||
    first.endsWith(",") ||
    (IN_CHARACTERS.test(first) && full.startsWith(first))
  );
}

/**
 * The name for a text to or about a person (#846): the first name, or the full name when the first name may be the
 * family name. Which word is the given name is never guessed. The full name comes without the credentials behind its
 * comma: "Kim Hill, MBA" is Kim Hill. Null when the contact has no name.
 */
export function greetingName(person: PersonName): string | null {
  const first = person.firstName?.trim();
  if (!first) return person.name?.trim() || null;
  const full = longerName(person);
  if (!full || !mayBeFamilyName(first, full)) return first;
  return withoutCredentials(full) || (isRealName(first) ? first : null);
}
