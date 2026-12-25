import { isAddition, isSameName, isSameWord, isTitle } from "@/lib/platforms/gmail/same-person";
import { hasWords, isWrittenTogether, nameWords } from "@/lib/platforms/gmail/takeout-parse";

type Part = "firstName" | "lastName";
type StoredName = { name: string } & Record<Part, string | null>;
type CardName = { name?: string | null } & Partial<Record<Part, string | null>>;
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
function changedParts(known: StoredName, card: CardName): ChangedParts {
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
 * Whether a card shows the stored name with the family name at the other end or with a comma. That is no change: "Hà Đỗ" and
 * "Đỗ, Hà" are how Google can show the "Đỗ Hà" typed in Signals.
 */
function isOnlyReordered(known: StoredName, card: CardName, how: "letters" | "accents count"): boolean {
  const [shownWords, storedWords] = [wordsOf(card.name ?? ""), wordsOf(known.name)];
  if (shownWords.length !== storedWords.length) return false;
  if (!card.name?.includes(",") && shownWords.join(" ") === storedWords.join(" ")) return false;
  return [{ name: known.name }, known].some((own) => isSameName(card, own, how));
}

/**
 * The full name of a known contact after a Google card changed its first or last name: the stored
 * one with only the changed parts replaced, or the one the card shows. That one has to have both
 * parts, because a card can show less, like only a nickname. And it must not drop anything while
 * the stored name says all that the card says: a contact typed as "John Smith Jr." has the last
 * name "Smith Jr.", and a card for John Smith is no reason to lose the "Jr.".
 */
function nameAfterCard(known: StoredName, card: CardName, isFromCard: boolean): string {
  const changed = changedParts(known, card);
  const staysAsTyped = isSplitTooEarly(known, card) || isSaidAsTyped(known, card);
  const { name, firstName, lastName } = card;
  if (name && firstName && lastName && showsBoth(name, firstName, lastName)) {
    const isNew = (["firstName", "lastName"] as const).some(
      (part) => changed[part] && !says(known, card, part),
    );
    // When the stored name came from the card, its two names were corrected.
    const isReordered = !isFromCard && isOnlyReordered(known, card, "letters");
    // Google shows "Mai Trần Ngọc" for Trần Ngọc Mai, with Trần Ngọc as the last name. That is no new name either.
    if (isReordered && isOnlyReordered(known, card, "accents count")) return known.name;
    if ((isNew && !staysAsTyped) || (!isReordered && hasWords(wordsOf(name), wordsOf(known.name)))) return name;
  }
  return staysAsTyped ? known.name : withChangedParts(known, card);
}

/**
 * What is known of a first and last name that Signals only made by splitting the full name at its
 * first space, which takes "Nguyễn" for the first name of Nguyễn Văn Đức (#767). `certain` is the
 * part that a Google card has corrected since; the other one is still the guess.
 */
type Guess = { firstName: string; lastName: string; certain: Partial<Record<Part, string>> };

function readGuess({ name, firstName, lastName }: StoredName): Guess | undefined {
  const spaces = (text: string | null) => (text ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
  const [first = "", ...rest] = spaces(name).split(" ");
  const last = rest.join(" ");
  // In "James James" it makes no difference which one is which.
  if (!last || last === first || !firstName || !lastName) return undefined;
  const isFirst = spaces(firstName) === first;
  const isLast = spaces(lastName) === last;
  if (isFirst && isLast) return { firstName: first, lastName: last, certain: {} };

  const words = characterWords(name);
  if (isLast && hasWords(words, characterWords(firstName))) {
    return { firstName: first, lastName: last, certain: { firstName } };
  }
  // John Q. Smith with the last name Smith was entered that way. Both can't be the "Nguyễn" of Nguyễn Văn Đức.
  const lasts = placesOf(characterWords(lastName), words);
  if (isFirst && lasts.length > 0 && !placesApart(placesOf(characterWords(first), words), lasts)) {
    return { firstName: first, lastName: last, certain: { lastName } };
  }
  return undefined;
}

/**
 * Whether these words stand at the beginning or the end of a full name, not counting a title and a
 * suffix, or next to its comma, as in "Nguyễn, Kim B.". Only there a card's first or last name alone
 * says which part it is: the "Ann" of Mary Ann Lee can belong to the first name or be the middle name.
 */
function isAtAnEnd(part: string, name: string): boolean {
  const words = characterWords(name);
  const start = words.length > 1 && isTitle(words[0]!) ? 1 : 0;
  const comma = name.includes(",") ? characterWords(name.slice(0, name.indexOf(","))).length : 0;
  const end = words.findLastIndex((word) => !isAddition(word)) + 1;
  return placesOf(characterWords(part), words).some(({ from, to }) => [0, start, comma].includes(from) || [comma, end].includes(to));
}

/** The words of the full name that are its first and its last name, as far as something shows it. */
function shownParts(name: string, guess: Guess, card: CardName, seen: CardName | undefined): Partial<Record<Part, string>> {
  const written = writtenWords(name);
  const words = written.map((word) => word.key);
  const textAt = ({ from, to }: Place) => name.slice(written[from]!.start, written[to - 1]!.end);
  const placeBefore = (part: Part): Place | undefined => {
    for (const value of [guess.certain[part], seen?.[part]]) {
      const places = placesOf(partWords(value ?? null), words);
      if (places.length > 0) return part === "firstName" ? places[0] : places.at(-1);
    }
    return undefined;
  };
  // "Jon" shows that "John" is the first name.
  const placeOnCard = (part: Part): Place | undefined => {
    const wanted = partWords(card[part] ?? null);
    const from = words.findIndex((_, at) => wanted.length > 0 && wanted.every((word, i) => words[at + i] && isSameWord(word, words[at + i]!)));
    return from < 0 ? undefined : { from, to: from + wanted.length };
  };

  const before = { firstName: placeBefore("firstName"), lastName: placeBefore("lastName") };
  const onCard = { firstName: placeOnCard("firstName"), lastName: placeOnCard("lastName") };
  const placeOf = (part: Part, other: Part): Place | undefined => {
    const place = onCard[part];
    if (before[part] || !place) return before[part];
    return before[other] || onCard[other] || isAtAnEnd(textAt(place), name) ? place : undefined;
  };
  const places = { firstName: placeOf("firstName", "lastName"), lastName: placeOf("lastName", "firstName") };
  if (places.firstName && places.lastName && !apart(places.firstName, places.lastName)) return {};
  // With only one other word in the name, that one is the other part.
  if (words.length === 2 && !words.some(isAddition)) {
    for (const [part, other] of [["firstName", "lastName"], ["lastName", "firstName"]] as const) {
      const place = places[part];
      if (place && !places[other] && place.to - place.from === 1) places[other] = { from: 1 - place.from, to: 2 - place.from };
    }
  }
  return {
    firstName: places.firstName && textAt(places.firstName),
    lastName: places.lastName && textAt(places.lastName),
  };
}

/**
 * What a Google card changes in the name of a known contact; a value that stays is undefined.
 * `seen` is the name the card had before, and `isFromCard` says that the stored full name is the one the card had.
 *
 * A guessed first or last name doesn't say which words of the full name it is. So a card with only
 * one of them changes it only when its old value, or the card itself, shows its place. Otherwise the
 * whole name stays as it is.
 */
export function nameChange(
  known: StoredName,
  card: CardName,
  seen?: CardName,
  isFromCard = false,
): { name?: string } & ChangedParts {
  const guess = readGuess(known);
  const { name: shown, firstName, lastName } = card;
  const firstWords = partWords(firstName ?? null);
  const isLikeGuess = !!lastName && firstWords.length > 0 && placesOf(firstWords, partWords(known.name))[0]?.from === 0;
  if (!guess || isLikeGuess || (firstName && lastName && showsBoth(shown ?? "", firstName, lastName))) {
    const changed = changedParts(known, card);
    if (!changed.firstName && !changed.lastName) return {};
    // A first and a last name that somebody entered stay with the full name. With those of Google beside it, such as Quang and
    // Minh Trần beside Trần Quang Minh, the next card of the same person wouldn't fit any more.
    // Those that an earlier card brought weren't entered: Google can correct them, and only the full name stays.
    if (!guess && !isFromCard && known.firstName && known.lastName && isOnlyReordered(known, card, "accents count")) {
      const own = changedParts(known, seen ?? {});
      const isOfCard = !!seen?.firstName && !!seen.lastName && !own.firstName && !own.lastName;
      return isOfCard ? { ...changed, name: known.name } : {};
    }
    const stored = guess ? { name: known.name, firstName: guess.firstName, lastName: guess.lastName } : known;
    return { ...changed, name: nameAfterCard(stored, card, isFromCard) };
  }

  const parts = shownParts(known.name, guess, card, seen);
  const stored = { name: known.name, firstName: parts.firstName ?? null, lastName: parts.lastName ?? null };
  const hasBoth = !!firstName && !!lastName && hasWords(characterWords(known.name), characterWords(`${firstName} ${lastName}`));
  const isSaid = (part: Part) => !!card[part] && (hasBoth || isAtAnEnd(card[part], known.name));
  const arrives = (part: Part) => !!card[part] && (!!parts[part] || isSaid(part));
  const arriving: CardName = {
    firstName: arrives("firstName") ? firstName : undefined,
    lastName: arrives("lastName") ? lastName : undefined,
  };
  if (!arriving.firstName && !arriving.lastName) return {};

  const name = withChangedParts(stored, arriving);
  const at = name.search(/\s/);
  const isNew = name !== known.name;
  const guessed = { firstName: isNew ? name.slice(0, at) : undefined, lastName: isNew ? name.slice(at).trim() : undefined };
  // The part that isn't on the card is known by now, or the guess for the new name. So is a word in the middle,
  // which an older card called the first or the last name: it can be corrected, but it isn't a part by itself.
  const partAfter = (part: Part, other: Part) => {
    const isInside = !guess.certain[part] && !parts[other] && !isSaid(part) && !!parts[part] && !isAtAnEnd(parts[part], known.name);
    return isInside ? guessed[part] : arriving[part] ?? parts[part] ?? guessed[part];
  };
  const changed = changedParts(known, {
    firstName: partAfter("firstName", "lastName"),
    lastName: partAfter("lastName", "firstName"),
  });
  return changed.firstName || changed.lastName || isNew ? { ...changed, name } : {};
}
