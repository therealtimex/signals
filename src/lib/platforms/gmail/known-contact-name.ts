import { hasWords, isWrittenTogether, nameWords } from "@/lib/platforms/gmail/takeout-parse";

type Part = "firstName" | "lastName";
type StoredName = { name: string } & Record<Part, string | null>;
type CardName = { name?: string } & Partial<Record<Part, string | null>>;
type ChangedParts = Partial<Record<Part, string>>;

/** Where a part of a name stands in the words of a full name: its first word, and the one after it. */
type Place = { from: number; to: number };

const wordsOf = (name: string) => nameWords(name).split(" ").filter(Boolean);

const apart = (a: Place, b: Place | undefined) => !b || a.to <= b.from || b.to <= a.from;

/** Every place where the words of a part stand one after the other. Letters inside a word don't count: "Li" isn't in "Lin". */
function placesOf(part: string[], words: string[]): Place[] {
  if (part.length === 0) return [];
  return words.flatMap((_, from) =>
    part.every((word, i) => words[from + i] === word) ? [{ from, to: from + part.length }] : [],
  );
}

/** A place for the first and one for the last name that share no word, the first as early and the last as late as possible. */
function placesApart(firsts: Place[], lasts: Place[]): Record<Part, Place> | undefined {
  for (const firstName of firsts) {
    const lastName = lasts.findLast((place) => apart(place, firstName));
    if (lastName) return { firstName, lastName };
  }
  return undefined;
}

/** Whether a shown name has the first and the last name, each in words of its own or both written together as in "王伟". */
function showsBoth(shown: string, firstName: string, lastName: string): boolean {
  const words = wordsOf(shown);
  const first = wordsOf(firstName);
  const last = wordsOf(lastName);
  if (placesApart(placesOf(first, words), placesOf(last, words))) return true;
  return words.some((word) => isWrittenTogether(word, first.join(" "), last.join(" ")));
}

/** The words of a stored name as they are compared, and where each one is written. "Smith-Jones" and "O'Brien" are one word. */
function writtenWords(name: string) {
  return [...name.matchAll(/[\p{L}\p{M}\p{N}\p{Pd}'’.]+/gu)]
    .map((match) => ({ key: nameWords(match[0]), start: match.index, end: match.index + match[0].length }))
    .filter((word) => word.key);
}

const partWords = (part: string | null) => writtenWords(part ?? "").map((word) => word.key);

/** The words of a name, where every Chinese or Korean character counts as one: "王伟" has no space to split it at. */
const characterWords = (name: string) => partWords(name.normalize("NFKC").replace(/[\p{Script=Han}\p{Script=Hangul}]/gu, " $& "));

/**
 * Whether the stored name already says a part of the card, and maybe more: the last name "Smith Jr."
 * says "Smith". A part that isn't stored can be in the full name, in words that no other part needs.
 */
function says(known: StoredName, card: CardName, part: Part): boolean {
  const otherPart = part === "firstName" ? "lastName" : "firstName";
  const stored = known[part];
  const value = card[part] ?? "";
  if (stored) {
    const words = partWords(stored);
    if (hasWords(words, partWords(value))) return true;
    // "王伟" typed as one name is stored as the first name. Stored beside a last name, "伟明" and "伟" are two names.
    return (!known[otherPart] || words.length > 1) && hasWords(characterWords(stored), characterWords(value));
  }
  const isWholeName = partWords(known[otherPart]).length === partWords(known.name).length;
  const other = isWholeName ? card[otherPart] : known[otherPart] || card[otherPart];
  return hasWords(characterWords(known.name), characterWords(`${value} ${other ?? ""}`));
}

/**
 * The stored full name with only the changed parts replaced. Everything else in it stays: a middle
 * name, a suffix, and a longer form of the same name. No word of it counts for both parts.
 */
function withChangedParts(known: StoredName, card: CardName): string {
  const changed = changedParts(known, card);
  const written = writtenWords(known.name);
  const words = written.map((word) => word.key);
  const old = { firstName: partWords(known.firstName), lastName: partWords(known.lastName) };
  const firsts = placesOf(old.firstName, words);
  const lasts = placesOf(old.lastName, words);
  const places: Partial<Record<Part, Place>> = placesApart(firsts, lasts) ?? {
    firstName: firsts[0],
    lastName: lasts.at(-1),
  };
  // Both stand only in the same words, as in "James" for James James: these are the part that didn't change.
  if (places.firstName && places.lastName && !apart(places.firstName, places.lastName)) {
    delete places[changed.firstName && !changed.lastName ? "firstName" : "lastName"];
  }

  const edits: { start: number; end: number; value: string }[] = [];
  for (const part of ["firstName", "lastName"] as const) {
    const value = changed[part];
    const valueWords = partWords(value ?? null);
    if (!value || valueWords.length === 0) continue;
    const own = places[part];
    const other = places[part === "firstName" ? "lastName" : "firstName"];

    // The same words are written anew. Otherwise the name can already say it, in a longer form or in another place.
    const sameWords = own && valueWords.join(" ") === old[part].join(" ");
    if (!sameWords) {
      if (known[part] && says(known, card, part)) continue;
      const said = placesOf(valueWords, words).filter((place) => apart(place, other));
      if (said.length > 0) {
        places[part] = part === "firstName" ? said[0] : said.at(-1);
        continue;
      }
      if (says(known, card, part)) continue;
    }
    if (own) {
      edits.push({ start: written[own.from]!.start, end: written[own.to - 1]!.end, value });
    } else if (other && other.to - other.from === words.length) {
      // A name that is only the other part loses nothing when this one is added.
      const at = part === "firstName" ? 0 : known.name.length;
      edits.push({ start: at, end: at, value: part === "firstName" ? `${value} ` : ` ${value}` });
    }
  }

  return edits
    .sort((a, b) => b.start - a.start || b.end - a.end)
    .reduce((name, { start, end, value }) => name.slice(0, start) + value + name.slice(end), known.name)
    .trim();
}

/**
 * The first and last name of a card that aren't the stored ones. Some address books write "ạ" as
 * two characters; that is no change.
 */
export function changedParts(known: StoredName, card: CardName): ChangedParts {
  const changed = (part: Part) =>
    card[part] && card[part].normalize("NFC") !== known[part]?.normalize("NFC") ? card[part] : undefined;
  return { firstName: changed("firstName"), lastName: changed("lastName") };
}

/**
 * Whether the stored first name is only the beginning of the card's one, while the full name has all
 * of it and the card's last name too. A name typed as one is split at its first space, so "Mary Ann
 * Lee Jr." is stored with the first name "Mary", and a card for Mary Ann Lee changes nothing in it.
 */
function isSplitTooEarly(known: StoredName, card: CardName): boolean {
  const words = partWords(known.name);
  const first = partWords(card.firstName ?? null);
  const storedFirst = partWords(known.firstName);
  if (storedFirst.length === 0 || first.length <= storedFirst.length) return false;
  if (placesOf(storedFirst, first)[0]?.from !== 0 || placesOf(first, words)[0]?.from !== 0) return false;
  return !card.lastName || placesOf(partWords(card.lastName), words).some((place) => place.from >= first.length);
}

/**
 * Whether the full name has every word of the card's first and last name, while the stored first and
 * last name are only a guess. They are when they are just the full name split at its first space,
 * which is wrong with the family name in front: "Nguyễn Văn Đức" gets the first name "Nguyễn". They
 * still are when a card has corrected only one of them, so that both can't be in the full name.
 */
function isSaidAsTyped(known: StoredName, card: CardName): boolean {
  const together = [known.firstName, known.lastName].filter(Boolean).join(" ");
  const words = characterWords(known.name);
  if (known.name !== together && hasWords(words, characterWords(together))) return false;
  return hasWords(words, characterWords(`${card.firstName ?? ""} ${card.lastName ?? ""}`));
}

/**
 * The full name of a known contact after a Google card changed its first or last name: the stored
 * one with only the changed parts replaced, or the one the card shows. That one has to have both
 * parts, because a card can show less, like only a nickname. And it must not drop anything while
 * the stored name says all that the card says: a contact typed as "John Smith Jr." has the last
 * name "Smith Jr.", and a card for John Smith is no reason to lose the "Jr.".
 */
export function nameAfterCard(known: StoredName, card: CardName): string {
  const changed = changedParts(known, card);
  const staysAsTyped = isSplitTooEarly(known, card) || isSaidAsTyped(known, card);
  const { name, firstName, lastName } = card;
  if (name && firstName && lastName && showsBoth(name, firstName, lastName)) {
    const isNew = (["firstName", "lastName"] as const).some(
      (part) => changed[part] && !says(known, card, part),
    );
    if ((isNew && !staysAsTyped) || hasWords(wordsOf(name), wordsOf(known.name))) return name;
  }
  return staysAsTyped ? known.name : withChangedParts(known, card);
}
