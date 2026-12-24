import {
  FAMILY_NAMES_IN_FRONT,
  isSameWord,
  readName,
  saysLess,
  VIETNAMESE_FAMILY_NAMES,
  withoutPartner,
} from "@/lib/platforms/gmail/same-person";
import { foldLatinLetters } from "./normalize";

/** A name as it is compared before a merge. `signs` is what stands between its words and can join two people. */
export interface ClearName {
  text: string;
  words: string[];
  title: string | undefined;
  generation: string;
  signs: string;
  /** The words in front of the comma of "Hill, Alice". Empty without one. */
  beforeComma: Set<string>;
  /** The words written with a hyphen, such as Mary and Ann in "Mary-Ann". */
  hyphened: Set<string>;
}

/** What tells one of a couple from the other. "Dr." says nothing about that. */
const FORMS_OF_ADDRESS = new Set(["mr", "mrs", "ms", "miss", "sir", "dame"]);

/** What tells a parent from a child, with one spelling for each. A V or an I behind a name is a word too many anyway. */
const GENERATIONS = new Map([
  ["jr", "jr"], ["jnr", "jr"], ["junior", "jr"], ["sr", "sr"], ["snr", "sr"], ["senior", "sr"],
  ["ii", "ii"], ["2nd", "ii"], ["iii", "iii"], ["3rd", "iii"], ["iv", "iv"], ["4th", "iv"], ["filho", "filho"], ["neto", "neto"],
]);

/** "and" in several languages. A capital Y, E or I is an initial. */
const AND = /(?<=\S\s+)(?:[Aa]nd|AND|und|u\.|et|và|y|e|en|och|og|i)(?=\s+\S)/gu;
/** Everything else than letters, digits, spaces, dots, commas, apostrophes and the hyphen in "Mary-Ann". */
const SIGN = /[^\p{L}\p{M}\p{N}\s.,'’‘`´ʼ‐‑-]|(?<=\s)[-‐‑]+|[-‐‑]+(?=\s)/gu;
const HYPHENED = /[\p{L}\p{M}\p{N}'’]+(?:[-‐‑][\p{L}\p{M}\p{N}'’]+)+/gu;
const CHARACTER = /^[\p{Script=Han}\p{Script=Hangul}]$/u;

const isInitial = (word: string) => word.length === 1 && !CHARACTER.test(word);
const isPair = (a: string, b: string) => withoutPartner([a], [b]).left.length === 0;
const generationOf = (word: string) => GENERATIONS.get(foldLatinLetters(word));
const isIn = (names: Set<string>, word: string) => names.has(foldLatinLetters(word));

export function readClearName(name: string): ClearName {
  // Signs in front of the first word or behind the last one join nothing.
  const text = name.normalize("NFKC").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, "");
  const { words: all, title, generation } = readName(text);
  const words = [...all];
  const generations = generation ? [generation] : [];
  while (words.length > 1 && generationOf(words.at(-1)!)) generations.push(generationOf(words.pop()!)!);
  // The comma of "Bob Hill, Jr." says nothing about the order, and "Hill, Alice, Bob" is a list.
  const parts = text.split(",").filter((part) => readName(`x ${part}`).words.length > 1);
  return {
    text: text.toLowerCase().replace(/\s+/g, " "),
    words,
    title,
    generation: generations.map((one) => GENERATIONS.get(one) ?? one).join(" "),
    signs: [...(text.match(SIGN) ?? []), ...(text.match(AND) ?? []), ...(parts.length > 2 ? [","] : [])].join(" "),
    beforeComma: new Set(parts.length > 1 ? readName(`x ${parts[0]}`).words.slice(1) : []),
    hyphened: new Set((text.match(HYPHENED) ?? []).flatMap((word) => readName(`x ${word.replace(/[-‐‑]/g, " ")}`).words.slice(1))),
  };
}

const hasComma = ({ beforeComma }: ClearName) => beforeComma.size > 0;
const titleOfCouple = ({ title }: ClearName) => (title && FORMS_OF_ADDRESS.has(title) ? title : "");

/**
 * Whether a name says nothing that another name of the same contact doesn't say too, such as "Hill" shown for the
 * first name Alice and the last name Hill.
 */
export function isPartOf(name: ClearName, other: ClearName): boolean {
  if (name.signs || name.generation || titleOfCouple(name)) return false;
  return withoutPartner(name.words, other.words).left.length === 0 && saysLess({ name: name.text }, { name: other.text });
}

/** The words of the longer name that the shorter one leaves out between its first and its last word. Null when anything else differs. */
function leftOutBetween(short: string[], long: string[]): string[] | null {
  const [last, end] = [short.length - 1, long.length - 1];
  if (last < 1 || !isPair(short[0]!, long[0]!) || !isPair(short[last]!, long[end]!)) return null;
  const leftOut: string[] = [];
  let at = 1;
  for (const word of long.slice(1, end)) {
    if (at < last && isPair(short[at]!, word)) at += 1;
    else leftOut.push(word);
  }
  return at === last ? leftOut : null;
}

/** Whether a middle name is all that one of two names leaves out, if anything. */
function isOneMiddleName(leftOut: string[] | null, long: ClearName): boolean {
  if (!leftOut || leftOut.length === 0) return !!leftOut;
  const front = long.words[0]!;
  const isVietnamese = isIn(VIETNAMESE_FAMILY_NAMES, front);
  // Vietnamese names often have two: Nguyễn Thị Minh Khai is Khai Nguyễn. In a Chinese or Korean name each word is the given name.
  if (leftOut.length > (isVietnamese ? 2 : 1) || (!isVietnamese && isIn(FAMILY_NAMES_IN_FRONT, front))) return false;
  // In "Nguyễn Đức Nguyễn Lan" and "Nguyễn Đức Trần Lan" a second person begins with a last name.
  if (leftOut.some((word, i) => isSameWord(word, front) || (i > 0 && isIn(VIETNAMESE_FAMILY_NAMES, word)))) return false;
  // With the last name behind, Anh Thu Nguyễn has two words for the first name too, and isn't Anh Nguyễn.
  const isFamilyBehind = isIn(isVietnamese ? VIETNAMESE_FAMILY_NAMES : FAMILY_NAMES_IN_FRONT, long.words.at(-1)!);
  if (isFamilyBehind && !leftOut.every((word) => isSameWord(word, "văn") || isSameWord(word, "thị"))) return false;
  // "Alice Hill, Bob" leaves out Alice in front of the comma, so she is no middle name.
  return leftOut.every((word) => !CHARACTER.test(word) && !generationOf(word) && !long.hyphened.has(word) && !long.beforeComma.has(word));
}

/** Whether the words say the same name in the same order, except for one middle name and initials of other names than the last. */
function isSameInOrder(short: ClearName, long: ClearName): boolean {
  const leftOut = leftOutBetween(short.words, long.words);
  if (!leftOut) return false;
  const [last, end] = [short.words.at(-1)!, long.words.at(-1)!];
  if ((isInitial(last) || isInitial(end)) && (last !== end || leftOut.length > 0)) return false;
  return isOneMiddleName(leftOut, long);
}

/** Whether one name has the last name in front and the other one behind: "Hill Alice", or "Đức Nguyễn" for Nguyễn Văn Đức. */
function isSameTurned(short: ClearName, long: ClearName): boolean {
  const [mine, theirs] = [short.words, long.words];
  if (mine.length < 2) return false;
  const [first, middle, last] = [mine[0]!, mine.slice(1, -1), mine.at(-1)!];
  // Only a Vietnamese last name says surely enough which word is which to leave out a middle name or to take an initial.
  const turns = [
    ...(isIn(VIETNAMESE_FAMILY_NAMES, theirs[0]!) ? [[last, first, ...middle], [last, ...middle, first]] : []),
    ...(isIn(VIETNAMESE_FAMILY_NAMES, first) ? [[...middle, last, first], [last, ...middle, first]] : []),
  ];
  const isFull = !isInitial(last) && !isInitial(theirs.at(-1)!);
  if (isFull && turns.some((words) => isOneMiddleName(leftOutBetween(words, theirs), long))) return true;

  const isSame = (words: string[]) =>
    words.length === theirs.length && words.every((word, i) => word === theirs[i] || (!isInitial(word) && !isInitial(theirs[i]!) && isSameWord(word, theirs[i]!)));
  // "Alice, Bob Hill" has the comma of "Hill, Alice Beth", but isn't Alice Bob Hill.
  const isClear = mine.length === 2 || hasComma(short) === hasComma(long) || [mine[0]!, theirs[0]!].some((word) => isIn(FAMILY_NAMES_IN_FRONT, word));
  return isClear && mine.some((_, i) => i > 0 && isSame([...mine.slice(i), ...mine.slice(0, i)]));
}

/**
 * Whether two names are so clearly the same that a merge, which is for good, needs nobody to look at them: the same
 * first and last name, and nothing left over that could stand for somebody else. One middle name or initial may be
 * missing. Everything else is a question for a person: "Mrs." or "Jr." on one side only, a last name alone, a second
 * last name, and a sign or an "and" between two first names.
 */
export function isClearlySame(a: ClearName, b: ClearName): boolean {
  if (a.text === b.text) return true;
  if (a.generation !== b.generation || a.signs !== b.signs || titleOfCouple(a) !== titleOfCouple(b)) return false;
  if (a.title && b.title && a.title !== b.title) return false;
  const [short, long] = a.words.length <= b.words.length ? [a, b] : [b, a];
  const isAsLong = short.words.length === long.words.length;
  if (long.words.length === 1) return a.title === b.title && isSameWord(a.words[0]!, b.words[0]!);
  // "MaryAnn Lee" is Mary Ann Lee.
  if (short.words.length > 1 && isSameWord(a.words.join(""), b.words.join(""))) return true;
  if (a.signs) return isAsLong && short.words.every((word, i) => isSameWord(word, long.words[i]!));
  return isSameInOrder(short, long) || isSameTurned(short, long);
}
