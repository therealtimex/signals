import {
  isRealName,
  isSameWord,
  isSplitAtFirstSpace,
  namesFit,
  readName,
  withoutPartner,
  type PersonName,
  type Reading,
} from "@/lib/platforms/gmail/same-person";
import { foldLatinLetters } from "./normalize";

/** Two contacts with the same account or handle, or with the same email address. */
export interface SharedClaim {
  a: string;
  b: string;
  by: "account" | "address";
}

/**
 * A name with the words of its entered first name (none when it was only typed as one), and all its words.
 * `entered` is the first and last name when there are both, and they aren't only the shown name split in two.
 */
interface KnownName {
  person: PersonName;
  first: string[];
  words: string[];
  shown: string;
  entered: string | null;
}

const wordsIn = (text: string | null | undefined) =>
  (text ?? "").normalize("NFKC").toLowerCase().split(/[^\p{L}\p{M}\p{N}'’]+/u).filter(Boolean);

function readWords(person: PersonName): KnownName {
  const isEntered = !!person.firstName && !!person.lastName && !isSplitAtFirstSpace(person);
  const first = isEntered ? wordsIn(person.firstName) : [];
  const entered = isEntered ? `${person.firstName} ${person.lastName}` : null;
  return { person, first, words: [...wordsIn(person.name), ...first], shown: person.name ?? "", entered };
}

const isInitialOf = (letter: string, word: string) => letter.length === 1 && foldLatinLetters(word).startsWith(foldLatinLetters(letter));

/** Whether an entered first name is missing in a name of two words or more. A single word is too short to tell. */
function lacksFirstName({ words }: KnownName, { first }: KnownName): boolean {
  if (first.length === 0 || words.length < 2) return false;
  return !first.some((mine) => words.some((word) => isSameWord(mine, word) || isInitialOf(mine, word) || isInitialOf(word, mine)));
}

/** What couples and families write before a last name alone: "Mrs. Hill" can be the wife of Bob Hill. */
const FORMS_OF_ADDRESS = new Set(["mr", "mrs", "ms", "miss", "sir", "dame"]);

/** Whether one name is "Mrs. Hill" and the other one has a first name, but no title. */
const isOnlyAddressed = (one: Reading, other: Reading) =>
  !!one.title && FORMS_OF_ADDRESS.has(one.title) && one.words.length === 1 && !other.title && other.words.length > 1;

/** "Alice & Bob Hill" or "Alice and Bob Hill". A capital Y is an initial, a small one the Spanish "and". */
const isOfTwoPeople = (name: string) => /\S\s*[&+/]\s*\S/.test(name.normalize("NFKC")) || /\S\s+(?:[Aa]nd|AND|und|u\.|et|và|y)\s+\S/u.test(name);

/**
 * Whether something in two names that fit speaks against one person. An import only finds the contact of a
 * card that way, but a merge is for good, so a person decides about: another title, "Jr." on one side only,
 * a name of two people, and different words on both sides, such as another last name after the same first name.
 */
function hasDoubt(a: string, b: string): boolean {
  const [left, right] = [readName(a), readName(b)];
  if (left.generation !== right.generation) return true;
  if (left.title && right.title && left.title !== right.title) return true;
  if (isOnlyAddressed(left, right) || isOnlyAddressed(right, left)) return true;

  const rest = withoutPartner(left.words, right.words);
  if (isOfTwoPeople(a) || isOfTwoPeople(b)) return rest.left.length > 0 || rest.right.length > 0;
  return rest.left.length > 0 && rest.right.length > 0 && rest.left.join("") !== rest.right.join("");
}

/**
 * Whether two names can be one person's. The imports take a contact shown as "Müller" for any of the
 * Müllers. Here its entered first name Robert counts too, so it isn't Christine: a merge is for good.
 */
function canBeOne(a: KnownName, b: KnownName): boolean {
  if (lacksFirstName(a, b) || lacksFirstName(b, a)) return false;
  if (hasDoubt(a.shown, b.shown)) return false;
  // Shown and entered can differ on one contact, as in "Bob Hill Jr." entered as Bob and Hill. So an entered name is
  // only compared with a shown one when the other contact has nothing else.
  if (hasDoubt(a.entered ?? a.shown, b.entered ?? b.shown)) return false;
  return namesFit(a.person, b.person) || namesFit(b.person, a.person);
}

/**
 * Whether two contacts can be one person by all names known of them: their own, and those of the
 * contacts that were merged into them. A contact without any fits everybody, and one of which `namesOf`
 * can't tell who it is (null) fits nobody. It takes every name and not just one, because "A. Hill",
 * who took over Alice Hill, isn't Anna Hill.
 */
export function createNameCheck(namesOf: (contactId: string) => PersonName[] | null): (a: string, b: string) => boolean {
  const known = new Map<string, KnownName[] | null>();
  const checked = new Map<string, boolean>();
  const realNames = (id: string) => {
    if (!known.has(id)) known.set(id, namesOf(id)?.flatMap((person) => withRealName(person).map(readWords)) ?? null);
    return known.get(id)!;
  };
  return (a, b) => {
    const key = a < b ? `${a} ${b}` : `${b} ${a}`;
    if (!checked.has(key)) {
      const [mine, theirs] = [realNames(a), realNames(b)];
      checked.set(key, !!mine && !!theirs && mine.every((one) => theirs.every((other) => canBeOne(one, other))));
    }
    return checked.get(key)!;
  };
}

/** The name as it can be compared, or nothing when it is empty, "Unknown" or an email address. */
function withRealName({ name, firstName, lastName }: PersonName): PersonName[] {
  if (isRealName(name)) return [{ name, firstName, lastName }];
  const known = { firstName: isRealName(firstName) ? firstName : "", lastName: isRealName(lastName) ? lastName : "" };
  const full = [known.firstName, known.lastName].filter(Boolean).join(" ");
  return full ? [{ name: full, ...known }] : [];
}

/** Puts everything that is linked, also through others, into one group. */
export function groupLinked<T>(all: Iterable<T>, links: Iterable<readonly [T, T]>): T[][] {
  const linked = new Map<T, T[]>([...all].map((one) => [one, []]));
  for (const [a, b] of links) {
    linked.get(a)!.push(b);
    linked.get(b)!.push(a);
  }
  const groups: T[][] = [];
  const seen = new Set<T>();
  for (const start of linked.keys()) {
    if (seen.has(start)) continue;
    seen.add(start);
    const group = [start];
    // The group grows while it is read.
    for (const one of group) {
      for (const next of linked.get(one)!) {
        if (seen.has(next)) continue;
        seen.add(next);
        group.push(next);
      }
    }
    groups.push(group);
  }
  return groups;
}

/**
 * Says for contacts with something in common which of them are certainly one person: two contacts are
 * when the returned function gives the same part for both.
 *
 * The same account is proof whatever the names are. The same address is proof only when the names fit.
 * That can make a chain: a contact without a name fits Alice and Bob. When not every two in a chain
 * fit, only those stay together that fit the same others in it. So the result doesn't depend on the
 * order, and merging a part changes nothing for the rest.
 */
export function findCertainParts(claims: SharedClaim[], fits: (a: string, b: string) => boolean): (contactId: string) => number {
  const contacts = new Set(claims.flatMap(({ a, b }) => [a, b]));
  const byAccount = claims.flatMap(({ a, b, by }) => (by === "account" ? [[a, b] as const] : []));
  // One unit is everybody with the same account.
  const units = groupLinked(contacts, byAccount);
  const unitOf = new Map(units.flatMap((unit) => unit.map((id) => [id, unit] as const)));

  const unitsFit = (left: string[], right: string[]) => left === right || left.every((a) => right.every((b) => fits(a, b)));
  const links = claims.flatMap(({ a, b, by }) => {
    const [left, right] = [unitOf.get(a)!, unitOf.get(b)!];
    return by === "address" && left !== right && unitsFit(left, right) ? [[left, right] as const] : [];
  });

  const partOf = new Map<string, number>();
  let parts = 0;
  const keepTogether = (group: string[][]) => {
    parts += 1;
    for (const id of group.flat()) partOf.set(id, parts);
  };
  const fitsInChain = new Map<string[], string>();
  for (const chain of groupLinked(units, links)) {
    for (const unit of chain) {
      fitsInChain.set(unit, chain.map((other) => (unitsFit(unit, other) ? "1" : "0")).join(""));
    }
    if (chain.every((unit) => !fitsInChain.get(unit)!.includes("0"))) {
      keepTogether(chain);
      continue;
    }
    const inChain = new Set(chain);
    const alike = links.filter(([left, right]) => inChain.has(left) && fitsInChain.get(left) === fitsInChain.get(right));
    groupLinked(chain, alike).forEach(keepTogether);
  }
  return (contactId) => partOf.get(contactId)!;
}
