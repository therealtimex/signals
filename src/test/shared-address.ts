import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { db } from "@/lib/db/client";
import { listChannelsByNormalizedValue } from "@/lib/db/queries/contact-channels";
import { createContact, getContactById, listContacts } from "@/lib/db/queries/contacts";
import { listIdentitiesByContact } from "@/lib/db/queries/identities";
import { contactChannels } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";
import { contactState } from "@/test/google-cards";

export const HOME = "home@hill-family.example";

/** Somebody who reaches Signals with a name and an email address, and with details where the way has them. */
export type Incoming = { name: string; given: string; family: string; email: string; company: string; account: string };

export const person = (given: string, extra: Partial<Incoming> = {}): Incoming => ({
  name: `${given} Hill`,
  given,
  family: "Hill",
  email: HOME,
  company: "Newco",
  account: `${given.toLowerCase()}-hill`,
  ...extra,
});

/** A contact with the shared address, with its first and last name entered separately. */
export function contactAt(name: string, company = "Acme", email = HOME): string {
  const [firstName, ...rest] = name.split(" ");
  return createContact({ name, firstName, lastName: rest.join(" "), email, company }).id;
}

/** The contact added first gets the older address, so that a lookup by address finds the other one first. */
export function makeOldest(id: string): void {
  db.update(contactChannels).set({ createdAt: 1000 }).where(eq(contactChannels.contactId, id)).run();
}

/** Everything on a contact that somebody else's data could change, with its accounts, details and mail counts. */
export function wholeState(id: string) {
  const { headline, metadata, currentEmployment, lastInteractionAt, profile } = getContactById(id)!;
  const accounts = listIdentitiesByContact(id).map((account) => `${account.platform} ${account.platformUserId}`).sort();
  return { ...contactState(id), headline, metadata, currentEmployment, lastInteractionAt, profile, accounts };
}

export const allNames = () => listContacts({ pageSize: 200 }).data.map((one) => one.name).sort();

/** Father and son, one of them or both with a credential. In "Bob Hill Jr., CPA" the suffix stands in front of the comma. */
export const FATHER_AND_SON: [string, string][] = [
  ["Hill Jr., CPA", "Hill Sr., CPA"], ["Hill Jr., CPA", "Hill Sr."], ["Hill Jr.", "Hill Sr., CPA"], ["Hill II, CFA", "Hill III, CFA"], ["Hill Jr., MD, FACP", "Hill Sr., MD, FACP"], ["Hill Jr.", "Hill Snr"],
  ["Hill V, CPA", "Hill Jr."], ["Hill V, CPA", "Hill IV"],
].flatMap(([one, other]): [string, string][] => [[one!, other!], [other!, one!]]);

/** Two people with the same first name behind the comma. Without it, only the order of their last names tells them apart. */
export const SAME_FIRST_NAME = [
  ["Robert Hill", "Hill Robert", "Bob"], ["Kim Lee", "Lee Kim", "Anna"], ["Moss Robert Alice", "Alice Robert Moss", "Kim"], ["García López", "López García", "Ana"],
].flatMap(([one, other, given]) => [{ known: one!, family: other!, given: given! }, { known: other!, family: one!, given: given! }]);

type Bring = (...people: Incoming[]) => Promise<unknown>;

/**
 * What has to hold for every way in which somebody with a known email address reaches Signals. `completes`: whether the way
 * makes "Alice Hill" of "Hill". Mail doesn't, because its sender chooses the name in it.
 */
export function describeSharedAddress(way: string, bring: Bring, reset: () => void = resetCoreTables, completes = true): void {
  describe(`${way}: people who share an email address`, () => {
    it("only Alice is in Signals: Bob becomes a contact of his own, once", async () => {
      reset();
      const alice = contactAt("Alice Hill");
      const before = wholeState(alice);
      for (let round = 1; round <= 3; round++) {
        await bring(person("Bob"));
        expect(wholeState(alice), `round ${round}`).toEqual(before);
        expect(allNames()).toEqual(["Alice Hill", "Bob Hill"]);
      }
    });

    it.each(["Alice", "Bob"])("both are in Signals and %s was added first: only the one who is named changes", async (first) => {
      reset();
      const ids: Record<string, string> = {};
      for (const name of first === "Alice" ? ["Alice", "Bob"] : ["Bob", "Alice"]) ids[name] = contactAt(`${name} Hill`);
      makeOldest(ids[first]!);
      for (const [who, other] of [["Alice", "Bob"], ["Bob", "Alice"]] as const) {
        const [own, before] = [wholeState(ids[who]!), wholeState(ids[other]!)];
        await bring(person(who, { company: "Newco" }));
        await bring(person(who, { company: "Newco" }));
        expect(wholeState(ids[other]!), `${who} came`).toEqual(before);
        expect(wholeState(ids[who]!).name).toBe(own.name);
        expect(allNames()).toEqual(["Alice Hill", "Bob Hill"]);
      }
    });

    it.each(FATHER_AND_SON)("Bob %s is there, and Bob %s is somebody else, however often he comes", async (known, incoming) => {
      reset();
      const { id } = createContact({ name: `Bob ${known}`, email: HOME, company: "Acme", phone: "+15550001111" });
      const before = wholeState(id);
      for (let round = 1; round <= 3; round++) {
        await bring(person("Bob", { name: `Bob ${incoming}`, family: incoming, account: "bob-other" }));
        expect(wholeState(id), `round ${round}`).toEqual(before);
        expect(allNames()).toEqual([`Bob ${known}`, `Bob ${incoming}`].sort());
      }
    });

    it.each(FATHER_AND_SON)("Bob %s and Bob %s who come together are two people", async (one, other) => {
      reset();
      const both = [one, other].map((family, at) => person("Bob", { name: `Bob ${family}`, family, account: `bob-${at}` }));
      for (let round = 1; round <= 2; round++) {
        await bring(...both);
        expect(allNames()).toEqual(both.map(({ name }) => name).sort());
      }
    });

    it.each(SAME_FIRST_NAME)("$known, $given is there, and $family, $given is somebody else, however often they come", async ({ known, family, given }) => {
      reset();
      const { id } = createContact({ name: `${known}, ${given}`, email: HOME, company: "Acme", phone: "+15550001111" });
      const before = wholeState(id);
      for (let round = 1; round <= 3; round++) {
        await bring(person(given, { name: `${family}, ${given}`, family, account: "other" }));
        expect(wholeState(id), `round ${round}`).toEqual(before);
        expect(allNames()).toHaveLength(2);
      }
    });

    it("the only contact with the address still takes a name that fits", async () => {
      reset();
      contactAt("Alice Hill");
      await bring(person("Alice", { name: "Hill, Alice M." }));
      expect(allNames()).toEqual(["Alice Hill"]);
    });

    it("a contact named only by its address gets the first name that comes, and the next person is somebody else", async () => {
      reset();
      const { id } = createContact({ name: HOME, email: HOME });
      await bring(person("Alice"));
      expect(getContactById(id)).toMatchObject({ name: "Alice Hill", firstName: "Alice", lastName: "Hill" });
      const before = wholeState(id);
      await bring(person("Bob"));
      await bring(person("Bob"));
      expect(wholeState(id)).toEqual(before);
      expect(allNames()).toEqual(["Alice Hill", "Bob Hill"]);
    });

    it("a contact that is called like the address, but has Alice's first and last name, is Alice", async () => {
      reset();
      const { id } = createContact({ name: HOME, firstName: "Alice", lastName: "Hill", email: HOME, company: "Acme" });
      const before = wholeState(id);
      await bring(person("Bob"));
      await bring(person("Bob"));
      expect(wholeState(id)).toEqual(before);
      expect(allNames()).toEqual(["Bob Hill", HOME]);
      await bring(person("Alice"));
      await bring(person("Alice"));
      expect(getContactById(id)).toMatchObject({ name: "Alice Hill", firstName: "Alice", lastName: "Hill" });
      expect(allNames()).toEqual(["Alice Hill", "Bob Hill"]);
    });

    it.each<[string, Parameters<typeof createContact>[0], string, string, string]>([
      ["a last name", { name: "Hill" }, "Alice", "Bob", "Alice Hill"],
      ["a last name", { name: "Hill" }, "Bob", "Alice", "Bob Hill"],
      ["a last name entered as such", { name: "Hill", lastName: "Hill" }, "Alice", "Bob", "Alice Hill"],
      ["a title and a last name", { name: "Mr. Hill" }, "Alice", "Bob", "Alice Hill"],
      ["a last name and a suffix", { name: "Hill Jr." }, "Bob", "Alice", "Bob Hill Jr."],
      ["an initial", { name: "B. Hill" }, "Brian", "Bob", "Brian Hill"],
    ])("a contact with only %s (%j) is the first one who is put there, %s, and %s is somebody else", async (_what, stored, first, second, expected) => {
      reset();
      const { id } = createContact({ ...stored, email: HOME });
      const typed = getContactById(id)!;
      await bring(person(first));
      await bring(person(first));
      if (!completes) {
        await bring(person(second));
        const { name, firstName, lastName } = typed;
        expect(getContactById(id)).toMatchObject({ name, firstName, lastName });
        return;
      }
      expect(getContactById(id)).toMatchObject({ name: expected, firstName: first });
      const before = wholeState(id);
      await bring(person(second));
      await bring(person(second));
      expect(wholeState(id)).toEqual(before);
      expect(allNames()).toEqual([expected, `${second} Hill`].sort());
    });

    it.each<[string, () => string]>([
      ["Hill, also known as Alice", () => createContact({ name: "Hill", email: HOME, aliases: JSON.stringify(["Alice"]) }).id],
      ["Mrs. Hill, with whom Alice was merged", () => {
        const id = contactAt("Mrs. Hill");
        mergeContacts({ primaryContactId: id, secondaryContactIds: [contactAt("Alice")] });
        return id;
      }],
    ])(`%s, never gets Bob's name${completes ? ", but Alice's" : ""}`, async (_what, make) => {
      reset();
      const id = make();
      const { name } = getContactById(id)!;
      await bring(person("Bob"));
      await bring(person("Bob"));
      expect(getContactById(id)!.name).toBe(name);
      await bring(person("Alice"));
      expect(getContactById(id)!.name).toBe(completes ? "Alice Hill" : name);
    });

    it("a contact that is called like the address gets the name of its own fields, also when it is known as Bob Hill", async () => {
      reset();
      const { id } = createContact({
        name: HOME, firstName: "Alice", lastName: "Hill", email: HOME, aliases: JSON.stringify(["Bob Hill"]),
      });
      await bring(person("Alice"));
      await bring(person("Alice"));
      expect(getContactById(id)).toMatchObject({ name: "Alice Hill", firstName: "Alice", lastName: "Hill" });
      expect(allNames()).toEqual(["Alice Hill"]);
    });

    it("a contact shown as Hill with the first name Alice is Alice, and never Bob", async () => {
      reset();
      const { id } = createContact({ name: "Hill", firstName: "Alice", lastName: "Hill", email: HOME, company: "Acme" });
      const before = wholeState(id);
      await bring(person("Bob"));
      await bring(person("Bob"));
      expect(wholeState(id)).toEqual(before);
      expect(allNames()).toEqual(["Bob Hill", "Hill"]);
      await bring(person("Alice"));
      expect(allNames()).toEqual(["Bob Hill", "Hill"]);
    });

    it.each<[Parameters<typeof createContact>[0]]>([[{ name: "Hill", firstName: "Alice" }], [{ name: "Alice", lastName: "Hill" }]])("a contact with only this typed never gets another person's name: %j", async (typed) => {
      reset();
      const { id } = createContact({ ...typed, email: HOME });
      const { name, firstName, lastName } = getContactById(id)!;
      await bring(typed.firstName ? person("Bob") : person("Alice", { name: "Alice King", family: "King", account: "alice-king" }));
      expect(getContactById(id)).toMatchObject({ name, firstName, lastName });
      await bring(person("Alice"));
      expect(getContactById(id)!.name).toBe(completes ? "Alice Hill" : name);
    });

    it.each<[Parameters<typeof createContact>[0], Partial<Incoming>]>([
      [{ name: "Smith", firstName: "J.R.", lastName: "Smith" }, { name: "James Smith", given: "James", family: "Smith" }],
      [{ name: "김", firstName: "민수", lastName: "김" }, { name: "김민수", given: "민수", family: "김" }],
      [{ name: "王", firstName: "伟", lastName: "王" }, { name: "王伟", given: "伟", family: "王" }],
    ])("a first and last name that are stored beside a short name aren't replaced: %j stays when %j comes", async (stored, incoming) => {
      reset();
      const { id } = createContact({ ...stored, email: HOME });
      await bring(person("Alice", incoming));
      expect(getContactById(id)).toMatchObject(stored);
    });

    it("an initial that is stored beside a short name still becomes the first name that starts with it", async () => {
      reset();
      const { id } = createContact({ name: "Hill", firstName: "A.", lastName: "Hill", email: HOME });
      await bring(person("Alice"));
      expect(getContactById(id)).toMatchObject(completes ? { name: "Alice Hill", firstName: "Alice", lastName: "Hill" } : { name: "Hill", firstName: "A." });
    });

    const full = (given: string, family: string): [string, Partial<Incoming>] => [`${given} ${family}`, { name: `${given} ${family}`, given, family }];

    it.each<[string, ...[string, Partial<Incoming>]]>([
      ["Đức", ...full("Duc", "Nguyen")],
      ["Hương", ...full("Huong", "Le")],
      ["Mẹ", ...full("Me", "Tran")],
      ["Müller", ...full("Anna", "Muller")],
      ["Đ. Hill", ...full("Duc", "Hill")],
      ["Jon", ...full("John", "Moss")],
      ["Marc", ...full("Mark", "Reed")],
      ["Hofmann", ...full("Eva", "Hoffmann")],
      ["O'Neill", ...full("Sean", "ONeill")],
      ["McReed", ...full("AMY", "MCREED")],
      ["Amy 😀", ...full("Amy", "Reed")],
      ["Amy*", ...full("Amy", "Reed")],
      ["Reed PhD", ...full("Amy", "Reed")],
      ["Dr. Reed MD", ...full("Amy", "Reed")],
    ])("a short name stays when a word of it would come back in another way: %s isn't completed by %s", async (typed, _name, incoming) => {
      reset();
      const { id } = createContact({ name: typed, email: HOME });
      const { name, firstName, lastName } = getContactById(id)!;
      await bring(person("Alice", incoming));
      await bring(person("Alice", incoming));
      expect(getContactById(id)).toMatchObject({ name, firstName, lastName });
    });

    it.each<[string, ...[string, Partial<Incoming>], string]>([
      ["Duc", ...full("Đức", "Nguyễn"), "Đức Nguyễn"],
      ["Đức", ...full("Đức", "Nguyễn"), "Đức Nguyễn"],
      ["Đ. Hill", ...full("Đức", "Hill"), "Đức Hill"],
      ["reed", ...full("Amy", "Reed"), "Amy Reed"],
      ["REED", ...full("Amy", "Reed"), "Amy Reed"],
      ["McReed", ...full("Amy", "McReed"), "Amy McReed"],
      ["O'Neill", ...full("Sean", "O'Neill"), "Sean O'Neill"],
      ["Amy R.", ...full("Amy", "Reed"), "Amy Reed"],
      ["Mr. Reed", ...full("Tom", "Reed"), "Tom Reed"],
      ["Reed III", ...full("Tom", "Reed"), "Tom Reed III"],
      ["Reed Junior", ...full("Tom", "Reed"), "Tom Reed Junior"],
    ])("a short name is completed when its words come back as they were typed: %s by %s", async (typed, _name, incoming, expected) => {
      reset();
      const { id } = createContact({ name: typed, email: HOME });
      await bring(person("Alice", incoming));
      expect(getContactById(id)!.name).toBe(completes ? expected : typed);
    });

    it.each<[string, Partial<Incoming>]>([
      ["Alice", { name: "Alice und Bob Hill", family: "und Bob Hill" }],
      ["Alice", { name: "Alice and Bob Hill", family: "and Bob Hill" }],
      ["Alice", { name: "Alice & Bob Hill", family: "& Bob Hill" }],
      ["Alice", { name: "Alice và Bob Hill", family: "và Bob Hill" }],
      ["Alice", { name: "Alice và Bob Hill".normalize("NFD"), family: "và Bob Hill".normalize("NFD") }],
      ["Alice Hill", { name: "A. Hill", given: "A." }],
      ["Alice Hill", { name: "Hill", given: "" }],
      ["Alice Hill", { name: "Alice Beth Hill", given: "Alice Beth" }],
      ["Alice Hill Jr.", {}],
      ["김민", { name: "김민수", given: "민수", family: "김" }],
      ["Alice", { name: "alice", given: "alice", family: "" }],
      ["Alice", { name: "Alice (Acme)", family: "(Acme)" }],
      ["Alice", { name: "Alice 🚀 | SaaS Growth", given: "Alice 🚀", family: "| SaaS Growth" }],
      ["Alice", { name: "Alice Hill 🚀", family: "Hill 🚀" }],
      ["Alice", { name: "Alice from Acme", family: "from Acme" }],
      ["Alice", { name: "Alice - Acme", family: "- Acme" }],
      ["Alice", { name: "Alice H.", family: "H." }],
      ["Hill", { name: "A. Hill", given: "A." }],
      ["J.R. Smith", { name: "James Smith", given: "James", family: "Smith" }],
      ["민 김", { name: "민수 김", given: "민수", family: "김" }],
      ["김 민", { name: "김민수", given: "민수", family: "김" }],
      ["伟 王", { name: "伟明 王", given: "伟明", family: "王" }],
    ])("a name that was typed isn't replaced: %s stays when %j comes", async (stored, incoming) => {
      reset();
      const { id } = createContact({ name: stored, email: HOME });
      await bring(person("Alice", incoming));
      expect(getContactById(id)!.name).toBe(stored);
    });

    it("a contact named only by its address doesn't get a name with something else in it, but the next plain one", async () => {
      reset();
      const { id } = createContact({ name: HOME, email: HOME });
      await bring(person("Alice", { name: "Alice (Acme)", family: "(Acme)" }));
      expect(getContactById(id)!.name).toBe(HOME);
      await bring(person("Alice"));
      expect(getContactById(id)!.name).toBe("Alice Hill");
    });

    it.each([
      ["has her first and last name", { firstName: "Jane", lastName: "Hill" }],
      ["has her name only as an alias", { aliases: JSON.stringify(["Jane Hill"]) }],
    ])("J. Hill can be Jane, who is called like the address and %s, as well as Jake: neither changes", async (_what, names) => {
      reset();
      const { id: jane } = createContact({ name: HOME, ...names, email: HOME, company: "Acme" });
      const both = [jane, contactAt("Jake Hill")];
      const before = both.map(wholeState);
      await bring(person("J."));
      await bring(person("J."));
      expect(both.map(wholeState)).toEqual(before);
    });

    it.each<[string, () => string]>([
      ["the address as an alias", () => createContact({ name: "Alice Hill", email: HOME, company: "Acme", aliases: JSON.stringify([HOME]) }).id],
      ["only Alice Hill as an alias", () => createContact({ name: HOME, email: HOME, company: "Acme", aliases: JSON.stringify(["Alice Hill"]) }).id],
      ["the last name alone, with Alice Hill merged into it", () => {
        const { id } = createContact({ name: "Hill", email: HOME, company: "Acme" });
        mergeContacts({ primaryContactId: id, secondaryContactIds: [contactAt("Alice Hill")] });
        return id;
      }],
    ])("Bob isn't put on Alice's contact that has %s", async (_what, alice) => {
      reset();
      const id = alice();
      const before = wholeState(id);
      await bring(person("Bob"));
      await bring(person("Bob"));
      expect(wholeState(id)).toEqual(before);
      expect(listContacts({}).total).toBe(2);
      await bring(person("Alice"));
      expect(listContacts({}).total).toBe(2);
    });

    it("an archived contact with the address is not touched", async () => {
      reset();
      const { id } = createContact({ name: "Alice Hill", email: HOME, metadata: JSON.stringify({ archived: 1 }) });
      const before = wholeState(id);
      await bring(person("Alice"));
      expect(wholeState(id)).toEqual(before);
    });
  });
}

/** One letter that stands for four words when it is written out. */
const PHRASES = Array(150).fill("ﷺ").join(" ");

/** Two people with names of 600 words, as only somebody can send who means harm. */
export function describeLongNames(way: string, bring: Bring, reset: () => void = resetCoreTables): void {
  const long = (given: string, part: string) => {
    const family = Array.from({ length: 600 }, (_, at) => `${part}${at.toString(36)}x`).join(" ");
    return person(given, { name: `${given} ${family}`, given, family });
  };
  describe(`${way}: very long names`, () => {
    it.each<[string, Incoming[]]>([
      ["600 words", [long("Alice", "ab"), long("Bob", "cd")]],
      ["one letter that stands for a phrase", ["Alice", "Bob"].map((given) => person(given, { name: `${given} ${PHRASES}`, family: PHRASES }))],
    ])("are stored in full and compared quickly: %s", async (_what, people) => {
      reset();
      contactAt("Carl Hill");
      const start = performance.now();
      for (let round = 1; round <= 3; round++) {
        await bring(...people);
        // Milliseconds. Without the limit the mail scan takes longer for the first round alone.
        expect(performance.now() - start, `round ${round}`).toBeLessThan(3000);
        expect(listContacts({}).total, `round ${round}`).toBe(3);
      }
      for (const { name } of people) expect(allNames()).toContain(name);
    }, 120_000);
  });
}

type Somebody = { given: string; middle: string; family: string; familyFirst?: boolean };
type Written = { name: string; given: string; family: string };

/** Two people with one address. In the last two pairs the first name of one is the middle name of the other. */
const PAIRS: [Somebody, Somebody][] = [
  [{ given: "Alice", middle: "Beth", family: "Hill" }, { given: "Bob", middle: "Andrew", family: "Hill" }],
  [
    { given: "Đức", middle: "Hải", family: "Nguyễn", familyFirst: true },
    { given: "Hà", middle: "Đăng", family: "Nguyễn", familyFirst: true },
  ],
  [{ given: "John", middle: "Robert", family: "Hill" }, { given: "Robert", middle: "Paul", family: "Hill" }],
  [
    { given: "Anh", middle: "Hà", family: "Nguyễn", familyFirst: true },
    { given: "Hà", middle: "Thu", family: "Nguyễn", familyFirst: true },
  ],
];

const plain = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/g, "d").replace(/Đ/g, "D");
const inOrder = ({ given, family, familyFirst }: Somebody, middle: string) =>
  (familyFirst ? [family, middle, given] : [given, middle, family]).filter(Boolean).join(" ");

const FORMS: Record<string, (p: Somebody) => Written> = {
  "first and last name": (p) => ({ name: inOrder(p, ""), given: p.given, family: p.family }),
  "with a middle name": (p) => ({ name: inOrder(p, p.middle), given: p.given, family: p.family }),
  "initial in the middle": (p) => ({ name: inOrder(p, `${p.middle[0]}.`), given: p.given, family: p.family }),
  "initial first": (p) => ({ name: `${p.given[0]}. ${p.family}`, given: `${p.given[0]}.`, family: p.family }),
  "without accents": (p) => ({ name: plain(inOrder(p, p.middle)), given: plain(p.given), family: plain(p.family) }),
  "reordered": (p) => ({ name: `${p.family}, ${p.given}`, given: p.given, family: p.family }),
};

const STORED: Record<string, (written: Written) => { name: string; firstName?: string; lastName?: string }> = {
  "typed as one": ({ name }) => ({ name }),
  "entered separately": ({ name, given, family }) => ({ name, firstName: given, lastName: family }),
};

const idsAt = (email: string) => [...new Set(listChannelsByNormalizedValue("email", email).map((channel) => channel.contactId))].sort();

/**
 * Every form of a stored name with every form of the name that comes, with the other person alone at the
 * address or both there in either order. Every row has an address of its own, so that all rows of one
 * pair can come at once.
 */
export function describeEveryName(way: string, bring: Bring, reset: () => void = resetCoreTables): void {
  const cases = PAIRS.flatMap(([a, b]) => [{ same: a, other: b, start: 0 }, { same: b, other: a, start: 1 }]);
  // Two tests for each person, so that none takes long on a slow machine.
  const halves = [Object.entries(FORMS).slice(0, 3), Object.entries(FORMS).slice(3)].map((forms, at) => ({ forms, half: at + 1 }));
  it.each(
    cases.flatMap((one) =>
      halves.map((half) => ({ ...one, ...half, label: `${one.same.given} (${one.same.middle}), not ${one.other.given}, half ${half.half}` })),
    ),
  )(
    `${way}: every form of a name, $label`,
    async ({ same, other, start, forms }) => {
      reset();
      const rows: { label: string; incoming: Incoming; otherId: string; before: unknown; isAlone: boolean }[] = [];
      // In one transaction, because the contacts are most of the time this test takes.
      db.transaction(() => {
        for (const [form, write] of forms) {
          for (const [storedForm, writeStored] of Object.entries(FORMS)) {
            for (const present of ["only the other", "the other first", "the other last"]) {
              // In turn, and the other way round for the other person of the pair: half the time, and still every pair of forms.
              const [stored, store] = Object.entries(STORED)[(start + rows.length + Math.floor(rows.length / 18)) % 2]!;
              const n = rows.length;
              const email = `home@family-${n}.example`;
              const add = (who: Somebody) => createContact({ ...store(writeStored(who)), email }).id;
              const own = present === "the other last" ? add(same) : undefined;
              const otherId = add(other);
              if (present === "the other first") add(same);
              makeOldest(own ?? otherId);
              rows.push({
                label: `${form} | ${storedForm}, ${stored} | ${present}`,
                incoming: { ...write(same), email, company: `Newco ${n}`, account: `incoming-${n}` },
                otherId,
                before: wholeState(otherId),
                isAlone: present === "only the other",
              });
            }
          }
        }
      });
      expect(rows).toHaveLength(54);

      const wrong: string[] = [];
      await bring(...rows.map((row) => row.incoming));
      const first = rows.map(({ incoming }) => idsAt(incoming.email));
      await bring(...rows.map((row) => row.incoming));
      rows.forEach(({ label, incoming, otherId, before, isAlone }, at) => {
        if (JSON.stringify(wholeState(otherId)) !== JSON.stringify(before)) wrong.push(`${label}: the other one changed`);
        if (isAlone && first[at]!.length !== 2) wrong.push(`${label}: not added`);
        if (JSON.stringify(idsAt(incoming.email)) !== JSON.stringify(first[at])) wrong.push(`${label}: added again`);
      });
      expect(wrong).toEqual([]);
    },
    30_000,
  );
}
