import { foldLatinLetters } from "@/lib/contacts/dedupe/normalize";
import { nameWords } from "@/lib/platforms/gmail/takeout-parse";

/** A full name with its first and last name, as far as a card or a contact has them. */
export type PersonName = { name?: string | null; firstName?: string | null; lastName?: string | null };

const HONORIFICS = new Set(["mr", "mrs", "ms", "miss", "dr", "prof", "sir", "dame", "rev"]);
/** These tell a parent from a child; "PhD" and the like don't tell anybody apart. */
const GENERATIONS = new Set(["jr", "junior", "sr", "senior", "ii", "iii", "iv"]);
const TITLES_BEHIND = new Set(["phd", "md", "mba", "esq"]);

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
function spellingKey(word: string): string {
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
 * Whether a name says less than another one: it has only the first letter of one of the other's words, or fewer words,
 * and no word of its own. "Hill", "Mrs. Hill" and "A. Hill" say less than "Alice Hill", and "王" less than "王伟".
 * "Alice H. King" is a new name. But when the first name is only a letter, a new word doesn't make up for it: with
 * "A. King" in place of Alice Hill, the contact could be Anna King's.
 */
export function saysLess(name: PersonName, other: PersonName): boolean {
  const [less, more] = [readName(fullNameOf(name)).words, readName(fullNameOf(other)).words];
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

/**
 * Whether a Google card and a contact can be the same person by their names. Order, missing accents, a
 * middle name, an initial or a suffix more or less, and another family name don't matter. Two different
 * given names do, also when one is the other person's middle name or a short form such as Bob for
 * Robert. With a Vietnamese family name the last word of the first name counts: Anh isn't Anh Thu. When in doubt the names don't fit: an extra contact can be merged, an overwritten one is gone.
 */
export function namesFit({ name, firstName, lastName }: PersonName, stored: PersonName): boolean {
  // A contact that is called like its address can still have a first and a last name.
  const contact = { ...stored, name: fullNameOf(stored) };
  // "Hill, Bob" that was split at its space has the first name "Hill,": then only the full name counts.
  const isWrongSplit = !!name?.includes(",") && isSplitAtFirstSpace({ name, firstName, lastName });
  const card = isWrongSplit ? { name } : { name, firstName, lastName };
  const readings = readCard(card);
  if (readings.length === 0 || !isRealName(contact.name)) return true;
  const known = writtenOut(readName(contact.name), contact);
  // A contact typed as one name has a first name too, but that is only its first word.
  const isGuess = { card: !card.firstName || !card.lastName, contact: !contact.firstName || !contact.lastName || isSplitAtFirstSpace(contact) };
  return readings.some((reading) => {
    if (reading.generation && known.generation && reading.generation !== known.generation) return false;
    if (isSameInOrder(reading.words, known.words)) return true;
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

const inAnyOrder = (words: string[]) => [...words].sort().join(" ");

/**
 * Whether a card and a contact have the same words in their names, in any order and with the same
 * suffix such as "Jr.". An initial is not the word it stands for, and Jon is not John.
 * - "as written": letter case, accents and titles count too.
 * - "accents count": only letter case and titles don't.
 * - "letters": "NGUYEN DUC" is "Nguyễn Đức" too.
 */
export function isSameName(card: PersonName, contact: PersonName, how: "as written" | "accents count" | "letters"): boolean {
  const known = readName(fullNameOf(contact));
  const key = (words: string[]) => inAnyOrder(how === "letters" ? words.map(foldLatinLetters) : words);
  // "J. Hill" with the first name Jane has two names, the shown one and Jane Hill.
  const shown = readName(card.name);
  const readings = readCard(card).flatMap((one) => (one.words.length === shown.words.length ? [shown, one] : [one]));
  return readings.some(({ text, words, generation }) => {
    if (generation !== known.generation || key(words) !== key(known.words)) return false;
    return how !== "as written" || asWritten(text) === asWritten(known.text);
  });
}
