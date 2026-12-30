import { foldLatinLetters } from "@/lib/contacts/dedupe/normalize";
import { nameWords } from "@/lib/platforms/gmail/name-words";

/** A full name with its first and last name, as far as a card or a contact has them. */
export type PersonName = { name?: string | null; firstName?: string | null; lastName?: string | null };

/**
 * How much of a name is compared: its first words, with at most so many letters. The sender of a mail chooses the name in it, and
 * comparing two names takes every word of one with every word of the other, so long ones could stop the app for seconds. The name
 * itself is stored as it is. The cleanup, whose merges are for good, reads names in full (`readName`).
 */
const COMPARED = { words: 12, letters: 200 };
const WORD = /[\p{Script=Han}\p{Script=Hangul}]|(?:(?![\p{Script=Han}\p{Script=Hangul}])[\p{L}\p{M}\p{N}])+/gu;

/** The part of a text that is compared; the text itself unless it is very long. */
function startOf<T extends string | null | undefined>(text: T): T | string {
  if (!text) return text;
  // One letter can stand for a whole phrase, so it is cut again after that is written out.
  const start = text.slice(0, COMPARED.letters).normalize("NFKC").slice(0, COMPARED.letters);
  const words = [...start.matchAll(WORD)];
  if (words.length > COMPARED.words) return start.slice(0, words[COMPARED.words]!.index).trim();
  return text.length > COMPARED.letters ? start : text;
}

/** `startOf` with `simpleTitles`. */
function beginningOf<T extends string | null | undefined>(text: T): T | string {
  const start = startOf(text);
  return start ? simpleTitles(start) : start;
}

const asItStands = ({ name, firstName, lastName }: PersonName): PersonName => ({ name: startOf(name), firstName: startOf(firstName), lastName: startOf(lastName) });

function comparable(person: PersonName): PersonName {
  const name = beginningOf(person.name);
  // "Prof. Dr. Alice Hill", split at its first space, isn't Prof. of the family "Dr. Alice Hill".
  if (name && TITLES_IN_FRONT.test(person.name!) && isSplitAtFirstSpace(person)) {
    const at = name.indexOf(" ");
    return { name, firstName: name.slice(0, at), lastName: name.slice(at + 1) };
  }
  return { name, firstName: beginningOf(person.firstName), lastName: beginningOf(person.lastName) };
}

const HONORIFICS = new Set(["mr", "mrs", "ms", "miss", "dr", "prof", "sir", "dame", "rev"]);
/** These tell a parent from a child; "PhD" and the like don't tell anybody apart. */
const GENERATIONS = new Set(["jr", "junior", "sr", "senior", "ii", "iii", "iv"]);
const TITLES_BEHIND = new Set(["phd", "md", "mba", "esq"]);

const TITLE = `(?:${[...HONORIFICS].join("|")})\\.?`;
const TITLE_BEFORE_COMMA = new RegExp(`^\\s*${TITLE}\\s+(?=[^,]*,)`, "iu");
const TITLES_IN_FRONT = new RegExp(`^\\s*(?:${TITLE}\\s+)+(?=${TITLE}\\s)`, "iu");

/**
 * A name with one title in front, not several as in "Prof. Dr. Alice Hill", and with "PhD" for "Ph.D.". Not in `readName`,
 * because the cleanup uses that too.
 */
export const simpleTitles = (name: string): string =>
  name.replace(TITLES_IN_FRONT, "").replace(/(?<![\p{L}\p{M}])ph\.\s?d(?![\p{L}\p{M}])\.?/iu, "PhD");

/**
 * Usual Vietnamese, Chinese and Korean family names, without accents. Google often takes "Nguyễn Văn"
 * for the first name of Nguyễn Văn Đức. So two people whose first names are both "Nguyễn Văn" can be
 * brothers. A given name that is on the list by accident only costs an extra contact.
 */
export const FAMILY_NAMES_IN_FRONT = new Set(
  ("nguyen tran le pham huynh hoang phan vu vo dang bui do ho ngo duong ly dinh trinh truong doan luong mai dao ha cao lam ta to " +
    "phung vuong luu thai quach trieu chau hua nghiem tong dam la kieu tu luc mac ton thach quan khong " +
    "wang li zhang liu chen yang huang zhao wu zhou xu sun ma zhu hu guo he lin gao luo zheng liang xie tang deng feng peng zeng xiao " +
    "yu dong cheng yuan pan cai jiang shen lu wei su ye du fu cui ren wong chan cheung leung lau tan " +
    "kim lee park choi jung jeong kang cho yoon jang lim han oh seo shin kwon hwang ahn song hong " +
    "yoo ryu jeon ko moon son bae baek heo nam noh").split(" "),
);

/**
 * The names of that list that are hardly used outside Vietnam. There the last word of the first name is
 * the one that counts. Names such as Lee, Mai, Hà, Hồ or Lý are missing, because they are usual elsewhere too.
 */
export const VIETNAMESE_FAMILY_NAMES = new Set(
  ("nguyen tran le pham huynh hoang phan vu vo dang bui do ngo duong dinh trinh truong doan luong " +
    "phung vuong luu quach trieu nghiem").split(" "),
);

/** The names on these lists that are as usual as a first or a middle name in Vietnam: Nguyễn Huy Hoàng, Trần Đình Nam, Lê Kim Anh. */
const ALSO_GIVEN_NAMES = new Set("hoang vu duong dinh dang truong kim hong".split(" "));

/** "Dr." or "Mrs": in front of a name, and no part of it. */
export const isTitle = (word: string) => HONORIFICS.has(word);

/** "Jr." or "PhD": behind a name, and no part of it. */
export const isAddition = (word: string) => GENERATIONS.has(word) || TITLES_BEHIND.has(word);

const CHARACTER = /^[\p{Script=Han}\p{Script=Hangul}]$/u;

/** The words of a name, where every Chinese or Korean character counts as one. "O'Brien" is one word. */
function wordsOf(name: string | null | undefined): string[] {
  const apart = (name ?? "")
    .normalize("NFKC")
    .replace(/(?<=\p{L})['’](?=\p{L})/gu, "")
    .replace(/[\p{Script=Han}\p{Script=Hangul}]/gu, " $& ");
  return nameWords(apart).split(" ").filter(Boolean);
}

/** The words of a name in the order they are spoken: "Smith-Jones, Bob A" is Bob A Smith Jones, but "Bob Hill, Jr." stays. */
function spokenWords(name: string | null | undefined): string[] {
  const [front = [], ...others] = (name ?? "").split(",").map(wordsOf);
  const behind = others.flat();
  const words = [...front, ...behind];
  if (front.length === 0 || front.every((word) => CHARACTER.test(word)) || behind.every(isAddition)) return words;
  return [...[...behind, ...front].filter((word) => !isAddition(word)), ...words.filter(isAddition)];
}

/** `text` is what was read; empty when no single text says it. */
export type Reading = { text: string; words: string[]; title?: string; generation: string | null };

/** A name without a title in front and the additions behind it. */
export function readName(name: string | null | undefined): Reading {
  let words = spokenWords(name);
  let generation: string | null = null;
  const title = words.length > 1 && isTitle(words[0]!) ? words[0] : undefined;
  if (title) words = words.slice(1);
  while (words.length > 1 && isAddition(words.at(-1)!)) {
    const last = words.at(-1)!;
    if (GENERATIONS.has(last)) generation = last.replace("junior", "jr").replace("senior", "sr");
    words = words.slice(0, -1);
  }
  return { text: name ?? "", words, title, generation };
}

/**
 * How many words of a name say who it is. A title, a suffix, an initial, a number and an emoji don't, so "Mr. Hill",
 * "Hill Jr." and "Jane 😀" have one. So does a name in Chinese or Korean characters without a space.
 */
export function countFullWords(fullName: string): number {
  const name = beginningOf(fullName);
  const { words } = readName(name);
  const kept = new Set(words.slice(Math.max(words.findIndex((word) => !isTitle(word)), 0)));
  const isFull = (text: string) => (text.match(/\p{L}/gu) ?? []).length > 1 && readName(text).words.every((word) => kept.has(word));
  return name.split(/[\s,.]+/).filter(isFull).length;
}

const letters = (word: string) => word.normalize("NFD").match(/\P{M}\p{M}*/gu) ?? [];

/** The same word with accents missing on one side: "Duc" is "Đức". "Hà" and "Hạ" are two names. */
function sameButForMissingAccents(a: string, b: string): boolean {
  if (foldLatinLetters(a) !== foldLatinLetters(b)) return false;
  const [left, right] = [letters(a), letters(b)];
  if (left.length !== right.length) return true;
  return left.every((letter, i) => {
    const [mine, other] = [new Set([...letter].slice(1)), new Set([...right[i]!].slice(1))];
    return mine.isSubsetOf(other) || other.isSubsetOf(mine);
  });
}

/** How a word sounds when a silent h, a doubled letter or c and k make the only difference: Jon and John. */
export function spellingKey(word: string): string {
  return word
    .replace(/(?<=[aeiouy])h(?![aeiouy])/g, "")
    .replace(/c(?!h)/g, "k")
    .replace(/(.)\1+/g, "$1");
}

/** Whether two words of names are the same one, also in another spelling. Short forms such as Bob are not. */
export function isSameWord(a: string, b: string): boolean {
  if (a === b || sameButForMissingAccents(a, b)) return true;
  const plain = [a, b].every((word) => /^[a-z]{3,}$/.test(word));
  return plain && spellingKey(a) === spellingKey(b);
}

const isInitial = (word: string) => word.length === 1 && !CHARACTER.test(word);

/** Whether a word can begin with this letter. "Đ" isn't the D of Dũng: a word with accents says how it begins. */
function canBeginWith(word: string, letter: string): boolean {
  const plain = foldLatinLetters(letter);
  if (!foldLatinLetters(word).startsWith(plain)) return false;
  return letter === plain || word.startsWith(letter) || foldLatinLetters(word) === word;
}

/** Whether one of two words is a single letter that the other one begins with. */
const isInitialOfOther = (a: string, b: string) => (isInitial(a) && canBeginWith(b, a)) || (isInitial(b) && canBeginWith(a, b));

const FULL_WORDS = [
  (a: string, b: string) => a === b && !isInitial(a),
  (a: string, b: string) => !isInitial(a) && !isInitial(b) && isSameWord(a, b),
];

/** For every word on the left the place of its partner on the right, or -1. No word has two partners. */
function pairWords(left: string[], right: string[], rules: ((a: string, b: string) => boolean)[], pairs = left.map(() => -1)): number[] {
  const found = [...pairs];
  const taken = new Set(found);
  for (const isPair of rules) {
    left.forEach((word, i) => {
      if (found[i]! >= 0) return;
      found[i] = right.findIndex((other, at) => !taken.has(at) && isPair(word, other));
      taken.add(found[i]!);
    });
  }
  return found;
}

/** The words of each side that have no partner on the other one. */
export function withoutPartner(left: string[], right: string[], rules = [...FULL_WORDS, isInitialOfOther]): { left: string[]; right: string[] } {
  const pairs = pairWords(left, right, rules);
  const taken = new Set(pairs);
  return { left: left.filter((_, i) => pairs[i]! < 0), right: right.filter((_, at) => !taken.has(at)) };
}

const hasAll = (words: string[], wanted: string[]) => withoutPartner(words, wanted).right.length === 0;

/** What stands in the place of a name: what Signals writes for nothing, or an email address. */
const isPlaceholder = (text: string) => text === "Unknown" || /^\S+@\S+$/.test(text);

/** Not a name of a person: nothing, or what stands in its place. */
export function isRealName(name: string | null | undefined): boolean {
  const text = (name ?? "").trim();
  return /[\p{L}\p{N}]/u.test(text) && !isPlaceholder(text);
}

/** A first or last name. An address or "Unknown" in its place is a missing one. */
export function nameField(value: string | null | undefined): string | undefined {
  const text = value?.trim();
  return text && !isPlaceholder(text) ? value! : undefined;
}

/** The full name of a card or a contact: the shown one, or its first and last name when it shows none, such as only its address. Empty when none of them is a name. */
export const fullNameOf = ({ name, firstName, lastName }: PersonName): string =>
  isRealName(name) ? name! : [firstName, lastName].filter(isRealName).join(" ");

/**
 * The name of a card without what only stands in the place of a name. With an address as the first name, Google
 * shows "home@example.com Hill", and that is only the last name.
 */
export function cleanCardName({ name, firstName, lastName }: PersonName): { name: string; firstName?: string; lastName?: string } {
  const parts = { firstName: nameField(firstName), lastName: nameField(lastName) };
  const notNames = new Set([firstName, lastName].flatMap((part) => (part?.trim() && !nameField(part) ? [part.trim()] : [])));
  if (notNames.size === 0) return { name: fullNameOf({ name, ...parts }) || (name ?? ""), ...parts };
  const words = (name ?? "").split(/\s+/).filter((word) => word && !notNames.has(word.replace(/,$/, "")));
  const shown = words.join(" ").replace(/,$/, "") || [...notNames][0]!;
  return { name: fullNameOf({ name: shown, ...parts }) || shown, ...parts };
}

/** Whether a card has any name, shown or in its fields. */
export function hasRealName(card: PersonName): boolean {
  return isRealName(fullNameOf(card));
}

/**
 * Whether a name says the first and the last name, as far as can be seen, shown or in its fields. "Hill", "Mr. Hill",
 * "A. Hill" and the last name "van Berg" alone don't, so each of them is the name of several people.
 */
export function hasFullName(fullPerson: PersonName): boolean {
  const person = comparable(fullPerson);
  const shown = fullNameOf(person);
  const parts = [person.firstName, person.lastName].filter(isRealName).join(" ");
  const isOnlyLast = !isRealName(person.firstName) && parts !== "" && readName(shown).words.join(" ") === readName(parts).words.join(" ");
  return !isOnlyLast && [shown, parts].some((name) => countFullWords(name) > 1);
}

/**
 * Whether a name says less than another one: it has only the first letter of one of the other's words, or fewer words,
 * and no word of its own. "Hill", "Mrs. Hill" and "A. Hill" say less than "Alice Hill", and "王" less than "王伟".
 * "Alice H. King" is a new name. But when the first name is only a letter, a new word doesn't make up for it: with
 * "A. King" in place of Alice Hill, the contact could be Anna King's.
 */
export function saysLess(name: PersonName, other: PersonName): boolean {
  const [less, more] = [name, other].map((one) => readName(beginningOf(fullNameOf(one))).words) as [string[], string[]];
  const [inFull, rest] = [withoutPartner(less, more, FULL_WORDS), withoutPartner(less, more)];
  const written = ({ right }: typeof rest) => right.filter((word) => !isInitial(word)).length;
  const [first] = less;
  if (!first || (!inFull.left.every(isInitial) && !isInitial(first))) return false;
  return written(inFull) > written(rest) || (rest.left.length === 0 && rest.right.length > 0);
}

/** The first and the last name Signals makes of a full name, split at its first space. */
export function isSplitAtFirstSpace({ name, firstName, lastName }: PersonName): boolean {
  const spaces = (text: string) => text.normalize("NFC").replace(/\s+/g, " ").trim();
  const first = spaces(firstName ?? "");
  return first !== "" && !first.includes(" ") && spaces(`${first} ${lastName ?? ""}`) === spaces(name ?? "");
}

/**
 * The given name of a contact, as far as it is known. The full name counts, because a correction by
 * hand can change only that one. When it was split by a guess, the given name is the first word, or
 * what follows the first word of a Chinese or Korean name.
 */
function givenWords(contact: PersonName, words: string[]): string[] {
  const first = wordsOf(contact.firstName);
  if (first.length > 0 && !isSplitAtFirstSpace(contact) && hasAll(words, first) && first.length < words.length) return first;
  if (words.every((word) => CHARACTER.test(word))) return words.slice(1);
  return words.slice(0, 1);
}

/**
 * A full name with the words written out that its first and last name have in full: "B. Hill" with the
 * first name Bob is Bob Hill, so it can't be Brian. Other words stay, because they can be a correction.
 */
function writtenOut(reading: Reading, { firstName, lastName }: PersonName): Reading {
  const { words, generation } = reading;
  const parts = readName([firstName, lastName].filter(Boolean).join(" "));
  const pairs = pairWords(words, parts.words, [...FULL_WORDS, isInitialOfOther]);
  const isShortened = words.length === parts.words.length && !pairs.includes(-1);
  const first = wordsOf(firstName)[0];
  const full = words.map((word, i) => {
    if (!isInitial(word)) return word;
    if (isShortened) return parts.words[pairs[i]!]!;
    return i === 0 && first && isInitialOfOther(word, first) ? first : word;
  });
  if (full.every((word, i) => word === words[i])) return reading;
  return { text: isShortened ? parts.text : "", words: full, generation };
}

/** The ways to read a card's name: what it shows, its first and last name, or both when neither has all of the other. */
function readCard(card: PersonName): Reading[] {
  const shown = isRealName(card.name) ? writtenOut(readName(card.name), card) : null;
  const parts = readName([card.firstName, card.lastName].filter(Boolean).join(" "));
  if (!shown) return parts.words.length > 0 ? [parts] : [];
  if (parts.words.length === 0 || hasAll(shown.words, parts.words)) return [shown];
  // A shown name that only leaves something out says less than the parts: "Hill" is any of the Hills.
  if (hasAll(parts.words, shown.words)) return [{ ...parts, generation: shown.generation ?? parts.generation }];
  return [shown, parts];
}

/**
 * Where the given name can stand in the words of a name. `isSure` says that it was entered or sent
 * separately, `isOpen` that several words follow a family name in front, so that any of them can be
 * it, and `isOnlyFamily` that there is none: the name is only a family name.
 */
type Given = { places: number[]; isSure?: boolean; isOpen?: boolean; isOnlyFamily?: boolean };

const isUsualFamily = (word: string | undefined) => !!word && FAMILY_NAMES_IN_FRONT.has(foldLatinLetters(word));

/** What the family name of somebody is, or can be when it isn't known separately. */
function familyWords(name: PersonName, words: string[], isGuess: boolean): string[] {
  if (words.length < 2) return [];
  const [first, last] = [wordsOf(name.firstName), wordsOf(name.lastName)];
  // Google can split Nguyễn Văn Đức at either space. Then its first or its last name has two words.
  const isInFront = first.length === 1 && last.length > 1 ? !isGuess || !isUsualFamily(words.at(-1)) : isGuess || first.length > 1;
  if (isUsualFamily(words[0]) && isInFront && (last.length > 1 || !isUsualFamily(words.at(-1)))) return words.slice(0, 1);
  return isGuess ? words.slice(-1) : last;
}

/**
 * Finds the given name. When it isn't known separately, the first word counts, unless that can be the
 * family name: a usual one such as Nguyễn, or the last name of the other person. Then the given name
 * stands behind it.
 */
function readGiven(name: PersonName, { text, words }: Reading, otherFamily: string[], isGuess: boolean): Given {
  const [front, end] = [words[0]!, words.length - 1];
  const [first, last] = [wordsOf(name.firstName), wordsOf(name.lastName)];
  if (first.length === 0 && end === 0 && hasAll(last, words)) return { places: [], isSure: true, isOnlyFamily: true };

  if (first.length > 0 && !isGuess) {
    const at = words.findIndex((word) => isSameWord(word, first[0]!));
    // In front it can be the family name in the wrong field. But a wrong split leaves no word out, as (Hà, Nguyễn) does for "Hà Thu Nguyễn".
    const hasMiddle = last.length > 0 && first.length + last.length < words.length && isSameWord(last.at(-1)!, words[end]!);
    const isClear = at > 0 || first.length === words.length || !(isUsualFamily(front) || CHARACTER.test(front)) || (hasMiddle && !CHARACTER.test(front));
    // Every character of a Chinese or Korean name counts, and only the first word of the others.
    const count = CHARACTER.test(first[0]!) ? first.length : 1;
    if (at >= 0 && isClear) return { places: words.map((_, i) => i).slice(at, at + count), isSure: true };
  }
  // "Nguyễn, Đức H.": the comma says which one is the family name.
  const isReordered = text.includes(",") && wordsOf(text)[0] !== front;
  if (isReordered && !isInitial(front) && words.slice(1, -1).every(isInitial)) return { places: [0], isSure: true };

  const isOthersLast = (word: string) => !isInitial(word) && otherFamily.some((family) => isSameWord(family, word));
  if (end === 0) return { places: [0], isOnlyFamily: isOthersLast(front) };
  const canEndWithFamily = isUsualFamily(words[end]) || isOthersLast(words[end]!);
  if (CHARACTER.test(front)) {
    // Written apart, the family name can be the last one too: "伟 王".
    const isApart = last.length > 0 && isSplitAtFirstSpace(name);
    return { places: words.map((_, i) => i).slice(canEndWithFamily || isApart ? 0 : 1) };
  }
  const isOpen = end > 1;
  if (isUsualFamily(front)) return { places: canEndWithFamily ? [0, end] : [end], isOpen };
  // The other side's last name can have several words, such as van Berg, or a middle name in front, such as Ann Hill.
  const isWholeFamily = (count: number) =>
    count <= otherFamily.length && otherFamily.slice(-count).every((family, i) => !isInitial(family) && isSameWord(family, words[i]!));
  const behind = words.findLastIndex((_, count) => count > 0 && isWholeFamily(count));
  return behind > 0 ? { places: [behind], isOpen: behind < end } : { places: [0] };
}

/** Whether a name typed as one is somebody's family name and then the whole first name: "Nguyễn Hà Anh" for Hà Anh, Nguyễn. */
function isFamilyThenFirst(typed: string[], { firstName, lastName }: PersonName): boolean {
  const [first, last] = [wordsOf(firstName), wordsOf(lastName)];
  const words = [...last, ...first];
  return first.length > 0 && last.length > 0 && words.length === typed.length && words.every((word, i) => isSameWord(word, typed[i]!));
}

/** Whether both names have the same words in the same order. Then they fit, also when a letter in them could stand for several words. */
const isSameInOrder = (left: string[], right: string[]) =>
  left.length === right.length && left.every((word, i) => word === right[i] || (!isInitial(word) && !isInitial(right[i]!) && isSameWord(word, right[i]!)));

/**
 * Whether the other name has the same last name and another first name, so that it is somebody else:
 * "Kim Hill" for Lee Kim, Hill. Only for a first and a last name that were entered or sent separately.
 * `other` is null when those of the other name are a guess; then its words have to say it.
 */
function hasOtherFirstName({ firstName, lastName }: PersonName, words: string[], other: PersonName | null, others: string[]): boolean {
  const [first, last] = [wordsOf(firstName)[0], wordsOf(lastName)];
  if (!first || last.length === 0) return false;
  // An initial says it only in front: "Kim H. Lee" isn't Hà K., Lee.
  const has = (name: string[], wanted: string) => name.some((word, i) => word === wanted || isSameWord(word, wanted) || (i === 0 && isInitialOfOther(word, wanted)));
  const isLast = (name: string[]) => name.length === last.length && last.every((word, i) => isSameWord(word, name[i]!));
  // Somebody who corrects only the full name leaves another name in the fields.
  if (!has(words, first)) return false;
  const theirs = wordsOf(other?.firstName)[0];
  if (theirs && isLast(wordsOf(other?.lastName)) && has(others, theirs)) return !has([theirs], first);
  return others.length > last.length && isLast(others.slice(-last.length)) && !has(others, first);
}

/** The family name and the last word of the first name, for every way to read a name with a Vietnamese family name. */
function vietnameseNames(name: PersonName, { text, words }: Reading, isGuess: boolean): { family: string; given: string }[] {
  const isFamily = (word: string | undefined) => !!word && VIETNAMESE_FAMILY_NAMES.has(foldLatinLetters(word));
  const [first, last] = [wordsOf(name.firstName), readName(name.lastName).words];
  if (!isGuess && first.length > 0 && last.length === 1 && isFamily(last[0])) return [{ family: last[0]!, given: first.at(-1)! }];
  if (words.length < 2) return [];
  const [front, end] = [words[0]!, words.at(-1)!];
  // In "Đức Văn Nguyễn", typed as one, Văn can be a middle name. A comma says that it isn't.
  const isReordered = text.includes(",") && wordsOf(text)[0] !== front;
  return [
    ...(isFamily(front) && !isReordered ? [{ family: front, given: end }] : []),
    ...(isFamily(end) && (words.length === 2 || isReordered) ? [{ family: end, given: words.at(-2)! }] : []),
  ];
}

/** Whether two people have the same Vietnamese family name and different first names, such as Anh and Anh Thu. */
function areTwoVietnamese(mine: ReturnType<typeof vietnameseNames>, theirs: ReturnType<typeof vietnameseNames>): boolean {
  const pairs = mine.flatMap((one) => theirs.flatMap(({ family, given }) => (isSameWord(family, one.family) ? [[one.given, given] as const] : [])));
  return pairs.length > 0 && !pairs.some(([a, b]) => isInitial(a) || isInitial(b) || isSameWord(a, b));
}

/** Whether two names are the same when one has all words of the other: "Mary Ann Lee" is Mary Lee, but not Ann Lee. */
function isSameInFull(left: string[], mine: Given, right: string[], theirs: Given): boolean {
  if (mine.isOnlyFamily || theirs.isOnlyFamily) return true;
  const pairs = pairWords(left, right, FULL_WORDS);
  const isAgreed = (at: number) => {
    const partner = pairs[at]!;
    if (!theirs.places.includes(partner)) return false;
    // "Hà Lee" and "Lee Hà Kim": Lee can only be the first name of both if they have the same family name.
    if (mine.places.length < 2 || theirs.places.length < 2 || CHARACTER.test(left[at]!)) return true;
    return isSameWord(left[at === 0 ? left.length - 1 : 0]!, right[partner === 0 ? right.length - 1 : 0]!);
  };
  if (mine.places.some(isAgreed) || (left.length === right.length && pairs.every((partner, at) => partner === at))) return true;
  // Hill Bob and Bob Hill.
  return left.length === 2 && right.length === 2 && !(mine.isSure && theirs.isSure);
}

/**
 * Whether two names are the same when a single letter may stand for a word: "J. Hill" is Jane Hill,
 * and "Mary A. Lee" is Mary Ann Lee. A letter never makes up for two different given names: Bob A
 * Hill isn't Alice Hill, and A. Hill isn't Bob Andrew Hill. Where any of several words can be the given
 * name, as in "Hill Bob Andrew", a letter says too little.
 */
function isSameWithInitials(left: string[], mine: Given, right: string[], theirs: Given): boolean {
  const full = pairWords(left, right, FULL_WORDS);
  const start = [...full];
  const taken = new Set(full);
  // The given names come first, so that "A. Hill" is Alice Ann Hill by the right one of the two.
  for (const at of mine.places) {
    if (start[at]! >= 0) continue;
    start[at] = theirs.places.find((place) => !taken.has(place) && isInitialOfOther(left[at]!, right[place]!)) ?? -1;
    taken.add(start[at]!);
  }
  const pairs = pairWords(left, right, [isInitialOfOther], start);
  const paired = new Set(pairs);

  const over = { left: left.filter((_, i) => pairs[i]! < 0), right: right.filter((_, at) => !paired.has(at)) };
  if (over.left.length > 0 && over.right.length > 0) return false;
  const hasLetterFor = {
    left: left.some((word, i) => pairs[i]! >= 0 && isInitial(word) && !isInitial(right[pairs[i]!]!)),
    right: left.some((word, i) => pairs[i]! >= 0 && !isInitial(word) && isInitial(right[pairs[i]!]!)),
  };
  // One name has a letter for a word of the other and still a word more: "Bob A Hill" and "Alice Hill". Only
  // next to a single name such as "Alice" that word can be the family name.
  if (hasLetterFor.left && over.left.some((word) => !isInitial(word)) && right.length > 1) return false;
  if (hasLetterFor.right && over.right.some((word) => !isInitial(word)) && left.length > 1) return false;

  // "Hill A." and "Hill Bob Andrew" agree in the first word, but it can be the family name.
  const isLastSame = full[left.length - 1] === right.length - 1;
  const canBeFamily = !mine.isSure && !theirs.isSure && !isLastSame && over.left.length + over.right.length > 0;
  const isOpen = mine.isOpen || theirs.isOpen;
  const theirPlaces = new Set(theirs.places);
  return mine.places.some((at) => theirPlaces.has(pairs[at]!) && !(full[at]! >= 0 ? canBeFamily : isOpen));
}

const isVietnameseFamily = (word: string) => VIETNAMESE_FAMILY_NAMES.has(foldLatinLetters(word));

/** What somebody's name says of its parts: what the family name can be, and the first name. */
type SaidParts = { families: string[][]; given: string[] };

/**
 * The parts of a name when a comma, or a first and a last name that were entered separately, say them. Google often
 * takes "Nguyễn Văn" for the first or the last name, so the first word of them can be the family name too.
 */
function saidParts(name: PersonName, { text, words }: Reading): SaidParts | undefined {
  if (text.includes(",") && wordsOf(text)[0] !== words[0]) {
    const family = wordsOf(text.split(",")[0]);
    return { families: [family], given: words.slice(0, -family.length) };
  }
  const [first, last] = [wordsOf(name.firstName), readName(name.lastName).words];
  // Somebody who corrects only the full name leaves another name in the fields.
  if (first.length === 0 || last.length === 0 || isSplitAtFirstSpace(name) || !hasAll(words, [...first, ...last])) return undefined;
  const isClear = last.length === 1 && isVietnameseFamily(last[0]!);
  // Google splits "Choi Seo Yeon" into Choi and Yeon. Names such as Choi or Hà are usual as first names too, so they only count in front.
  const isInFront = isUsualFamily(first[0]) && isSameWord(first[0]!, words[0]!);
  const others = [first[0]!, last[0]!].filter((word, at) => isVietnameseFamily(word) || (at === 0 && isInFront));
  return { families: [last, ...(isClear ? [] : others.map((word) => [word]))], given: first };
}

const mapParts = (parts: SaidParts | undefined, change: (word: string) => string): SaidParts | undefined =>
  parts && { families: parts.families.map((family) => family.map(change)), given: parts.given.map(change) };

/** A word that is never the first name when it stands in the middle: an initial, or Văn and Thị. */
const isOnlyMiddle = (word: string) => isInitial(word) || isSameWord(word, "văn") || isSameWord(word, "thị");

/**
 * Whether two names with the same words are one name (#766): in the same order, or with the family name moved to the
 * other end. "Nguyễn Hà Anh" is "Hà Anh Nguyễn", but Nguyễn Anh Hà is somebody else, as Robert Bob Hill is for Bob
 * Robert Hill. `parts` is what each side says of its parts. When none does, the family name is taken for one word.
 *
 * Nguyễn Văn Đức can also be written "Đức Văn Nguyễn". But "Anh Hà Nguyễn" can be Hà Anh or Anh Hà, so there
 * something has to say that Anh alone is the first name. Only Vietnamese names are turned round like that: Choi Yeon
 * Seo is never Seo Yeon Choi. `written` has the words with their own accents, because Thanh Vân isn't Văn Thanh.
 */
function isSameTurned(left: string[], right: string[], parts: (SaidParts | undefined)[], written: string[][]): boolean {
  const isSame = (a: string[], b: string[]) => a.length === b.length && a.every((word, i) => word === b[i]);
  if (isSame(left, right)) return true;
  if (left.length !== right.length || left.length < 2) return false;
  if (left.length === 2) return isSame([left[1]!, left[0]!], right);

  const said = parts.filter((one) => one !== undefined);
  const isFamily = (...ends: string[][]) => said.every(({ families }) => families.some((family) => ends.some((end) => isSame(family, end))));
  const isMoved = left.some((_, at) => {
    const [front, back] = [left.slice(0, at), left.slice(at)];
    if (at === 0 || !isSame([...back, ...front], right)) return false;
    if (said.length > 0) return isFamily(front, back);
    const single = [front, back].flatMap((words) => (words.length === 1 ? words : []));
    return single.length > 0 && (!left.some(isVietnameseFamily) || single.some(isVietnameseFamily));
  });
  if (isMoved) return true;

  // Google splits "Trần Quang Minh" at its last space, into Minh and Trần Quang, and shows "Minh Trần Quang". But "Quyên Phạm Hà"
  // can be somebody of Hà's family, so it isn't Phạm Hà Quyên. Neither is "Mai Trần Chi" Trần Chi Mai when its own parts say that Mai
  // is the family name. It is "Quang Minh Trần" only when that one's parts say so.
  const isAlsoGiven = (word: string) => ALSO_GIVEN_NAMES.has(foldLatinLetters(word));
  const isLastInFront = ([given, family, ...middle]: string[], own: SaidParts | undefined, other: string[], itsParts: SaidParts | undefined) => {
    if (!isVietnameseFamily(family!) || !isFamily([family!], [family!, ...middle])) return false;
    if (isUsualFamily(given) && own && isSame(own.families[0]!, [given!])) return false;
    if (isVietnameseFamily(given!) && !isAlsoGiven(given!)) return false;
    if (isUsualFamily(middle.at(-1)) && !isAlsoGiven(middle.at(-1)!)) return false;
    if (isSame([family!, ...middle, given!], other)) return true;
    return !!itsParts && isSame([...middle, given!, family!], other) && isSame(itsParts.given, [...middle, given!]);
  };
  if (isLastInFront(left, parts[0], right, parts[1]) || isLastInFront(right, parts[1], left, parts[0])) return true;

  const [first, middle, last] = [left[0]!, left.slice(1, -1), left.at(-1)!];
  if (!isSame([last, ...middle, first], right)) return false;
  if (written.every((words) => words.slice(1, -1).every(isOnlyMiddle))) return isFamily([first], [last]) && !said.some(({ given }) => isSame(given, middle));
  return [[first, last], [last, first]].some(
    ([given, family]) => said.length > 0 && isVietnameseFamily(family!) && isFamily([family!]) && said.every((one) => isSame(one.given, [given!])),
  );
}

/**
 * Whether two names of three words or more that have the same words are one name. Undefined when they don't have the
 * same words, or have only two: "Kim Lee" and "Lee Kim" can always be one person.
 */
function sayTheSame(card: PersonName, reading: Reading, contact: PersonName, known: Reading): boolean | undefined {
  const { words } = reading;
  if (words.length < 3 || words.length !== known.words.length) return undefined;
  // Another spelling or a missing accent is the same word.
  const asOnCard = (word: string) =>
    words.find((mine) => mine === word) ?? (isInitial(word) ? word : words.find((mine) => !isInitial(mine) && isSameWord(mine, word))) ?? word;
  const theirs = known.words.map(asOnCard);
  if ([...words].sort().join(" ") !== [...theirs].sort().join(" ")) return undefined;
  return isSameTurned(words, theirs, [saidParts(card, reading), mapParts(saidParts(contact, known), asOnCard)], [words, known.words]);
}

/**
 * Credentials that can stand behind a name. It is a list, because capital letters alone don't tell CPA from the first name in
 * "García López, ANA". One that is missing here only costs an extra contact. Of two letters with periods, which can be initials
 * such as "J.P.", only the usual ones are here.
 */
const CREDENTIALS = new Set(
  ("CPA CMA CIA CFA CFP CAIA FRM CGMA CISA CFE ACCA FCCA ChFC CPCU PMP CAPM PMI-ACP PgMP CSM CSPO CBAP SHRM-CP SHRM-SCP PHR SPHR GPHR CISSP CISM CCNA ITIL " +
    "MD M.D. D.O. RN R.N. BSN MSN DNP APRN CRNA FNP FNP-C FNP-BC PA-C DDS DMD DVM PharmD RPh DPT LCSW LMFT LPC LMHC MPH FACP FACS FACC FAAP FRCP FRCS MBBS " +
    "JD J.D. LLM LLB Esq PhD EdD PsyD DBA MBA EMBA MPA MPP MSc BSc MEd MEng BEng MFA MST MSW MS PE P.E. AIA LEED CAE CFRE CRS GRI ABR").split(" "),
);
function isCredential(written: string): boolean {
  const text = written.replace(/[®™]/g, "");
  if (CREDENTIALS.has(text) || CREDENTIALS.has(`${text}.`)) return true;
  const plain = text.replaceAll(".", "");
  return plain.length > 2 && CREDENTIALS.has(plain);
}

const BETWEEN_CREDENTIALS = /[\s/&|]+/;

/** A name without the credentials behind its comma: "Bob Hill Jr., CPA" is Bob Hill Jr., and "Hill, Alice, CPA" is "Hill, Alice". */
export function withoutCredentials(text: string): string {
  const [front = "", ...behind] = text.split(",");
  const kept = behind.map((part) => part.split(BETWEEN_CREDENTIALS).filter((one) => wordsOf(one).length > 0 && !isCredential(one)).join(" "));
  return behind.some((part) => part.split(BETWEEN_CREDENTIALS).some(isCredential)) ? [front.trim(), ...kept].filter(Boolean).join(", ") : text;
}

/** The last word of a name, also in "Bob Hill (CPA)" and "Bob Hill; CPA", and what stands before it. */
const LAST_WORD = /^(.*\S)[\s,，;(]+([^\s,，;()]+)\)?$/u;

/** A name with a comma before the credentials at its end that are in `known`, by their words: "Bob Hill CPA" is "Bob Hill, CPA". */
function withCommaBefore(known: Map<string, string>, text: string): string {
  const behind: string[] = [];
  let front = text.trim();
  for (let last = LAST_WORD.exec(front); last; last = LAST_WORD.exec(front)) {
    const credential = known.get(wordsOf(last[2]).join(" "));
    if (!credential) break;
    behind.unshift(credential);
    front = last[1]!.replace(/[\s,，;(–-]+$/, "");
  }
  return behind.length > 0 ? [front, ...behind].join(", ") : text;
}

/**
 * Two names with a comma before each credential that the other one has behind a comma. Left out of only one of "Bob C. Hill, CPA" and
 * "Bob Andrew Hill CPA", it would be a word more in the other, and C. could be short for it. "Hill CPA" stays, like "Hill, CPA".
 */
function withSameCommas(...people: [PersonName, PersonName]): [PersonName, PersonName] {
  const credentialsOf = ({ name }: PersonName) => {
    const behind = (name ?? "").split(",").slice(1).flatMap((part) => part.split(BETWEEN_CREDENTIALS));
    const found = new Map<string, string>();
    for (const one of behind) if (isCredential(one)) found.set(wordsOf(one).join(" "), one);
    return found;
  };
  const change = (person: PersonName, known: Map<string, string>) => {
    if (known.size === 0 || !person.name) return person;
    const name = withCommaBefore(known, person.name);
    return name === person.name || readName(withoutCredentials(name)).words.length < 2 ? person : withName(person, name, (text) => withCommaBefore(known, text));
  };
  const [mine, theirs] = people.map(credentialsOf) as [Map<string, string>, Map<string, string>];
  return [change(people[0], theirs), change(people[1], mine)];
}

/** What tells a parent from a child, also in the forms that `readName` doesn't know. */
const GENERATION = /^(?:jr|jnr|junior|sr|snr|senior|[ivx]{2,}|\d+(?:st|nd|rd|th)|second|third|fourth)$/;
const USUAL_FORM: Record<string, string> = {
  junior: "jr", jnr: "jr", senior: "sr", snr: "sr", "2nd": "ii", "3rd": "iii", "4th": "iv", second: "ii", third: "iii", fourth: "iv",
};
/** "Bob Hill V": a single capital letter at the end, without a period, is a numeral next to somebody who has a suffix too. */
const LAST_NUMERAL = /(?<=\p{L}[.,]?\s+)[IV](?=\s*(?:,|$))/gu;
const withUsualForms = (text: string) => text.replace(/(?<![\p{L}\p{M}\p{N}])(?:jnr|snr|2nd|3rd|4th)(?![\p{L}\p{M}\p{N}])/giu, (word) => USUAL_FORM[word.toLowerCase()]!);

/** Whether both names say which generation somebody is, and not the same one. What both have is no sign of it: Vi can be a first name. */
function areTwoGenerations(one: string | null | undefined, other: string | null | undefined): boolean {
  const saidIn = (name: string | null | undefined) =>
    new Set([...wordsOf(name).filter((word) => GENERATION.test(word)), ...wordsOf((name ?? "").match(LAST_NUMERAL)?.join(" "))].map((word) => USUAL_FORM[word] ?? word));
  const mine = saidIn(one);
  if (mine.size === 0) return false;
  const theirs = saidIn(other);
  return !mine.isSubsetOf(theirs) && !theirs.isSubsetOf(mine);
}

/**
 * Somebody with a shorter full name. When first and last name are only the full name split at its first space, they are split again:
 * in "王伟明, CPA" the last name is CPA, and in "Hill, Alice CPA" the first name is "Hill,".
 */
function withName(person: PersonName, name: string, change: (text: string) => string): PersonName {
  if (!isSplitAtFirstSpace(person)) return { ...person, name, lastName: person.lastName && change(person.lastName) };
  const [firstName, ...others] = name.trim().split(/\s+/);
  return { name, firstName, lastName: others.join(" ") || null };
}

/** Somebody without credentials, and with "Jr." for "Jnr". "Hill, CPA" stays, because "Hill" would be every Hill. */
function plainPerson(person: PersonName): PersonName {
  if (!person.name) return person;
  const plain = (text: string) => withUsualForms(withoutCredentials(text));
  // The title of "Dr. Hill, Alice" would stand between the two names.
  const name = plain(person.name).replace(TITLE_BEFORE_COMMA, "");
  if (name === person.name || readName(name).words.length < 2) return person;
  return withName(person, name, plain);
}

/**
 * Two names without what both have behind their last comma: "Realtor" is no name that "García López, Realtor" and "Ana García López,
 * Realtor" have in common. "Hill, Alice" stays, because "Hill" would be every Hill.
 */
function withoutSharedText(...people: [PersonName, PersonName]): [PersonName, PersonName] {
  const keyOf = (part: string) => wordsOf(part).join(" ");
  const textsOf = ({ name }: PersonName) => (name ?? "").split(",").slice(1).flatMap((part) => {
    const key = keyOf(part);
    return key && !GENERATION.test(key) ? [key] : [];
  });
  const [mine, theirs] = people.map(textsOf) as [string[], string[]];
  const shared = new Set<string>();
  for (; mine.length > 0 && mine.at(-1) === theirs.at(-1); theirs.pop()) shared.add(mine.pop()!);
  if (shared.size === 0) return people;
  const without = (text: string) => text.split(",").filter((part, at) => at === 0 || !shared.has(keyOf(part))).join(",");
  return people.map((person) => {
    const name = without(person.name ?? "");
    return readName(name).words.length < 2 ? person : withName(person, name, without);
  }) as [PersonName, PersonName];
}

/** A last name without what follows its comma, such as CPA, PhD or Realtor. Only what tells two people apart stays: "Jr.". */
export function withoutTextBehindComma(lastName: string): string {
  const [front = "", ...behind] = lastName.split(",");
  if (behind.length === 0 || wordsOf(front).length === 0) return lastName;
  const isKept = (word: string) => word === "v" || GENERATION.test(word);
  const kept = behind.join(" ").split(/\s+/).filter((text) => wordsOf(text).length === 1 && isKept(wordsOf(text)[0]!));
  return [front.trim(), kept.join(" ")].filter(Boolean).join(", ");
}

/**
 * Whether a Google card and a contact can be the same person by their names. Order, missing accents, a
 * middle name, an initial or a suffix more or less, and another family name don't matter. Two different
 * given names do, also when one is the other person's middle name or a short form such as Bob for
 * Robert. The same words in another order are one name only when the family name moved, so Nguyễn Anh Hà
 * isn't Nguyễn Hà Anh. With a Vietnamese family name the last word of the first name counts: Anh isn't Anh Thu.
 * When in doubt the names don't fit: an extra contact can be merged, an overwritten one is gone.
 */
export function namesFit(incoming: PersonName, stored: PersonName): boolean {
  // A contact that is called like its address can still have a first and a last name.
  const known = { ...stored, name: fullNameOf(stored) };
  const written = [rightlySplit(asItStands(incoming)), asItStands(known)] as const;
  if (areTwoGenerations(written[0].name, written[1].name)) return false;
  // Titles and credentials say nothing about who it is, and the D of "Ph.D." isn't that of "J.D. Hill".
  const plain = withSameCommas(rightlySplit(comparable(incoming)), comparable(known)).map(plainPerson) as [PersonName, PersonName];
  const isPlainOne = isOnePerson(...plain);
  // What both have behind the comma can be the first name. Without it "García López, Ana" and "López García, Ana" are only last names, and
  // those can stand in any order. So when only a suffix or nothing is left behind the commas, the names have to fit with it too.
  const bare = withoutSharedText(...plain);
  const saysMore = ({ name }: PersonName) => (name ?? "").split(",").slice(1).some((part) => wordsOf(part).some((word) => !GENERATION.test(word)));
  const isBareOne = isOnePerson(...bare) && (isPlainOne || bare.some(saysMore));
  return isBareOne || (isPlainOne && isOnePerson(...written));
}

function rightlySplit({ name, firstName, lastName }: PersonName): PersonName {
  // "Hill, Bob" that was split at its space has the first name "Hill,": then only the full name counts.
  const isWrongSplit = !!name?.includes(",") && isSplitAtFirstSpace({ name, firstName, lastName });
  return isWrongSplit ? { name } : { name, firstName, lastName };
}

/** `namesFit` for one way to read each of the names. */
function isOnePerson(card: PersonName, contact: PersonName): boolean {
  const readings = readCard(card);
  if (readings.length === 0 || !isRealName(contact.name)) return true;
  const shown = writtenOut(readName(contact.name), contact);
  // "Hill" with the first name Alice and the last name Hill is Alice Hill, and none of the other Hills.
  const parts = readName([contact.firstName, contact.lastName].filter(isRealName).join(" "));
  const known = parts.words.length > shown.words.length && hasAll(parts.words, shown.words) ? { ...parts, generation: shown.generation ?? parts.generation } : shown;
  // A contact typed as one name has a first name too, but that is only its first word.
  const isGuess = { card: !card.firstName || !card.lastName, contact: !contact.firstName || !contact.lastName || isSplitAtFirstSpace(contact) };
  return readings.some((reading) => {
    if (reading.generation && known.generation && reading.generation !== known.generation) return false;
    if (isSameInOrder(reading.words, known.words)) return true;
    const isSame = sayTheSame(card, reading, contact, known);
    if (isSame !== undefined) return isSame;
    if (areTwoVietnamese(vietnameseNames(card, reading, isGuess.card), vietnameseNames(contact, known, isGuess.contact))) return false;
    const rest = withoutPartner(reading.words, known.words, FULL_WORDS);
    const mine = readGiven(card, reading, familyWords(contact, known.words, isGuess.contact), !card.firstName);
    const theirs = readGiven(contact, known, familyWords(card, reading.words, isGuess.card), !contact.firstName || isSplitAtFirstSpace(contact));
    if (isGuess.contact && !isGuess.card && isFamilyThenFirst(known.words, card)) return true;
    if (isGuess.card && !isGuess.contact && isFamilyThenFirst(reading.words, contact)) return true;
    const isOther =
      (!isGuess.card && hasOtherFirstName(card, reading.words, isGuess.contact ? null : contact, known.words)) ||
      (!isGuess.contact && hasOtherFirstName(contact, known.words, isGuess.card ? null : card, reading.words));
    if (rest.left.length === 0 || rest.right.length === 0) return !isOther && isSameInFull(reading.words, mine, known.words, theirs);
    if (!isOther && isSameWithInitials(reading.words, mine, known.words, theirs)) return true;
    // "Mary Ann Lee" and "MaryAnn Lee".
    if (rest.left.length !== rest.right.length && rest.left.length < reading.words.length && rest.left.join("") === rest.right.join("")) return true;

    const given = wordsOf(card.firstName);
    const family = wordsOf(card.lastName);
    if (given.length === 0 || family.length === 0) return false;

    // The same given name and another family name, as after a marriage.
    const knownGiven = givenWords(contact, known.words);
    if (knownGiven.length === 0 || isInitial(given[0]!) || !isSameWord(given[0]!, knownGiven[0]!)) return false;
    if (FAMILY_NAMES_IN_FRONT.has(foldLatinLetters(given[0]!))) return false;
    // A Chinese or Korean given name stands behind the family name. In front it can be the family name.
    if (CHARACTER.test(given[0]!)) {
      const isBehind = reading.words.slice(-given.length).join("") === given.join("");
      if (!isBehind || given.join("") !== knownGiven.join("")) return false;
    }
    const others = withoutPartner(known.words, given);
    if (others.right.length > 0) return false;
    // The family name is the same, so it is the middle name that differs.
    return withoutPartner(others.left, family).right.length === family.length;
  });
}

/** The words of a name as somebody wrote them, in any order. */
const asWritten = (name: string) => name.normalize("NFKC").split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean).sort().join(" ");

/**
 * Whether a card and a contact have the same words in their names, with the same suffix such as "Jr.". Only
 * the family name can stand at the other end. An initial is not the word it stands for, and Jon is not John.
 * - "as written": letter case, accents and titles count too.
 * - "accents count": only letter case and titles don't.
 * - "letters": "NGUYEN DUC" is "Nguyễn Đức" too.
 */
export function isSameName(incoming: PersonName, stored: PersonName, how: "as written" | "accents count" | "letters"): boolean {
  const [card, contact] = [comparable(incoming), comparable({ ...stored, name: fullNameOf(stored) })];
  const known = readName(fullNameOf(contact));
  const plain = (word: string) => (how === "letters" ? foldLatinLetters(word) : word);
  // "J. Hill" with the first name Jane has two names, the shown one and Jane Hill.
  const shown = readName(card.name);
  const readings = readCard(card).flatMap((one) => (one.words.length === shown.words.length ? [shown, one] : [one]));
  return readings.some((reading) => {
    if (reading.generation !== known.generation) return false;
    const parts = [saidParts(card, reading), saidParts(contact, known)].map((one) => mapParts(one, plain));
    if (!isSameTurned(reading.words.map(plain), known.words.map(plain), parts, [reading.words, known.words])) return false;
    return how !== "as written" || asWritten(reading.text) === asWritten(known.text);
  });
}

/** Whether two names have the same words and the same suffix, in any order. That doesn't say that they are one person: see `isSameName`. */
export function haveSameWords(a: PersonName, b: PersonName): boolean {
  const [left, right] = [a, b].map((name) => readName(beginningOf(fullNameOf(name))));
  const sorted = ({ words }: Reading) => [...words].sort().join(" ");
  return left!.generation === right!.generation && sorted(left!) === sorted(right!);
}
