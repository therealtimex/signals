import { db } from "@/lib/db/client";
import { getContactById, parseName, updateContact, type ContactWriteInput } from "@/lib/db/queries/contacts";
import { nameChange } from "@/lib/platforms/gmail/known-contact-name";
import {
  fullNameOf,
  hasRealName,
  isAddition,
  isRealName,
  isSameWord,
  isTitle,
  nameField,
  namesFit,
  saysLess,
  type PersonName,
} from "@/lib/platforms/gmail/same-person";
import { nameWords } from "@/lib/platforms/gmail/takeout-parse";

type Names = { name: string; firstName: string | null; lastName: string | null };

const wordsOf = (text: string) => nameWords(text).split(" ").filter(Boolean);
const areSameWords = (a: string[], b: string[]) => a.length === b.length && a.every((word, i) => isSameWord(word, b[i]!));

/**
 * The other half of a full name, when one half is known: what stands before or behind it, as in "Alice Hill",
 * "Hill, Alice" and "ALICE HILL Jr.". A title and a suffix belong to neither.
 */
function otherHalf(shown: string, half: string): string | undefined {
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

/**
 * Write what a Google card or person says to a contact Signals already has. A value Google doesn't
 * have is undefined here and changes nothing.
 *
 * `updateContact` makes the full name of the first and last name, which drops a middle name or a
 * suffix ("John Smith Jr." becomes "John Smith"). So a first or last name that is already stored
 * isn't passed on. `nameChange` says what becomes of the full name when one did change, for
 * which it can need `seen`, the name the card had before.
 *
 * A contact without a real name, such as one that is called like its email address, gets the card's.
 */
export function updateKnownContact(
  contactId: string,
  card: ContactWriteInput,
  { source, seen, isFromCard }: { source?: string; seen?: PersonName; isFromCard?: boolean } = {},
): void {
  const stored = getContactById(contactId);
  if (!stored) return;
  const { name: _name, ...details } = card;
  const change: Partial<Names> =
    (isRealName(stored.name) ? undefined : nameOfUnnamed(stored, card)) ?? nameChange(stored, card, seen, isFromCard);
  // An import never makes a name say less: with "A. Hill" on a card, Alice Hill stays Alice Hill.
  const { name, firstName, lastName } = saysLess({ name: change.name }, stored) ? {} : change;

  db.transaction(() => {
    updateContact(contactId, { ...details, firstName, lastName }, source);
    if (name) updateContact(contactId, { name }, source);
  });
}
