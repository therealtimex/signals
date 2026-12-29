import { foldLatinLetters } from "@/lib/contacts/dedupe/normalize";
import { db } from "@/lib/db/client";
import { getContactById, parseName, updateContact, type ContactWriteInput } from "@/lib/db/queries/contacts";
import { nameChange } from "@/lib/platforms/gmail/known-contact-name";
import {
  countFullWords,
  fullNameOf,
  hasFullName,
  hasRealName,
  isAddition,
  isRealName,
  isSameWord,
  isTitle,
  nameField,
  namesFit,
  readName,
  saysLess,
  simpleTitles,
  withoutPartner,
  type PersonName,
} from "@/lib/platforms/gmail/same-person";
import type { KnownContact } from "@/lib/platforms/gmail/find-known-contact";
import { nameWords } from "@/lib/platforms/gmail/takeout-parse";

type Names = { name: string; firstName: string | null; lastName: string | null };
type OtherNames = (contact: KnownContact) => PersonName[];

const wordsOf = (text: string) => nameWords(text).split(" ").filter(Boolean);
const areSameWords = (a: string[], b: string[]) => a.length === b.length && a.every((word, i) => isSameWord(word, b[i]!));

/**
 * The other half of a full name, when one half is known: what stands before or behind it, as in "Alice Hill",
 * "Hill, Alice" and "ALICE HILL Jr.". A title and a suffix belong to neither.
 */
function otherHalf(shown: string, half: string): string | undefined {
  // Nobody is called like that, and trying every place in it would take long.
  if (shown.length > 1000) return undefined;
  const isWord = (is: (word: string) => boolean) => (text: string) => wordsOf(text).every(is);
  const all = shown.split(/[\s,]+/).filter((text) => wordsOf(text).length > 0);
  const start = all.findIndex((text) => !isWord(isTitle)(text));
  const texts = all.slice(Math.max(start, 0), all.findLastIndex((text) => !isWord(isAddition)(text)) + 1);
  const known = wordsOf(half);
  for (let at = 1; at < texts.length; at++) {
    const [front, back] = [texts.slice(0, at).join(" "), texts.slice(at).join(" ")];
    if (areSameWords(wordsOf(front), known)) return back;
    if (areSameWords(wordsOf(back), known)) return front;
  }
  return undefined;
}

/** The first and last name in a full name of which one is known. */
function splitBeside(shown: string, { firstName, lastName }: PersonName): Pick<Names, "firstName" | "lastName"> | undefined {
  const last = firstName && otherHalf(shown, firstName);
  if (last) return { firstName, lastName: last };
  const first = lastName && otherHalf(shown, lastName);
  return first ? { firstName: first, lastName } : undefined;
}

/**
 * The name of a contact that is called like its address or "Unknown", after its card came. The card's name
 * counts. What the card doesn't say of the first and the last name stays, as far as the contact has it.
 * Undefined when nobody knows a full name.
 */
function nameOfUnnamed(stored: PersonName, card: PersonName): Names | undefined {
  const own = { firstName: nameField(stored.firstName) ?? null, lastName: nameField(stored.lastName) ?? null };
  const isWhole = isRealName(own.firstName) && isRealName(own.lastName);
  if (!hasRealName(card) || (isWhole && saysLess(card, own))) return isWhole ? { name: fullNameOf(own), ...own } : undefined;

  const shown = fullNameOf(card);
  const shownWords = wordsOf(shown);
  const { firstName, lastName } = card;
  if (firstName && lastName) return { name: shown, firstName, lastName };
  const joined = (parts: Pick<Names, "firstName" | "lastName">): Names => {
    const isShown = [parts.firstName, parts.lastName].flatMap((part) => wordsOf(part ?? "")).every((word) => shownWords.some((other) => isSameWord(word, other)));
    return { ...parts, name: isShown ? shown : fullNameOf(parts) };
  };
  if (firstName || lastName) {
    const split = splitBeside(shown, card);
    if (split) return { name: shown, ...split };
    const parts = { firstName: firstName ?? own.firstName, lastName: lastName ?? own.lastName };
    return parts.firstName && parts.lastName ? joined(parts) : { name: shown, ...parts };
  }

  if (isWhole && namesFit(card, own)) return joined(own);
  const parts = splitBeside(shown, own);
  if (parts) return { name: shown, ...parts };
  // One word is the half that the contact has, or the one it lacks.
  if (!isWhole && hasRealName(own) && shownWords.length === 1) {
    const isOwn = areSameWords(shownWords, wordsOf(fullNameOf(own)));
    return joined(isOwn ? own : { firstName: own.firstName ?? shown, lastName: own.lastName ?? shown });
  }
  return { name: shown, ...parseName(shown) };
}

type CardOptions = { seen?: PersonName; isFromCard?: boolean; keepsName?: boolean };

/** What a card changes in the name of a contact; a value that stays is undefined. */
function namesFrom(stored: KnownContact, card: ContactWriteInput, { seen, isFromCard, keepsName }: CardOptions = {}): Partial<Names> {
  const change: Partial<Names> =
    (isRealName(stored.name) ? undefined : nameOfUnnamed(stored, card)) ?? nameChange(stored, card, seen, isFromCard);
  // An import never makes a name say less: with "A. Hill" on a card, Alice Hill stays Alice Hill.
  return keepsName || saysLess({ name: change.name }, stored) ? {} : change;
}

/**
 * Write what a Google card or person says to a contact Signals already has. A value Google doesn't
 * have is undefined here and changes nothing.
 *
 * `updateContact` makes the full name of the first and last name, which drops a middle name or a
 * suffix ("John Smith Jr." becomes "John Smith"). So a first or last name that is already stored
 * isn't passed on. `nameChange` says what becomes of the full name when one did change, for
 * which it can need `seen`, the name the card had before.
 *
 * With `keepsName` the card changes nothing in the name.
 *
 * A contact without a real name, such as one that is called like its email address, gets the card's.
 */
export function updateKnownContact(
  contactId: string,
  card: ContactWriteInput,
  { source, ...options }: CardOptions & { source?: string } = {},
): void {
  const stored = getContactById(contactId);
  if (!stored) return;
  const { name: _name, ...details } = card;
  const { name, firstName, lastName } = namesFrom(stored, card, options);

  db.transaction(() => {
    updateContact(contactId, { ...details, firstName, lastName }, source);
    if (name) updateContact(contactId, { name }, source);
  });
}

/** The shown name of somebody, or the first and last name when only they say who it is, as with "Hill" shown for Alice Hill. */
function fullerNameOf(person: PersonName): string {
  const parts = [person.firstName, person.lastName].filter(isRealName).join(" ");
  const shown = fullNameOf(person);
  return countFullWords(shown) < 2 && countFullWords(parts) > 1 ? parts : shown;
}

/**
 * Whether a text is only a name, with nothing that says something else about its owner. "Jane (Acme)", "Jane | SaaS Growth",
 * "Jane 🚀", "Jane from Acme", "Jane und Bob" and "Jane - Acme" aren't. That "Jane Acme" isn't one either can't be seen.
 */
const isPlain = (name: string) => /^[\p{L}\p{M}\s.,'’‘`·・-]+$/u.test(name) && !/\s(?:via|from|at|and|und|và|of|for)\s|\s-|-\s/iu.test(name.normalize("NFC"));

/** Whether nothing but a suffix stands behind a comma. "Hill, Alice" and "Jane, Acme" look the same, so neither completes a name. */
const isWithoutReorder = (name: string) => name.split(",").slice(1).every((text) => wordsOf(text).every(isAddition));

const capitals = (text: string) => [...text].map((letter) => letter !== letter.toLowerCase()).join();

/** Whether a word is the one that was typed. Accents can be added, and "reed" or "REED" can become Reed, but McReed never MCREED. */
function isAsTyped(typed: string, word: string): boolean {
  if (![word.toLowerCase(), foldLatinLetters(word)].includes(typed.toLowerCase())) return false;
  return [typed.toLowerCase(), typed.toUpperCase()].includes(typed) || capitals(typed) === capitals(word);
}

/**
 * Whether every word of a typed name comes back in another one, and an initial as the beginning of a word: "Duc" does in "Đức Nguyễn",
 * but not Đức in "Duc Nguyen", nor Jon in "John Moss". A title in front can go, and "Jr." is added again by `takeNameOf`.
 */
function keepsWordsOf(own: string, name: string): boolean {
  const written = (text: string) => text.normalize("NFC").split(/[\s,.]+/).filter(Boolean);
  const words = written(name);
  const typed = written(own);
  const start = Math.max(typed.findIndex((text) => !isTitle(text.toLowerCase())), 0);
  return typed
    .slice(start, readName(own).generation ? -1 : undefined)
    .every((text) => words.some((word) => isAsTyped(text, [...text].length === 1 ? [...word][0]! : word)));
}

/**
 * Whether a name is another one with a first or last name more, or with one written out: "Alice Hill" for "Hill", "Mr. Hill"
 * and "A. Hill". Every word that is there has to stay as it was typed, so "J.R. Smith" isn't James Smith. With something else in it,
 * such as an emoji, a name isn't completed.
 */
function isCompletedBy(own: string, name: string): boolean {
  // "김민" is a whole name, although "김민수" has all of it.
  if (/^[\p{Script=Han}\p{Script=Hangul}]{2,}$/u.test(own.replace(/[\s,]+/g, ""))) return false;
  if (!isPlain(own) || !keepsWordsOf(own, name) || !isWithoutReorder(name) || !saysLess({ name: own }, { name })) return false;
  const lost = withoutPartner(readName(simpleTitles(own)).words, readName(name).words).left;
  return !lost.some((word) => /\p{L}/u.test(word)) && countFullWords(name) > countFullWords(own);
}

/** The first and last name in a full name, where "Dr." is neither: "Dr. Jane Hill" is Jane, Hill. */
function splitWithoutTitle(name: string): ReturnType<typeof parseName> {
  const texts = name.trim().split(/\s+/);
  const start = texts.findIndex((text) => !wordsOf(text).every(isTitle));
  return parseName(texts.slice(Math.max(start, 0)).join(" "));
}

/**
 * What `takeNameOf` writes: the name of somebody who was just put on a contact, when its own name doesn't say who it is. Otherwise the next one
 * with the same address would be put there as well (#766). Only a plain name counts, never one that can't be any of the
 * contact's other names: "Mrs. Hill", with whom Alice was merged, is never Anna Hill. Nor is "Hill" with the first name Alice.
 *
 * A contact without a name gets it. A short name, such as "Hill" or "A. Hill", was typed by somebody. It is only completed,
 * and only with `completes`: when somebody who isn't a stranger says it, and says it of the person with this address. The first
 * and last name that are stored beside it are completed as well, never replaced: "Smith" with the first name J.R. isn't James. A contact
 * that is called like its address, but has a first and a last name, is shown by these.
 */
function cardToTake(contact: KnownContact, person: PersonName, otherNames: OtherNames, completes: boolean): PersonName & { name: string } | undefined {
  if (!hasRealName(person)) return undefined;
  const isShown = isRealName(contact.name);
  const isPossible = (other: PersonName) => namesFit(person, other) || namesFit(other, person);
  const own = fullNameOf(contact);
  const parts = [contact.firstName, contact.lastName].filter(isRealName).join(" ");
  if (hasFullName(contact)) {
    return isShown || !isPossible(contact) ? undefined : { name: own, firstName: contact.firstName, lastName: contact.lastName };
  }

  const { firstName, lastName } = person;
  let name = fullerNameOf(person);
  if (![name, firstName, lastName].every((text) => !text || isPlain(text))) return undefined;
  if (own) {
    if (!completes || ![own, parts].every((text) => !text || isCompletedBy(text, name))) return undefined;
    // "Hill Jr." is Alice Hill Jr. then.
    if (readName(own).generation && !readName(name).generation) name = `${name} ${own.trim().split(/[\s,]+/).at(-1)}`;
  }
  if (!isPossible({ name: parts })) return undefined;
  // Asked last, because it can go through all contacts.
  if (!otherNames(contact).filter(hasRealName).every(isPossible)) return undefined;
  const split = !isShown || (firstName && lastName) ? { firstName, lastName } : splitWithoutTitle(name);
  return { name, ...split };
}

/** Give a contact the name of somebody who was just put on it, when its own doesn't say who it is. Returns whether the name is another one now. */
export function takeNameOf(
  contact: KnownContact,
  person: PersonName,
  otherNames: OtherNames,
  { source, completes }: { source?: string; completes: boolean },
): boolean {
  const card = cardToTake(contact, person, otherNames, completes);
  if (!card) return false;
  updateKnownContact(contact.id, card, { source });
  return getContactById(contact.id)?.name !== contact.name;
}

/** The contact as `takeNameOf` would leave it. Writes nothing, so it can be asked about a contact that a preview only plans. */
export function withNameOf(contact: KnownContact, person: PersonName, otherNames: OtherNames, completes: boolean): KnownContact {
  const card = cardToTake(contact, person, otherNames, completes);
  if (!card) return contact;
  // A changed first or last name always comes with the full one.
  const { name, firstName, lastName } = namesFrom(contact, card);
  return {
    ...contact,
    name: name || contact.name,
    firstName: firstName === undefined ? contact.firstName : firstName,
    lastName: lastName === undefined ? contact.lastName : lastName,
  };
}
