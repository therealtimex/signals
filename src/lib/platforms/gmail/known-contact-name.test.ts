import { describe, expect, it } from "vitest";
import { nameChange } from "@/lib/platforms/gmail/known-contact-name";

type Person = { given: string; family: string; middle?: string; familyFirst?: boolean };
type Card = { name?: string; firstName?: string; lastName?: string };
type Stored = { name: string; firstName: string | null; lastName: string | null };

const PEOPLE: Person[] = [
  { given: "John", family: "Smith" },
  { given: "Alice", family: "Hill", middle: "Jane" },
  { given: "Đức", family: "Nguyễn", middle: "Văn", familyFirst: true },
  { given: "Hà", family: "Đỗ", familyFirst: true },
  { given: "伟", family: "王", familyFirst: true },
  { given: "민준", family: "김", familyFirst: true },
];
const NEW_GIVEN = ["Dũng", "Paula", "芳", "서준"];
const NEW_FAMILY = ["Trần", "King", "李"];

const full = ({ given, family, middle, familyFirst }: Person) =>
  (familyFirst ? [family, middle, given] : [given, middle, family]).filter(Boolean).join(" ");
const guessed = (name: string): Stored => {
  const at = name.indexOf(" ");
  return { name, firstName: name.slice(0, at), lastName: name.slice(at + 1) };
};
const after = (known: Stored, card: Card, seen?: Card, isFromCard?: boolean): Stored => {
  const { name = known.name, firstName = known.firstName, lastName = known.lastName } = nameChange(known, card, seen, isFromCard);
  return { name, firstName, lastName };
};

/** One part changed: the card before and after it, and the person after it. */
const CHANGES = PEOPLE.flatMap((person) => [
  ...NEW_GIVEN.map((given) => ({ person, had: { firstName: person.given }, has: { firstName: given }, now: { ...person, given } })),
  ...NEW_FAMILY.map((family) => ({ person, had: { lastName: person.family }, has: { lastName: family }, now: { ...person, family } })),
]);

describe("a full name split at its first space, every person and every change of one part", () => {
  it("has enough different cases", () => {
    expect(new Set(CHANGES.map((change) => JSON.stringify(change))).size).toBe(42);
  });

  it.each(["", " Jr."])("a card that never had the old value changes nothing (%s)", (suffix) => {
    for (const { person, has } of CHANGES) {
      const known = guessed(full(person) + suffix);
      expect(after(known, has), `${known.name} + ${JSON.stringify(has)}`).toEqual(known);
    }
  });

  it.each(["", " Jr."])("the old value of the card shows what to replace (%s)", (suffix) => {
    for (const { person, had, has, now } of CHANGES) {
      const known = guessed(full(person) + suffix);
      const label = `${known.name}: ${JSON.stringify(had)} to ${JSON.stringify(has)}`;
      const once = after(known, has, had);
      expect(once.name, label).toBe(full(now) + suffix);
      expect(once, label).toMatchObject(has);
      expect(after(once, has, has), `${label}, again`).toEqual(once);
    }
  });

  it("the old value also shows it when an earlier version had already stored that part", () => {
    // "John" is also what the split of John Smith gives, so there it shows nothing.
    for (const { person, had, has, now } of CHANGES.filter(({ person }) => person.familyFirst)) {
      const known = { ...guessed(full(person)), ...had };
      const label = `${known.name}: ${JSON.stringify(had)} to ${JSON.stringify(has)}`;
      expect(after(known, had).name, label).toBe(known.name);
      expect(after(known, has).name, label).toBe(full(now));
    }
  });

  it("the parts are never mixed up over several changes, with the card as it was before each", () => {
    for (const person of PEOPLE) for (const given of NEW_GIVEN) for (const family of NEW_FAMILY) {
      let known = guessed(full(person));
      const cards: Card[] = [
        { firstName: person.given },
        { firstName: given },
        { firstName: given, lastName: person.family, name: "Nick" },
        { firstName: given, lastName: family, name: "Nick" },
      ];
      cards.forEach((card, i) => (known = after(known, card, cards[i - 1])));
      expect(known, `${full(person)} to ${given}, ${family}`).toEqual({
        name: full({ ...person, given, family }),
        firstName: given,
        lastName: family,
      });
    }
  });

  it("names entered separately: the part that changed is replaced, without any older card", () => {
    for (const { person, has, now } of CHANGES.filter(({ person }) => person.familyFirst)) {
      const known = { name: full(person), firstName: person.given, lastName: person.family };
      expect(after(known, has), known.name).toEqual({ name: full(now), firstName: now.given, lastName: now.family });
    }
  });

  it("a card that shows both parts brings its full name", () => {
    for (const person of PEOPLE) for (const given of NEW_GIVEN) {
      const card = { name: full({ ...person, given }), firstName: given, lastName: person.family };
      expect(after(guessed(full(person)), card)).toEqual({ name: card.name, firstName: given, lastName: person.family });
    }
  });
});

it.each([
  // Stored name, the card, the name afterwards.
  ["John Smith", { firstName: "Jon" }, { name: "Jon Smith", firstName: "Jon", lastName: "Smith" }],
  ["Mary Ann Lee", { firstName: "Anne", lastName: "Li", name: "Nick" }, { name: "Mary Ann Lee" }],
  ["王小伟 Jr.", { name: "伟", firstName: "伟" }, { name: "王小伟 Jr." }],
  ["James Jr.", { lastName: "Smith" }, { name: "James Jr.", firstName: "James", lastName: "Jr." }],
  ["James James", { lastName: "King" }, { name: "James King", firstName: "James", lastName: "King" }],
  ["John", { lastName: "Smith" }, { name: "John Smith" }],
  ["Kim Hill", { lastName: "King" }, { name: "Kim Hill", firstName: "Kim", lastName: "Hill" }],
])("%s and a card %j", (name, card, expected) => {
  const known = name.includes(" ") ? guessed(name) : { name, firstName: name, lastName: null };
  expect(after(known, card)).toMatchObject(expected);
  expect(after(after(known, card), card, card)).toEqual(after(known, card));
});

it.each([
  // The contact, split at its space, and the card with its first and last name the other way round.
  ["Hà Đỗ", { name: "Đỗ Hà", firstName: "Đỗ", lastName: "Hà" }],
  ["Đỗ Hà", { name: "Đỗ, Hà", firstName: "Hà", lastName: "Đỗ" }],
  ["Smith John", { name: "John Smith", firstName: "John", lastName: "Smith" }],
])("%s and a card %j: the new order counts only when the name came from the card", (name, card) => {
  const { firstName, lastName } = card;
  expect(after(guessed(name), card, undefined, false)).toEqual({ name, firstName, lastName });
  expect(after(guessed(name), card, undefined, true)).toEqual({ name: card.name, firstName, lastName });
});

it("a card that has the family name at the other end by the contact's own first and last name doesn't turn the name round", () => {
  const known = { name: "Phạm Quyên Hà", firstName: "Phạm Quyên", lastName: "Hà" };
  expect(after(known, { name: "Hà Phạm Quyên", firstName: "Hà", lastName: "Phạm Quyên" }).name).toBe(known.name);
});

it.each([
  ["Trần Ngọc Mai", "Ngọc Mai", "Trần"],
  ["Trần Ngọc Mai", "Mai", "Trần"],
  ["Ngọc Mai Trần", "Ngọc Mai", "Trần"],
])("%s, entered as %s and %s, isn't turned round by the first and last name that Google makes of it", (name, firstName, lastName) => {
  const known = { name, firstName, lastName };
  const card = { name: "Mai Trần Ngọc", firstName: "Mai", lastName: "Trần Ngọc" };
  expect(after(known, card)).toEqual(known);
  expect(after(known, card, card)).toEqual(known);
  // Typed as one name, it was only split at its first space, so Google knows better. Without separate parts nothing says that
  // Ngọc Mai Trần is this name.
  expect(after(guessed(name), card)).toEqual({ ...card, name: name.startsWith("Trần") ? name : card.name });
  // The new order counts when the name came from the card, and so does a name with another word.
  expect(after(known, card, undefined, true).name).toBe(card.name);
  const married = { name: "Mai Huỳnh Ngọc", firstName: "Mai", lastName: "Huỳnh Ngọc" };
  expect(after(known, married)).toEqual(married);
  expect(after(known, married, card)).toEqual(married);
  // In the same order Google can still correct them.
  expect(after({ name, firstName: lastName, lastName: firstName }, { name, firstName, lastName })).toEqual(known);
});

it("takes a correction in Google of a first and last name that an earlier card brought", () => {
  const known = { name: "Trần Ngọc Mai", firstName: "Mai", lastName: "Trần Ngọc" };
  const before = { name: "Mai Trần Ngọc", firstName: "Mai", lastName: "Trần Ngọc" };
  const card = { name: "Ngọc Mai Trần", firstName: "Ngọc Mai", lastName: "Trần" };
  expect(after(known, card, before)).toEqual({ ...known, firstName: "Ngọc Mai", lastName: "Trần" });
  expect(after(known, { ...card, name: "Mai Trần Ngọc" }, before)).toEqual({ ...known, firstName: "Ngọc Mai", lastName: "Trần" });
  // Entered by somebody, they stay.
  expect(after(known, card, { name: "Mai Tran", firstName: "Mai", lastName: "Tran" })).toEqual(known);
});

describe("one word of a longer name that Signals had split, on a card with only a first or only a last name", () => {
  const NAMES = ["Mary Ann Lee", "Dr. Mary Ann Lee Jr.", "Ana María López Cruz", "Nguyễn Văn Đức", "Lê Thị Hồng Hà", "Hill Bob Kim"];
  /** The words that are neither a title nor a suffix. */
  const wordsIn = (name: string) => name.split(" ").filter((word) => !word.endsWith("."));

  it.each(["firstName", "lastName"] as const)("in the middle it doesn't say that it is the %s, however often the card comes", (part) => {
    for (const name of NAMES) for (const word of wordsIn(name).slice(1, -1)) {
      const known = guessed(name);
      const card = { [part]: word };
      expect(after(known, card), `${name} + ${word}`).toEqual(known);
      expect(after(known, card, card), `${name} + ${word}, again`).toEqual(known);
      // A correction of it still arrives in the full name, and the two parts stay the split of that name.
      expect(after(known, { [part]: "Zoë" }, card), `${name}: ${word} to Zoë`).toEqual(guessed(name.replace(word, "Zoë")));
    }
  });

  it.each(["firstName", "lastName"] as const)("at the beginning or the end it is the %s", (part) => {
    for (const name of NAMES) for (const word of [wordsIn(name)[0]!, wordsIn(name).at(-1)!]) {
      const once = after(guessed(name), { [part]: word });
      expect(once, `${name} + ${word}`).toMatchObject({ name, [part]: word });
      expect(after(once, { [part]: word }, { [part]: word })).toEqual(once);
    }
  });

  it.each(["Nguyễn, Kim B.", "van Berg, Kim B."])("%s: next to the comma it is a part too", (name) => {
    expect(after(guessed(name), { firstName: "Kim" })).toMatchObject({ name, firstName: "Kim" });
    expect(after(guessed(name), { lastName: name.split(/[ ,]+/).at(-3) })).toMatchObject({ name, lastName: name.split(/[ ,]+/).at(-3) });
  });

  it.each([
    ["Hill Anna K.", { firstName: "Anna", lastName: "K. Hill" }, { firstName: "Anna", lastName: "K. Hill" }],
    ["Nguyễn Anna Bob", { firstName: "Bob" }, { firstName: "Anna" }],
  ])("%s and a card %j that was %j: the first import already says it, and the next one changes nothing", (name, card, had) => {
    const once = after(guessed(name), card, had);
    expect(once).toEqual({ ...guessed(name), ...card });
    expect(after(once, card, card)).toEqual(once);
  });

  it("with both parts on the card it is what the card says", () => {
    const known = guessed("Ana María López Cruz");
    expect(after(known, { firstName: "María", lastName: "López", name: "Nick" })).toEqual({ ...known, firstName: "María", lastName: "López" });
    expect(after(known, { firstName: "María", lastName: "King", name: "Nick" })).toEqual(known);
  });
});
