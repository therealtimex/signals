import { expect, it, vi } from "vitest";
import { db } from "@/lib/db/client";
import { createContact, getContactById } from "@/lib/db/queries/contacts";
import { contactChannels, contacts } from "@/lib/db/schema";
import { namesFit } from "@/lib/platforms/gmail/same-person";
import { eventLoopTurn } from "@/test/event-loop-turn";
import { googleWays, resetGoogleTables, type GoogleCard } from "@/test/google-cards";

// The longest of these take 13 seconds on a fast machine and over 40 on a slow one.
vi.setConfig({ testTimeout: 120_000 });

const google = vi.hoisted(() => ({ people: [] as unknown[] }));
vi.mock("@/lib/platforms/gmail/client", () => ({
  getGoogleContacts: vi.fn(async () => ({ connections: google.people })),
}));

type Person = { given: string; middle: string; family: string; familyFirst?: boolean };
type Name = { name: string; given?: string; family?: string };

/** Two people with one address. In the first pair the middle name of each begins like the first name of the other. */
const PAIRS: [Person, Person][] = [
  [{ given: "Alice", middle: "Beth", family: "Hill" }, { given: "Bob", middle: "Andrew", family: "Hill" }],
  [
    { given: "Đức", middle: "Hải", family: "Nguyễn", familyFirst: true },
    { given: "Hà", middle: "Đăng", family: "Nguyễn", familyFirst: true },
  ],
  // Here the first name of one is the middle name of the other.
  [{ given: "John", middle: "Robert", family: "Hill" }, { given: "Robert", middle: "Paul", family: "Hill" }],
  [
    { given: "Anh", middle: "Hà", family: "Nguyễn", familyFirst: true },
    { given: "Hà", middle: "Thu", family: "Nguyễn", familyFirst: true },
  ],
];

const letter = (word: string) => `${word[0]}.`;
const plain = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/g, "d").replace(/Đ/g, "D");
const inOrder = ({ familyFirst }: Person, given: string, middle: string, family: string) =>
  (familyFirst ? [family, middle, given] : [given, middle, family]).filter(Boolean).join(" ");

/** The ways to write one person's name, each with its first and last name. */
const FORMS: Record<string, (person: Person) => Name> = {
  "first and last name": (p) => ({ name: inOrder(p, p.given, "", p.family), given: p.given, family: p.family }),
  "with a middle name": (p) => ({ name: inOrder(p, p.given, p.middle, p.family), given: p.given, family: p.family }),
  "initial in the middle": (p) => ({ name: inOrder(p, p.given, letter(p.middle), p.family), given: p.given, family: p.family }),
  "initial first": (p) => ({ name: `${letter(p.given)} ${p.family}`, given: letter(p.given), family: p.family }),
  "without accents": (p) => ({ name: plain(inOrder(p, p.given, p.middle, p.family)), given: plain(p.given), family: plain(p.family) }),
  "reordered": (p) => ({ name: `${p.family}, ${p.given} ${letter(p.middle)}`, given: p.given, family: p.family }),
  "reordered without a comma": (p) => ({
    name: p.familyFirst ? `${p.given} ${p.middle} ${p.family}` : `${p.family} ${p.given} ${p.middle}`,
    given: p.given,
    family: p.family,
  }),
};

const STORED: Record<string, (name: Name) => { name: string; firstName?: string; lastName?: string }> = {
  "typed as one": ({ name }) => ({ name }),
  "entered separately": ({ name, given, family }) => ({ name, firstName: given, lastName: family }),
};

const CARDS: Record<string, (name: Name) => GoogleCard> = {
  "only the shown name": ({ name }) => ({ shown: name }),
  "with parts": ({ name, given, family }) => ({ shown: name, given, family }),
  "only the parts": ({ given, family }) => ({ given, family }),
};

const nameOnCard = (card: GoogleCard) => ({ name: card.shown, firstName: card.given, lastName: card.family });

type Combination = { label: string; same: Person; other: Person; card: GoogleCard; cardOf: (person: Person) => GoogleCard; contactOf: (person: Person) => ReturnType<(typeof STORED)[string]> };

/** Every form of a card with every form of a contact, for each of the people. */
const COMBINATIONS: Combination[] = PAIRS.flatMap((pair) => [pair, [pair[1], pair[0]] as const]).flatMap(([same, other]) =>
  Object.entries(FORMS).flatMap(([form, write]) =>
    Object.entries(CARDS).flatMap(([sent, send]) =>
      Object.entries(FORMS).flatMap(([storedForm, writeStored]) =>
        Object.entries(STORED).map(([stored, store]) => ({
          label: `${same.given}: ${form}, ${sent} | ${storedForm}, ${stored}`,
          same,
          other,
          card: send(write(same)),
          cardOf: (person: Person) => send(write(person)),
          contactOf: (person: Person) => store(writeStored(person)),
        })),
      ),
    ),
  ),
);

/**
 * The rows in which a card gets a contact of its own although it is the same person. "Đ. Nguyễn" can be
 * Nguyễn Hải Đức, but nothing says that Đức and not Hải is the given name, and Hill Bob Andrew isn't
 * A. Hill. "Anh Hà Nguyễn" can be Nguyễn Hà Anh or Nguyễn Anh Hà, when both names were typed as one. An extra
 * contact can be merged; an overwritten one is gone.
 */
const EXTRA_CONTACTS = PAIRS.flat().flatMap(({ given, familyFirst }) => [
  ...(familyFirst ? ["with a middle name", "without accents"] : []).flatMap((form) => [
    `${given}: ${form}, only the shown name | reordered without a comma, typed as one`,
    `${given}: reordered without a comma, only the shown name | ${form}, typed as one`,
  ]),
  ...[
    ...(familyFirst ? ["with a middle name", "initial in the middle", "without accents"] : ["reordered without a comma"]),
    // Hà is a usual family name too.
    ...(given === "Hà" ? ["reordered without a comma"] : []),
  ].flatMap((form) => [
    ...Object.keys(CARDS).map((sent) => `${given}: initial first, ${sent} | ${form}, typed as one`),
    ...Object.keys(STORED).map((stored) => `${given}: ${form}, only the shown name | initial first, ${stored}`),
  ]),
]);

it("a card fits its own person and never the other one, for every way to write the two names", () => {
  expect(COMBINATIONS).toHaveLength(8 * 7 * 3 * 7 * 2);
  const wrong = COMBINATIONS.filter(({ card, other, contactOf }) => namesFit(nameOnCard(card), contactOf(other)));
  expect(wrong.map(({ label }) => label)).toEqual([]);
  const missed = COMBINATIONS.filter(({ card, same, contactOf }) => !namesFit(nameOnCard(card), contactOf(same)));
  expect(missed.map(({ label }) => label).sort()).toEqual([...EXTRA_CONTACTS].sort());
});

/** Whose contacts have the address, the first one added first. */
const AT_THE_ADDRESS = [["other"], ["same"], ["other", "same"], ["same", "other"]] as const;

const everyContact = () => new Map(db.select().from(contacts).all().map((one) => [one.id, one]));
const contactsAt = () => {
  const at = new Map<string, Set<string>>();
  for (const { value, contactId } of db.select().from(contactChannels).all()) at.set(value, (at.get(value) ?? new Set()).add(contactId));
  return at;
};

/**
 * Every combination of a card and a contact, with the contacts of one or of both people at the
 * address. Every row has an address of its own, so one import can bring many. To keep it fast, each way
 * in takes other rows, one of 64. The test above compares the names of every combination.
 */
const EVERY = 64;
it.each(googleWays(google).map((one, place) => ({ ...one, place })))(
  "$way: a card never changes another person, and the second time nobody is added",
  async ({ bring, place }) => {
    resetGoogleTables();
    const table = COMBINATIONS.flatMap((one) => AT_THE_ADDRESS.map((there) => ({ ...one, there })))
      // Moved on by one from combination to combination, so that every place gets each of the four at the address.
      .filter((_, i) => (i + Math.floor(i / EVERY)) % EVERY === place)
      .map((row, i) => ({ ...row, email: `row${i}@example.com` }));
    const stored = db.transaction(() =>
      table.map((row) =>
        row.there.map((who) => ({ who, id: createContact({ ...row.contactOf(row[who]), email: row.email, company: "Acme" }).id })),
      ),
    );
    const before = everyContact();
    const cards = table.map(({ card, email }) => ({ ...card, emails: [email], company: "Newco", id: email }));

    await eventLoopTurn();
    await bring(...cards);
    await eventLoopTurn();
    const first = everyContact();
    expect(await bring(...cards)).toMatchObject({ added: 0, errors: [] });
    const after = everyContact();
    expect(after.size).toBe(first.size);

    const now = contactsAt();
    const wrong = table.flatMap(({ label, there, card, same, contactOf, email }, i) => {
      const isChanged = stored[i]!.some(
        ({ who, id }) => who === "other" && [first, after].some((then) => JSON.stringify(then.get(id)) !== JSON.stringify(before.get(id))),
      );
      const hasFitting = there.some((who) => who === "same") && namesFit(nameOnCard(card), contactOf(same));
      const isRight = !isChanged && now.get(email)!.size === there.length + (hasFitting ? 0 : 1);
      return isRight ? [] : [`${there.join(" and ")}, ${label}`];
    });
    expect(wrong).toEqual([]);
  },
);

it.each(googleWays(google).map((one, place) => ({ ...one, place })))(
  "$way: the cards of two people give the same contacts in either order",
  async ({ bring, place }) => {
    const table = COMBINATIONS.flatMap((one) => [...AT_THE_ADDRESS.slice(1), []].map((there) => ({ ...one, there })))
      .filter((_, i) => (i + Math.floor(i / EVERY)) % EVERY === place)
      .map((row, i) => ({ ...row, email: `row${i}@example.com` }));
    const results = [];
    for (const order of [["same", "other"], ["other", "same"]] as const) {
      resetGoogleTables();
      db.transaction(() => {
        for (const row of table) for (const who of row.there) createContact({ ...row.contactOf(row[who]), email: row.email, company: `${who} before` });
      });
      const cards = table.flatMap((row) =>
        order.map((who) => ({ ...row.cardOf(row[who]), emails: [row.email], company: `${who} now`, id: `${who} ${row.email}` })),
      );
      await eventLoopTurn();
      expect((await bring(...cards)).errors).toEqual([]);
      await eventLoopTurn();
      expect(await bring(...cards)).toMatchObject({ added: 0, errors: [] });
      await eventLoopTurn();
      const now = contactsAt();
      results.push(
        table.map(({ label, there, email }) => {
          const found = [...now.get(email)!].map((id) => getContactById(id)!).map(({ name, company }) => `${name}, ${company}`);
          return `${there.join(" and ")}, ${label}: ${found.sort().join(" | ")}`;
        }),
      );
    }
    expect(results[1]).toEqual(results[0]);
  },
);

/** Two cards of one import with one address. These three are written differently, but are one name. */
const ONE_NAME = ["Bob Hill", "Bob Hill PhD", "Hill Bob"];
const CARD_NAMES = [...ONE_NAME, "Alice Hill", "B Hill", "Bob Hill Jr", "Bob A Hill", "Bob"];

it.each(googleWays(google))("$way: two cards with two names make two contacts, and the second time nobody is added", async ({ bring }) => {
  resetGoogleTables();
  const pairs = CARD_NAMES.flatMap((one) => CARD_NAMES.filter((other) => other !== one).map((other) => [one, other]));
  const cards = pairs.flatMap((names, i) =>
    names.map((shown): GoogleCard => {
      const [given, ...family] = shown.split(" ");
      return { shown, given, family: family.join(" "), emails: [`pair${i}@example.com`], company: `${shown} Ltd`, id: `${i} ${shown}` };
    }),
  );
  for (const isFirst of [true, false]) {
    const result = await bring(...cards);
    expect(result.errors).toEqual([]);
    const now = contactsAt();
    if (!isFirst) expect(result.added).toBe(0);
    const wrong = pairs.filter((names, i) => now.get(`pair${i}@example.com`)!.size !== (names.every((name) => ONE_NAME.includes(name)) ? 1 : 2));
    expect(wrong).toEqual([]);
  }
});
