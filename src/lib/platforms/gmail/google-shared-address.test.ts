import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { listContactChannels } from "@/lib/db/queries/contact-channels";
import { createContact, getContactById, listContacts, updateContact } from "@/lib/db/queries/contacts";
import { createIdentity, listIdentitiesByContact } from "@/lib/db/queries/identities";
import { contactChannels, contactIdentities } from "@/lib/db/schema";
import { createCardMatcher } from "@/lib/platforms/gmail/find-known-contact";
import { FATHER_AND_SON, SAME_FIRST_NAME } from "@/test/shared-address";
import { contactState, googleWays, namesAndCompanies, resetGoogleTables, type GoogleCard } from "@/test/google-cards";

const google = vi.hoisted(() => ({ people: [] as unknown[] }));
vi.mock("@/lib/platforms/gmail/client", () => ({
  getGoogleContacts: vi.fn(async () => ({ connections: google.people })),
}));

const HOME = "home@example.com";
const card = (given: string, extra: Partial<GoogleCard> = {}): GoogleCard => ({
  shown: `${given} Hill`,
  given,
  family: "Hill",
  emails: [HOME],
  company: "Newco",
  id: given.toLowerCase(),
  ...extra,
});
const ALICE = card("Alice");
const BOB = card("Bob");
const CARL = card("Carl");

function contact(name: string, company: string, email = HOME): string {
  const [firstName, ...rest] = name.split(" ");
  return createContact({ name, firstName, lastName: rest.join(" "), email, company }).id;
}

/** Alice and Bob; the one added first has the older address, so that the other one is found first. */
function couple(first: "Alice" | "Bob"): { alice: string; bob: string } {
  const added: Record<string, string> = {};
  for (const name of first === "Alice" ? ["Alice", "Bob"] : ["Bob", "Alice"]) {
    added[name] = contact(`${name} Hill`, name === "Alice" ? "Acme" : "Globex");
  }
  db.update(contactChannels).set({ createdAt: 1000 }).where(eq(contactChannels.contactId, added[first]!)).run();
  return { alice: added.Alice!, bob: added.Bob! };
}

const count = () => listContacts({ pageSize: 200 }).total;

beforeEach(resetGoogleTables);

describe.each(googleWays(google))("$way: people who share an email address", ({ way, bring, hasOwnId }) => {
  describe.each(["Alice", "Bob"] as const)("%s was added first", (first) => {
    it.each([
      ["Bob", BOB],
      ["Alice", ALICE],
    ] as const)("%s's card changes only that contact, also when it comes again", async (who, theCard) => {
      const { alice, bob } = couple(first);
      const [own, other] = who === "Alice" ? [alice, bob] : [bob, alice];
      const before = contactState(other);
      for (let round = 1; round <= 3; round++) {
        expect(await bring(theCard)).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
        expect(contactState(other), `round ${round}`).toEqual(before);
        expect(contactState(own)).toMatchObject({ name: `${who} Hill`, company: "Newco" });
        expect(count()).toBe(2);
      }
    });

    it("a third person's card changes neither and is added once", async () => {
      const { alice, bob } = couple(first);
      const before = [alice, bob].map(contactState);
      expect(await bring(CARL)).toEqual({ added: 1, updated: 0, skipped: 0, errors: [], addedWithKnownAddress: 1 });
      expect(await bring(CARL)).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
      expect([alice, bob].map(contactState)).toEqual(before);
      expect(namesAndCompanies()).toEqual(["Alice Hill, Acme", "Bob Hill, Globex", "Carl Hill, Newco"]);
    });

    it("a card without a name is skipped, and the result names it", async () => {
      const { alice, bob } = couple(first);
      const before = [alice, bob].map(contactState);
      const nameless: GoogleCard = { emails: [HOME], company: "Newco", id: "x" };
      for (let round = 1; round <= 2; round++) {
        expect(await bring(nameless)).toEqual({ added: 0, updated: 0, skipped: 1, errors: [], unclear: [HOME] });
        expect([alice, bob].map(contactState)).toEqual(before);
      }
      expect(count()).toBe(2);
    });
  });

  it.each([
    ["Alice first", [ALICE, BOB]],
    ["Bob first", [BOB, ALICE]],
  ] as const)("the cards of both in one file make two contacts: %s", async (_order, cards) => {
    const both = [...cards.map((c) => ({ ...c, company: `${c.given} Ltd` }))];
    expect(await bring(...both)).toEqual({ added: 2, updated: 0, skipped: 0, errors: [], addedWithKnownAddress: 1 });
    const people = ["Alice Hill, Alice Ltd", "Bob Hill, Bob Ltd"];
    expect(namesAndCompanies()).toEqual(people);
    const identities = () => listContacts({}).data.map((c) => [c.name, listIdentitiesByContact(c.id).map((i) => [i.id, i.platformUserId])]).sort();
    const remembered = identities();
    // Again, turned round, and each card alone.
    for (const again of [both, [...both].reverse(), [both[0]!], [both[1]!]]) {
      expect(await bring(...again)).toEqual({ added: 0, updated: again.length, skipped: 0, errors: [] });
      expect(namesAndCompanies()).toEqual(people);
      expect(identities()).toEqual(remembered);
    }
  });

  it("only Alice is in Signals: Bob's card adds Bob", async () => {
    const alice = contact("Alice Hill", "Acme");
    const before = contactState(alice);
    expect(await bring(BOB)).toEqual({ added: 1, updated: 0, skipped: 0, errors: [], addedWithKnownAddress: 1 });
    expect(await bring(BOB)).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
    expect(contactState(alice)).toEqual(before);
    expect(namesAndCompanies()).toEqual(["Alice Hill, Acme", "Bob Hill, Newco"]);
  });

  it("somebody called García López isn't Ana, who was typed as García López, Ana", async () => {
    const { id } = createContact({ name: "García López, Ana", email: HOME, company: "Acme" });
    const before = contactState(id);
    const other: GoogleCard = { shown: "García López", given: "García", family: "López", emails: [HOME], company: "Newco", id: "garcia" };
    expect(await bring(other)).toMatchObject({ added: 1, updated: 0, addedWithKnownAddress: 1 });
    expect(await bring(other)).toMatchObject({ added: 0, updated: 1 });
    expect(contactState(id)).toEqual(before);
    expect(await bring({ ...other, shown: "Ana García López", given: "Ana", family: "García López", id: "ana" })).toMatchObject({ added: 0, updated: 1 });
    expect(count()).toBe(2);
  });

  it.each(FATHER_AND_SON)("Bob %s keeps his company and phone when a card for Bob %s comes", async (known, family) => {
    const { id } = createContact({ name: `Bob ${known}`, email: HOME, company: "Acme", phone: "+15550001111" });
    const before = contactState(id);
    const other = card("Bob", { shown: `Bob ${family}`, family, phone: "+15559998888" });
    expect(await bring(other)).toMatchObject({ added: 1, updated: 0, addedWithKnownAddress: 1 });
    expect(await bring(other)).toMatchObject({ added: 0, updated: 1 });
    expect(contactState(id)).toEqual(before);
    expect(count()).toBe(2);
    await bring(card("Bob", { shown: `Bob ${known}`, family: known, id: "first" }), other);
    expect(count()).toBe(2);
  });

  it.each(SAME_FIRST_NAME)("$known, $given keeps the company and phone when a card for $family, $given comes", async ({ known, family, given }) => {
    const { id } = createContact({ name: `${known}, ${given}`, email: HOME, company: "Acme", phone: "+15550001111" });
    const before = contactState(id);
    const other = card(given, { shown: `${family}, ${given}`, family, phone: "+15559998888" });
    expect(await bring(other)).toMatchObject({ added: 1, updated: 0, addedWithKnownAddress: 1 });
    expect(await bring(other)).toMatchObject({ added: 0, updated: 1 });
    expect(contactState(id)).toEqual(before);
    expect(count()).toBe(2);
  });

  it("a credential behind a comma doesn't make another person", async () => {
    for (const name of ["Alice Hill, CPA", "Alice Hill, M.D.", "Alice Hill, PMP®"]) {
      resetGoogleTables();
      createContact({ name, email: HOME });
      expect(await bring(ALICE)).toMatchObject({ added: 0, updated: 1 });
      expect(await bring(BOB)).toMatchObject({ added: 1 });
      expect(count()).toBe(2);
    }
  });

  it("both cards still find their contacts when the address was taken off them in Signals", async () => {
    await bring(ALICE, BOB);
    for (const { id } of listContacts({}).data) updateContact(id, { email: null });
    expect(await bring(BOB)).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
    expect(await bring(ALICE)).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
    expect(count()).toBe(2);
  });

  it("a card that an earlier version put on the wrong contact leaves it after the name was corrected", async () => {
    const { alice, bob } = couple("Alice");
    // What 0.2.43 stored for Bob's card: Alice's contact with Bob's account, name and company.
    const platformUserId = way === "contact sync" ? "bob" : way === "vCard with ids" ? "takeout:bob" : `takeout:${HOME}`;
    createIdentity({ contactId: alice, platform: "gmail", platformUserId, platformHandle: HOME, platformData: "{}" });
    updateContact(alice, { firstName: "Alice", lastName: "Hill", company: "Acme" });
    const before = contactState(alice);
    for (let round = 1; round <= 2; round++) {
      expect(await bring(BOB)).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
      expect(contactState(alice)).toEqual(before);
      expect(contactState(bob)).toMatchObject({ name: "Bob Hill", company: "Newco" });
    }
    if (hasOwnId) expect(listIdentitiesByContact(bob).map((i) => i.platformUserId)).toEqual([platformUserId]);
    expect(await bring({ ...ALICE, company: "Initech" })).toMatchObject({ added: 0, updated: 1 });
    expect(contactState(alice)).toMatchObject({ name: "Alice Hill", company: "Initech" });
    expect(count()).toBe(2);
  });

  it("the same when the correction changed only the full name", async () => {
    const { id: alice } = createContact({ name: "Bob Hill", firstName: "Bob", lastName: "Hill", email: HOME, company: "Acme" });
    await bring({ ...BOB, company: "Acme" });
    updateContact(alice, { name: "Alice Hill" });
    const before = contactState(alice);
    expect(await bring(BOB)).toMatchObject({ added: 1, updated: 0 });
    expect(contactState(alice)).toEqual(before);
  });

  it("a card with an address of each: only the contact with the card's name is updated", async () => {
    const alice = contact("Alice Hill", "Acme", "alice@example.com");
    const bob = contact("Bob Hill", "Globex", "bob@example.com");
    const before = [alice, bob].map(contactState);
    for (const emails of [["alice@example.com", "bob@example.com"], ["bob@example.com", "alice@example.com"]]) {
      expect(await bring({ ...CARL, emails })).toMatchObject({ skipped: 0, errors: [] });
      expect([alice, bob].map(contactState)).toEqual(before);
    }
    expect(count()).toBe(3);

    expect(await bring({ ...BOB, emails: ["alice@example.com", "bob@example.com"] })).toMatchObject({ added: 0, updated: 1 });
    expect(contactState(alice)).toEqual(before[0]);
    expect(contactState(bob)).toMatchObject({ name: "Bob Hill", company: "Newco" });
    expect(listContactChannels(bob).map((c) => c.value)).toContain("bob@example.com");
  });

  it("a card without a name and with an address of each changes nobody", async () => {
    const ids = [contact("Alice Hill", "Acme", "alice@example.com"), contact("Bob Hill", "Globex", "bob@example.com")];
    const before = ids.map(contactState);
    const emails = ["alice@example.com", "bob@example.com"];
    expect(await bring({ emails, company: "Newco", id: "x" })).toMatchObject({ added: 0, updated: 0, skipped: 1 });
    expect(ids.map(contactState)).toEqual(before);
  });

  it("one contact with the address and the name is updated as before", async () => {
    const alice = contact("Alice Hill", "Acme");
    expect(await bring(ALICE)).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
    expect(contactState(alice)).toMatchObject({ name: "Alice Hill", company: "Newco" });
  });

  it("an extra contact that was merged stays merged", async () => {
    const robert = contact("Robert Hill", "Globex");
    expect(await bring(BOB)).toMatchObject({ added: 1 });
    const extra = listContacts({}).data.find((c) => c.id !== robert)!.id;
    mergeContacts({ primaryContactId: robert, secondaryContactIds: [extra] });
    for (let round = 1; round <= 2; round++) {
      expect(await bring(BOB)).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
      expect(count()).toBe(1);
    }
  });

  it.each([
    ["Bob Hill", "Robert Hill"],
    ["Robert Hill", "Bob Hill"],
    ["Alice Hill", "Alice King"],
    ["Bob Hill Jr.", "Bob Hill"],
  ])("two cards of one person, %s and %s, stay one contact after the merge", async (...names) => {
    const cards = names.map((shown) => {
      const [given, family] = shown.split(" ");
      return card(given!, { shown, family, id: shown });
    });
    for (const survivor of [0, 1]) {
      resetGoogleTables();
      await bring(...cards);
      // Alice King fits Alice Hill, but Google has a card for each.
      expect(count()).toBe(2);
      const ids = names.map((name) => listContacts({}).data.find((c) => c.name === name)!.id);
      mergeContacts({ primaryContactId: ids[survivor]!, secondaryContactIds: [ids[1 - survivor]!] });
      for (const again of [cards, [...cards].reverse(), [cards[0]!], [cards[1]!], cards, cards]) {
        expect(await bring(...again)).toEqual({ added: 0, updated: again.length, skipped: 0, errors: [] });
        expect(count()).toBe(1);
      }
    }
  });

  it("father and son in one file are two contacts, and stay two", async () => {
    const father = card("Bob", { company: "Acme", id: "father" });
    const son = card("Bob", { shown: "Bob Hill Jr.", company: "Globex", id: "son" });
    expect(await bring(father, son)).toMatchObject({ added: 2, updated: 0 });
    for (const cards of [[father, son], [son, father], [son], [father]]) {
      expect(await bring(...cards)).toMatchObject({ added: 0, updated: cards.length, skipped: 0 });
      expect(namesAndCompanies()).toEqual(["Bob Hill Jr., Globex", "Bob Hill, Acme"]);
    }
  });

  it.each([
    ["Phùng Văn Đức", { shown: "Phùng Văn Dũng", given: "Phùng Văn", family: "Dũng" }],
    ["Vương Đức", { shown: "Vương Dũng", given: "Vương", family: "Dũng" }],
  ])("%s stays when Google took the family name of a brother for the first name", async (name, names) => {
    const { id } = createContact({ name, email: HOME, company: "Acme" });
    const before = contactState(id);
    for (const result of [{ added: 1, updated: 0 }, { added: 0, updated: 1 }]) {
      expect(await bring({ ...names, emails: [HOME], company: "Newco", id: "brother" })).toMatchObject(result);
      expect(contactState(id)).toEqual(before);
      expect(namesAndCompanies()).toHaveLength(2);
    }
  });

  it("the only contact with exactly the card's name wins", async () => {
    const ids = [contact("Bob Hill", "Globex"), contact("Bob Hill Jr.", "Acme"), contact("Bob J. Hill", "Initech")];
    const before = ids.map(contactState);
    expect(await bring(BOB)).toMatchObject({ added: 0, updated: 1, skipped: 0 });
    expect(contactState(ids[0]!)).toMatchObject({ name: "Bob Hill", company: "Newco" });
    expect(ids.slice(1).map(contactState)).toEqual(before.slice(1));
  });

  it("two contacts with the card's name: neither changes, and the result names the card", async () => {
    const ids = [contact("Bob Hill", "Globex"), contact("Bob Hill", "Acme")];
    const before = ids.map(contactState);
    for (let round = 1; round <= 2; round++) {
      expect(await bring(BOB)).toEqual({ added: 0, updated: 0, skipped: 1, errors: [], unclear: ["Bob Hill"] });
      expect(ids.map(contactState)).toEqual(before);
    }
  });

  it.each([
    ["in the first name", { given: "Bob A", family: "Hill" }],
    ["only in the shown name", { given: "Bob", family: "Hill" }],
    ["without a first and last name", { given: undefined, family: undefined }],
    ["in the last name", { given: "Bob", family: "A Hill" }],
  ])("Bob A Hill never goes to Alice Hill, with the initial %s", async (_where, names) => {
    const alice = contact("Alice Hill", "Acme");
    const before = contactState(alice);
    const bob = card("Bob", { shown: "Bob A Hill", ...names });
    expect(await bring(bob)).toEqual({ added: 1, updated: 0, skipped: 0, errors: [], addedWithKnownAddress: 1 });
    expect(await bring(bob)).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
    expect(contactState(alice)).toEqual(before);
    expect(namesAndCompanies()).toEqual(["Alice Hill, Acme", "Bob A Hill, Newco"]);

    // The other way round: Bob A Hill is there, and Alice's card comes.
    resetGoogleTables();
    const { id } = createContact({ name: "Bob A Hill", firstName: names.given, lastName: names.family, email: HOME, company: "Acme" });
    const bobBefore = contactState(id);
    expect(await bring(ALICE)).toMatchObject({ added: 1, updated: 0 });
    expect(await bring(ALICE)).toMatchObject({ added: 0, updated: 1 });
    expect(contactState(id)).toEqual(bobBefore);
  });

  it.each([
    ["an initial", "J Hill", ["Jane Hill", "John Paul Hill"]],
    ["an initial that is nearer to one of them", "J Hill", ["Jane Hill", "John Hill"]],
    ["a middle initial", "Mary A. Lee", ["Mary Ann Lee", "Mary Alice Lee"]],
    ["another spelling", "Jon Hill", ["John Hill", "Jon Paul Hill"]],
    ["accents that both lack", "Nguyễn Đức", ["Nguyen Duc", "NGUYEN DUC"]],
    ["no suffix", "Bob Hill", ["Bob Hill Jr.", "Bob Hill Sr."]],
  ])("several fit, and %s doesn't decide between them", async (_what, shown, names) => {
    for (const order of [names, [...names].reverse()]) {
      resetGoogleTables();
      const ids = order.map((name, i) => contact(name, `Company ${i}`));
      const before = ids.map(contactState);
      const [given, ...family] = shown.split(" ");
      for (let round = 1; round <= 2; round++) {
        expect(await bring(card(given!, { shown, family: family.join(" ") }))).toEqual({ added: 0, updated: 0, skipped: 1, errors: [], unclear: [shown] });
        expect(ids.map(contactState)).toEqual(before);
        expect(count()).toBe(2);
      }
    }
  });

  it.each([
    ["the accents", "Nguyễn Đức", "Nguyễn Đức", "Nguyen Duc"],
    ["missing accents, next to a middle name", "Nguyen Duc", "Nguyễn Đức", "Nguyễn Văn Đức"],
    ["the letter case", "Bob Hill", "Bob Hill", "BOB HILL"],
    ["the order", "Hill Bob", "Bob Hill", "Bob J. Hill"],
    ["the suffix", "Bob Hill Jr.", "Bob Hill Jr.", "Bob Hill"],
    ["the initial itself", "J. Hill", "J. Hill", "Jane Hill"],
  ])("several fit, and only one has the card's name: %s", async (_what, shown, mine, other) => {
    for (const order of [[mine, other], [other, mine]]) {
      resetGoogleTables();
      const ids = order.map((name) => contact(name, "Acme"));
      const mineId = ids[order.indexOf(mine)]!;
      const otherId = ids[order.indexOf(other)]!;
      const before = contactState(otherId);
      for (let round = 1; round <= 2; round++) {
        expect(await bring({ shown, emails: [HOME], company: "Newco", id: "x" })).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
        expect(contactState(otherId)).toEqual(before);
        expect(contactState(mineId)).toMatchObject({ company: "Newco" });
      }
    }
  });

  it("several fit, and one of them belongs to another card: the one that is left over isn't taken for it", async () => {
    const jane = contact("Jane Hill", "Acme");
    const john = contact("John Paul Hill", "Globex");
    const before = contactState(john);
    const cards = [card("Jane"), card("J")];
    for (const again of [cards, [...cards].reverse(), cards]) {
      expect(await bring(...again)).toEqual({ added: 0, updated: 1, skipped: 1, errors: [], unclear: ["J Hill"] });
      expect(contactState(jane)).toMatchObject({ name: "Jane Hill", company: "Newco" });
      expect(contactState(john)).toEqual(before);
    }
  });

  it.each([
    ["Bob Hill Jr.", "Bob Hill Sr."],
    ["Bob Hill Sr.", "Bob Hill Jr."],
    ["Bob Hill Jr.", "Bob Hill"],
    ["Bob Hill", "Bob Hill Jr."],
  ])("the cards of %s and %s never go to one contact, also when Bob Hill was there before", async (...names) => {
    const bob = contact("Bob Hill", "Acme");
    const before = contactState(bob);
    const cards = names.map((shown) => card("Bob", { shown, company: `${shown} Ltd`, id: shown }));
    // Without a card of its own name the contact can be either of them, so it stays as it is.
    const isTaken = names.includes("Bob Hill");
    const added = isTaken ? 1 : 2;
    expect(await bring(...cards)).toMatchObject({ added, updated: 2 - added, skipped: 0, errors: [], addedWithKnownAddress: added });
    if (!isTaken) expect(contactState(bob)).toEqual(before);
    const companies = () => listContacts({}).data.map((c) => c.company).sort();
    const expected = [...names.map((name) => `${name} Ltd`), ...(isTaken ? [] : ["Acme"])].sort();
    for (const again of [cards, [...cards].reverse(), [cards[1]!], [cards[0]!]]) {
      expect(companies()).toEqual(expected);
      expect(await bring(...again)).toEqual({ added: 0, updated: again.length, skipped: 0, errors: [] });
    }
    expect(companies()).toEqual(expected);
  });

  it("a contact without a real name takes the first person's card, and the second person is added", async () => {
    const { id } = createContact({ name: HOME, email: HOME });
    expect(await bring({ shown: "Alice Hill", emails: [HOME], id: "alice" })).toMatchObject({ added: 0, updated: 1 });
    expect(getContactById(id)).toMatchObject({ name: "Alice Hill" });
    expect(await bring({ shown: "Bob Hill", emails: [HOME], id: "bob" })).toMatchObject({ added: 1, updated: 0 });
    expect(namesAndCompanies()).toEqual(["Alice Hill, null", "Bob Hill, null"]);
  });

  describe("Bob Andrew Hill had the card Bob Hill, and now Google has Bob A. Hill too", () => {
    const other = card("Bob", { shown: "Bob A. Hill", company: "Other", id: "other" });
    const typed = async (name: string, shown: string) => {
      const [given, family] = shown.split(" ");
      const id = contact(name, "Acme");
      expect(await bring(card(given!, { shown, family, id: "bob" }))).toMatchObject({ added: 0, updated: 1 });
      updateContact(id, { name });
      return id;
    };

    it.each(["Bob Hill", "BOB HILL", "bob hill", "Bob  Hill"])("written as %j, the card still goes to its contact", async (shown) => {
      const [given, family] = shown.split(/ +/);
      const id = await typed("Bob Andrew Hill", "Bob Hill");
      expect(await bring(card(given!, { shown, family, company: "Again", id: "bob" }), other)).toMatchObject({ added: 1, updated: 1, skipped: 0, errors: [] });
      expect(getContactById(id)!.company).toBe("Again");
      expect(count()).toBe(2);
    });

    it.runIf(!hasOwnId)("with other accents it is another name, because the card has no id of its own", async () => {
      const id = await typed("Bùi Văn Hà", "Hà Bùi");
      const cards = [["Ha Bui", "Ha", "Bui"], ["Hà V. Bùi", "Hà", "Bùi"]].map(([shown, given, family]) => card(given!, { shown, family, company: "Other" }));
      expect(await bring(...cards)).toMatchObject({ added: 2, updated: 0, errors: [] });
      expect(getContactById(id)!.company).toBe("Newco");
    });
  });

  it("the contact with the card's name went to another card: the one that is left over isn't taken for it", async () => {
    const matcher = createCardMatcher();
    const owner = (name: string) => ({ id: name, idIsAddress: false, name: { name }, emails: [HOME], phones: [] });
    const [bob, andrew] = [contact("Bob Hill", "Acme"), contact("Bob Andrew Hill", "Globex")];
    matcher.remember(owner("Bob Hill Jr."), bob, { platform: "gmail", platformData: "{}" });
    expect(matcher.find(owner("Bob Hill"))).toMatchObject({ kind: "unclear" });
    expect(matcher.find(owner("Bob Andrew Hill"))).toMatchObject({ kind: "known", contact: { id: andrew } });
  });

  it("a card that shows only its address has the name in its fields", async () => {
    const nameless: GoogleCard = { shown: HOME, given: "Bob", family: "Hill", emails: [HOME], company: "Newco", id: "bob" };
    const { id } = createContact({ name: HOME, email: HOME });
    const names = { name: "Bob Hill", firstName: "Bob", lastName: "Hill" };
    for (let round = 1; round <= 2; round++) {
      expect(await bring(nameless)).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
      expect(getContactById(id)).toMatchObject(names);
    }
    resetGoogleTables();
    for (const result of [{ added: 1, updated: 0 }, { added: 0, updated: 1 }]) {
      expect(await bring(nameless)).toMatchObject({ ...result, errors: [] });
      expect(listContacts({}).data).toMatchObject([names]);
    }
  });

  describe("a contact that is called like its address, but has a first and a last name", () => {
    const alice = () => createContact({ name: HOME, firstName: "Alice", lastName: "Hill", email: HOME, company: "Acme" }).id;

    it("isn't anybody: somebody else's card leaves it alone", async () => {
      const id = alice();
      const before = contactState(id);
      for (const result of [{ added: 1, updated: 0 }, { added: 0, updated: 1 }]) {
        expect(await bring(BOB)).toMatchObject({ ...result, skipped: 0, errors: [] });
        expect(contactState(id)).toEqual(before);
        expect(namesAndCompanies()).toEqual(["Bob Hill, Newco", `${HOME}, Acme`]);
      }
    });

    it.each([
      ["Alice Hill", ALICE],
      ["Alice Ann Hill", { ...ALICE, shown: "Alice Ann Hill" }],
      ["Alice Hill", { ...ALICE, shown: HOME }],
      ["Alice Hill", { ...ALICE, shown: "Alice", family: undefined }],
    ])("gets the name %s from its own card %j", async (name, own) => {
      const id = alice();
      for (let round = 1; round <= 2; round++) {
        expect(await bring(own)).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
        expect(contactState(id)).toMatchObject({ name, firstName: "Alice", lastName: "Hill", company: "Newco" });
      }
    });

    it.each([
      [{ firstName: "Alice" }, "Alice Hill", { firstName: "Alice", lastName: "Hill" }],
      [{ firstName: "Mary Ann" }, "Mary Ann Lee", { firstName: "Mary Ann", lastName: "Lee" }],
      [{ firstName: "Mary Ann", lastName: "Lee" }, "Mary Ann Lee", { firstName: "Mary Ann", lastName: "Lee" }],
      [{ lastName: "Lee" }, "Mary Ann Lee", { firstName: "Mary Ann", lastName: "Lee" }],
      [{ firstName: "Alice", lastName: HOME }, "Alice Hill", { firstName: "Alice", lastName: "Hill" }],
    ])("with %j gets its full name from a card that only shows %s", async (stored, shown, names) => {
      const { id } = createContact({ name: HOME, ...stored, email: HOME });
      for (let round = 1; round <= 2; round++) {
        expect(await bring({ shown, emails: [HOME], id: "own" })).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
        expect(getContactById(id)).toMatchObject({ name: shown, ...names });
      }
    });

    it("is still known by that name after it was merged into another one", async () => {
      const augusta = contact("Augusta King", "Globex");
      mergeContacts({ primaryContactId: augusta, secondaryContactIds: [alice()] });
      expect(await bring({ ...ALICE, shown: undefined })).toMatchObject({ added: 0, updated: 1, skipped: 0, errors: [] });
      expect(count()).toBe(1);
    });
  });

  it.each([
    ["three words", { name: HOME }, { shown: HOME, given: "Mary Ann", family: "Lee" }, { name: "Mary Ann Lee", firstName: "Mary Ann", lastName: "Lee" }],
    ["a family name in front", { name: HOME }, { shown: HOME, given: "Văn Đức", family: "Nguyễn" }, { firstName: "Văn Đức", lastName: "Nguyễn" }],
    ["only a first name", { name: "Unknown" }, { shown: "Unknown", given: "Bob" }, { name: "Bob" }],
    ["another first name than the shown one", { name: HOME }, { shown: "Bobby", given: "Robert" }, { name: "Bobby", firstName: "Robert" }],
    ["an address as the last name", { name: HOME }, { shown: HOME, family: HOME }, { name: HOME }],
    ["Unknown as the last name", { name: "Unknown" }, { shown: "Unknown", family: "Unknown" }, { name: "Unknown" }],
    ["an address as the first name", { name: HOME, lastName: "Hill" }, { shown: "Bob Hill", given: "Bob", family: "Hill" }, { name: "Bob Hill" }],
  ])("a contact without a name and its own card with %s stay one contact", async (_what, stored, fields, names) => {
    const { id } = createContact({ ...stored, email: HOME });
    for (let round = 1; round <= 3; round++) {
      expect(await bring({ ...fields, emails: [HOME], id: "own" })).toMatchObject({ added: 0, updated: 1, skipped: 0, errors: [] });
      expect(getContactById(id)).toMatchObject(names);
      expect(count()).toBe(1);
    }
  });

  it("a card with nothing but its address is called like it, also when the address stands in a name field", async () => {
    await bring({ given: HOME, emails: [HOME], id: "own" });
    expect(listContacts({}).data).toMatchObject([{ name: HOME, email: HOME }]);
  });

  it("a name with quotation marks arrives as it is", async () => {
    await bring({ shown: 'Bob "Bo" Hill', given: 'Bob "Bo"', family: "Hill", emails: [HOME], id: "bob" });
    expect(listContacts({}).data).toMatchObject([{ name: 'Bob "Bo" Hill', firstName: 'Bob "Bo"', lastName: "Hill", email: HOME }]);
  });

  it.runIf(hasOwnId)("a person renamed in Google stays one contact", async () => {
    await bring(ALICE);
    const renamed = { ...ALICE, shown: "Augusta King", given: "Augusta", family: "King" };
    for (let round = 1; round <= 2; round++) {
      expect(await bring(renamed)).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
      expect(namesAndCompanies()).toEqual(["Augusta King, Newco"]);
    }
  });
});

describe.each(googleWays(google))("$way: a card without a name", ({ bring, hasOwnId }) => {
  const nameless: [string, GoogleCard][] = [
    ["only its address", { emails: [HOME], company: "Acme", id: "x" }],
    ["its address as its name", { shown: HOME, emails: [HOME], company: "Acme", id: "x" }],
    ["Unknown as its name", { shown: "Unknown", emails: [HOME], company: "Acme", id: "x" }],
  ];
  const named = (given: string, extra: Partial<GoogleCard> = {}) => card(given, { id: "x", ...extra });

  it.each(nameless)("with %s, goes to Alice; with Bob's name later, it leaves her alone", async (_what, before) => {
    const alice = contact("Alice Hill", "Acme");
    expect(await bring(before)).toMatchObject({ added: 0, updated: 1, errors: [] });
    const state = contactState(alice);
    for (const result of [{ added: 1, updated: 0 }, { added: 0, updated: 1 }]) {
      expect(await bring(named("Bob"))).toMatchObject({ ...result, skipped: 0, errors: [] });
      expect(contactState(alice)).toEqual(state);
      expect(namesAndCompanies()).toEqual(["Alice Hill, Acme", "Bob Hill, Newco"]);
    }
  });

  it.each(nameless)("with %s, goes to Alice, and with her name later too", async (_what, before) => {
    const alice = contact("Alice Hill", "Acme");
    for (const next of [before, named("Alice"), before, named("Alice", { shown: "Alice Ann Hill" })]) {
      expect(await bring(next)).toMatchObject({ added: 0, updated: 1, skipped: 0, errors: [] });
      expect(getContactById(alice)).toMatchObject({ firstName: "Alice", lastName: "Hill" });
      expect(count()).toBe(1);
    }
  });

  it.each(nameless)("with %s on Alice, Bob's own card still isn't hers after a contact was merged into her", async (_what, before) => {
    const alice = contact("Alice Hill", "Acme");
    await bring(before);
    mergeContacts({ primaryContactId: alice, secondaryContactIds: [contact("Alicia Hill", "Acme")] });
    const state = contactState(alice);
    for (const result of [{ added: 1, updated: 0 }, { added: 0, updated: 1 }]) {
      expect(await bring(BOB)).toMatchObject({ ...result, skipped: 0, errors: [] });
      expect(contactState(alice)).toEqual(state);
    }
  });

  it.runIf(hasOwnId).each([HOME, "Unknown"])("that was remembered as %s before doesn't bring Bob's name to Alice", async (name) => {
    const alice = contact("Alice Hill", "Acme");
    await bring({ emails: [HOME], company: "Acme", id: "x" });
    db.update(contactIdentities).set({ platformData: JSON.stringify({ cardName: { name } }) }).where(eq(contactIdentities.contactId, alice)).run();
    const state = contactState(alice);
    expect(await bring(named("Bob"))).toMatchObject({ added: 1, updated: 0, skipped: 0, errors: [] });
    expect(contactState(alice)).toEqual(state);
  });

  it.runIf(hasOwnId).each(nameless)("that lost its name and has %s is still known by the old one when it is renamed", async (_what, without) => {
    await bring(named("Alice"));
    const { id } = listContacts({}).data[0]!;
    for (const next of [without, without, named("Augusta", { shown: "Augusta King", family: "King" }), without, named("Augusta", { shown: "Augusta King", family: "King" })]) {
      expect(await bring(next)).toMatchObject({ added: 0, updated: 1, skipped: 0, errors: [] });
      expect(count()).toBe(1);
    }
    expect(getContactById(id)).toMatchObject({ name: "Augusta King", firstName: "Augusta", lastName: "King" });
  });
});

describe.each(googleWays(google))("$way: an address among the names of a contact", ({ bring }) => {
  const isLeftAloneByBob = async (id: string) => {
    const state = contactState(id);
    for (const result of [{ added: 1, updated: 0 }, { added: 0, updated: 1 }]) {
      expect(await bring(BOB)).toMatchObject({ ...result, skipped: 0, errors: [] });
      expect(contactState(id)).toEqual(state);
    }
  };

  it.each([HOME, "Unknown"])("%s as an alias of Alice doesn't let Bob's card in", async (alias) => {
    const alice = contact("Alice Hill", "Acme");
    updateContact(alice, { aliases: JSON.stringify([alias]) });
    expect(getContactById(alice)!.aliases).toEqual([alias]);
    await isLeftAloneByBob(alice);
  });

  it("an address as an alias of a contact that has only a last name doesn't let another family's card in", async () => {
    const { id } = createContact({ name: HOME, lastName: "Lee", email: HOME, company: "Acme" });
    updateContact(id, { aliases: JSON.stringify([HOME]) });
    await isLeftAloneByBob(id);
  });

  it.each([HOME, "Unknown"])("a contact called %s, with Alice merged into it, is hers and not Bob's", async (name) => {
    const { id } = createContact({ name, email: HOME, company: "Acme" });
    mergeContacts({ primaryContactId: id, secondaryContactIds: [contact("Alice Hill", "Acme")] });
    await isLeftAloneByBob(id);
    expect(await bring(ALICE)).toMatchObject({ added: 0, updated: 1, skipped: 0, errors: [] });
    expect(getContactById(id)).toMatchObject({ name: "Alice Hill", company: "Newco" });
  });

  it.each([HOME, "Unknown"])("a card without a name doesn't call a contact named %s by the last name it got in a merge", async (name) => {
    const { id } = createContact({ name, email: HOME, company: "Acme" });
    mergeContacts({ primaryContactId: id, secondaryContactIds: [contact("Alice Hill", "Acme")] });
    expect(await bring({ emails: [HOME], company: "Acme", id: "x" })).toMatchObject({ added: 0, updated: 1, errors: [] });
    expect(getContactById(id)).toMatchObject({ name });
    await isLeftAloneByBob(id);
  });
});

describe.each(googleWays(google))("$way: a card with something else in place of a name", ({ bring, hasOwnId }) => {
  const known = { added: 0, updated: 1, skipped: 0, errors: [] };
  const isLeftAloneByBob = async (id: string) => {
    const state = contactState(id);
    for (const result of [{ added: 1, updated: 0 }, { added: 0, updated: 1 }]) {
      expect(await bring(BOB)).toMatchObject({ ...result, skipped: 0, errors: [] });
      expect(contactState(id)).toEqual(state);
    }
  };

  it.each<Partial<GoogleCard>>([
    { given: HOME, family: "Hill" },
    { given: "Unknown", family: "Hill" },
    { given: "Alice", family: HOME },
    { given: "Alice", family: "Unknown" },
    { given: HOME },
    { shown: "Alice Hill", given: HOME, family: "Hill" },
    { shown: "Alice Hill", given: "Alice", family: "Unknown" },
    { shown: `${HOME} Hill`, given: HOME, family: "Hill" },
    { shown: "Hill, Unknown", given: "Unknown", family: "Hill" },
    { shown: `Alice ${HOME}`, given: "Alice", family: HOME },
    { shown: HOME, given: HOME, family: HOME },
  ])("%j changes nothing in the name of Alice Hill, and the next good card is hers too", async (fields) => {
    await bring(ALICE);
    for (const next of [{ emails: [HOME], id: "alice", ...fields }, ALICE]) {
      expect(await bring(next)).toEqual(known);
      expect(listContacts({}).data).toMatchObject([{ name: "Alice Hill", firstName: "Alice", lastName: "Hill" }]);
    }
  });

  it.each([HOME, "Unknown"].flatMap((other) => [false, true].map((isShown) => [other, isShown] as const)))("a new contact doesn't get %s as its first or last name, shown too: %s", async (other, isShown) => {
    await bring(
      { given: other, family: "Hill", emails: [HOME], id: "a", ...(isShown ? { shown: `${other} Hill` } : {}) },
      { given: "Carl", family: other, emails: ["carl@example.com"], id: "b", ...(isShown ? { shown: `Carl ${other}` } : {}) },
    );
    const names = listContacts({}).data.map(({ name, firstName, lastName }) => [name, firstName ?? "", lastName ?? ""]).sort();
    expect(names).toEqual([["Carl", "Carl", ""], ["Hill", "", "Hill"]]);
  });

  const FORMS: Partial<GoogleCard>[] = [
    { shown: "Alice Hill" },
    { shown: "Hill, Alice" },
    { shown: "Hill Alice" },
    { shown: "ALICE HILL" },
    { shown: "Alice Hill Jr." },
    { shown: "Dr. Alice Hill" },
    { shown: "Alice Hill", given: "Alice" },
    { shown: "Alice Hill", family: "Hill" },
  ];

  describe.each([HOME, "Unknown"])("a contact called %s that Alice Hill was merged into", (name) => {
    const merged = () => {
      const { id } = createContact({ name, email: HOME, company: "Acme" });
      mergeContacts({ primaryContactId: id, secondaryContactIds: [contact("Alice Hill", "Acme")] });
      return id;
    };

    it.each(FORMS)("gets her name from %j, and Bob is added", async (form) => {
      const id = merged();
      expect(await bring({ emails: [HOME], id: "alice", ...form })).toEqual(known);
      const { name: full, firstName, lastName } = getContactById(id)!;
      expect(full).toBe(form.shown);
      expect([firstName, lastName].map((part) => part?.toLowerCase())).toEqual(["alice", "hill"]);
      await isLeftAloneByBob(id);
      expect(await bring(ALICE)).toEqual(known);
    });

    it("isn't Bob's after a card with only her last name", async () => {
      const id = merged();
      expect(await bring({ family: "Hill", emails: [HOME], id: "alice" })).toEqual(known);
      await isLeftAloneByBob(id);
      expect(await bring(ALICE)).toEqual(known);
      expect(getContactById(id)).toMatchObject({ name: "Alice Hill", firstName: "Alice", lastName: "Hill" });
    });

    it("gets her first name from a card with nothing else", async () => {
      const id = merged();
      expect(await bring({ given: "Alice", emails: [HOME], id: "alice" })).toEqual(known);
      expect(getContactById(id)).toMatchObject({ name: "Alice Hill", firstName: "Alice", lastName: "Hill" });
    });
  });

  it("a contact called Hill that Alice Hill was merged into isn't Bob's", async () => {
    const hill = contact("Hill", "Acme");
    mergeContacts({ primaryContactId: hill, secondaryContactIds: [contact("Alice Hill", "Acme")] });
    await isLeftAloneByBob(hill);
  });

  it.each(["Alice", "alice", "ALICE"].flatMap((firstName) => FORMS.map((form) => [firstName, form] as const)))(
    "a contact called like its address with the first name %s gets its last name from %j",
    async (firstName, form) => {
      const { id } = createContact({ name: HOME, firstName, email: HOME });
      for (let round = 1; round <= 2; round++) {
        expect(await bring({ emails: [HOME], id: "alice", ...form })).toEqual(known);
        expect(getContactById(id)!.name).toBe(form.shown);
        expect(getContactById(id)!.lastName?.toLowerCase()).toBe("hill");
      }
    },
  );

  it.each<Partial<GoogleCard>>([
    {},
    { family: "Hill" },
    { given: "A.", family: "Hill" },
    { shown: "A. Hill" },
  ])("a contact called like its address shows its first and last name, also when its card says only %j", async (fields) => {
    const { id } = createContact({ name: HOME, firstName: "Alice", lastName: "Hill", email: HOME });
    for (let round = 1; round <= 2; round++) {
      expect(await bring({ emails: [HOME], id: "alice", ...fields })).toEqual(known);
      expect(getContactById(id)).toMatchObject({ name: "Alice Hill", firstName: "Alice", lastName: "Hill" });
    }
  });

  it("a contact without a name that has the alias Ali stays as it is, and Alice Hill is added", async () => {
    const { id } = createContact({ name: HOME, email: HOME, company: "Acme", aliases: JSON.stringify(["Ali"]) });
    const state = contactState(id);
    expect(await bring(ALICE)).toMatchObject({ added: 1, updated: 0, skipped: 0, errors: [] });
    expect(contactState(id)).toEqual(state);
    expect(namesAndCompanies()).toEqual(["Alice Hill, Newco", `${HOME}, Acme`]);
  });

  it.runIf(hasOwnId)("a card that had a whole name before stays with its contact when it gets a middle name", async () => {
    const duc = (given: string): GoogleCard => ({ shown: `${given} Nguyễn`, given, family: "Nguyễn", emails: [HOME], id: "duc" });
    await bring(duc("Đức"));
    expect(await bring(duc("Đức Văn"))).toEqual(known);
    expect(listContacts({}).data).toMatchObject([{ name: "Đức Văn Nguyễn", firstName: "Đức Văn", lastName: "Nguyễn" }]);
  });

  it.each<[Partial<GoogleCard>, string]>([
    [{ shown: "Hill, Unknown", given: "Unknown", family: "Hill" }, "Hill"],
    [{ shown: `Hill, ${HOME}`, given: HOME, family: "Hill" }, "Hill"],
    [{ given: HOME, family: "Unknown" }, HOME],
    [{ given: "Unknown", family: "Unknown" }, "Unknown"],
  ])("a new contact from %j is called %s", async (fields, name) => {
    await bring({ emails: [HOME], id: "x", ...fields });
    expect(listContacts({}).data).toMatchObject([{ name }]);
  });
});

/** A contact, what its card says of the name, and another person of whom it could say the same. The last word or character in front is the family name. */
const parts = (first: string, last: string, full = `${first} ${last}`) => ({ shown: full, given: first, family: last });
const ANNA = parts("Anna", "Hill");
const TITLED = ["Mrs. Hill", "Dr. Hill", "Prof. Dr. Hill", "Hill Jr.", "Hill, MD"].flatMap((shown) => [{ shown }, { shown, family: "Hill" }]);
const LESS: [who: ReturnType<typeof parts>, less: Partial<GoogleCard>[], other: ReturnType<typeof parts>][] = [
  [parts("Alice", "Hill"), [{ shown: "Hill" }, { family: "Hill" }, { shown: "HILL" }, ...TITLED], parts("Bob", "Hill")],
  [parts("Alice", "Hill"), [{ shown: "A. Hill" }, { given: "A.", family: "Hill" }, { given: "A", family: "Hill" }, { shown: "Hill, A." }], ANNA],
  [parts("Alice", "Hill"), [{ shown: "Alice" }, { given: "Alice" }], parts("Bob", "Hill")],
  [parts("Mary Ann", "Lee"), [{ shown: "Lee" }, { family: "Lee" }], parts("Ann", "Lee")],
  [parts("Alice", "van Berg"), [{ shown: "van Berg" }, { family: "van Berg" }], parts("Bob", "van Berg")],
  [parts("Ana", "García López"), [{ shown: "García López" }, { family: "García López" }], parts("Luis", "García López")],
  [parts("Alice", "O'Brien"), [{ shown: "O'Brien" }, { family: "O'Brien" }], parts("Bob", "O'Brien")],
  [parts("Đức", "Nguyễn"), [{ shown: "Đ. Nguyễn" }, { given: "Đ.", family: "Nguyễn" }, { shown: "Nguyễn" }], parts("Đạt", "Nguyễn")],
  [parts("Émile", "Roux"), [{ shown: "É. Roux" }, { given: "É.", family: "Roux" }], parts("Éric", "Roux")],
  [parts("Øystein", "Dahl"), [{ shown: "Ø. Dahl" }, { given: "Ø.", family: "Dahl" }], parts("Øyvind", "Dahl")],
  [parts("Анна", "Иванова"), [{ shown: "А. Иванова" }, { given: "А.", family: "Иванова" }], parts("Алла", "Иванова")],
  [parts("伟", "王", "王伟"), [{ shown: "王" }, { family: "王" }], parts("芳", "王", "王芳")],
  [parts("민준", "김", "김민준"), [{ shown: "김" }, { family: "김" }], parts("서준", "김", "김서준")],
];
const ROWS = LESS.flatMap(([who, less, other]) => less.map((said) => [who.shown, said, other.shown, who, other] as const));

describe.each(googleWays(google))("$way: a card that says less than the whole name", ({ bring, hasOwnId }) => {
  const add = ({ shown, given, family }: ReturnType<typeof parts>, extra = {}) =>
    createContact({ name: shown, firstName: given, lastName: family, email: HOME, company: "Acme", ...extra }).id;

  it.each(ROWS)("%s keeps the name with a card %j, and %s doesn't take the contact over", async (_who, said, _other, who, other) => {
    for (const id of ["x", "other"]) {
      resetGoogleTables();
      const contactId = add(who);
      await bring({ emails: [HOME], company: "Acme", id: "x", ...said });
      const state = contactState(contactId);
      expect(state).toMatchObject({ name: who.shown, firstName: who.given, lastName: who.family });
      for (let round = 1; round <= 2; round++) {
        await bring({ emails: [HOME], company: "Newco", id, ...other });
        expect(contactState(contactId)).toEqual(state);
        expect(listContacts({}).data.filter(({ name }) => name === other.shown)).toHaveLength(1);
      }
    }
  });

  it.runIf(hasOwnId).each(ROWS)("the whole name %s arrives at the contact that a card %j made", async (_who, said, _other, who) => {
    await bring({ emails: [HOME], id: "x", ...said });
    for (let round = 1; round <= 2; round++) {
      expect(await bring({ emails: [HOME], id: "x", ...who })).toMatchObject({ added: 0, updated: 1, skipped: 0, errors: [] });
      expect(listContacts({}).data).toMatchObject([{ firstName: who.given, lastName: who.family }]);
    }
  });

  it.each(LESS.map(([who, , other]) => [who.shown, other.shown, who, other] as const))(
    "%s was merged into a contact without a name, and %s doesn't take it over",
    async (_who, _other, who, other) => {
      const { id } = createContact({ name: HOME, email: HOME, company: "Acme" });
      mergeContacts({ primaryContactId: id, secondaryContactIds: [add(who)] });
      const state = contactState(id);
      for (let round = 1; round <= 2; round++) {
        await bring({ emails: [HOME], company: "Newco", id: "other", ...other });
        expect(contactState(id)).toEqual(state);
        expect(listContacts({}).data).toHaveLength(2);
      }
    },
  );

  it("a contact that Brian Hill was merged into isn't Anna's, also after both cards said only Hill", async () => {
    const { id } = createContact({ name: HOME, email: HOME, company: "Acme" });
    mergeContacts({ primaryContactId: id, secondaryContactIds: [add(parts("Brian", "Hill"))] });
    for (const own of ["brian", "anna"]) await bring({ family: "Hill", emails: [HOME], id: own });
    const state = contactState(id);
    for (let round = 1; round <= 2; round++) {
      await bring({ ...ANNA, emails: [HOME], company: "Newco", id: "anna" });
      expect(contactState(id)).toEqual(state);
      expect(count()).toBe(2);
    }
  });

  it("a contact called only Alice doesn't become A. Hill, so Anna Hill doesn't take it over", async () => {
    await bring({ given: "Alice", emails: [HOME], id: "x" });
    expect(await bring({ ...parts("A.", "Hill"), emails: [HOME], id: "x" })).toMatchObject({ added: 0, updated: 1 });
    const [alice] = listContacts({}).data;
    expect(alice).toMatchObject({ name: "Alice" });
    await bring({ ...ANNA, emails: [HOME], id: "anna" });
    expect(getContactById(alice!.id)!.name).toBe("Alice");
    expect(count()).toBe(2);
  });

  it.runIf(hasOwnId).each([
    [parts("Alice", "Hill"), parts("Alice H.", "King")],
    [parts("Mary Ann", "Lee"), parts("Mary A.", "Smith")],
    [parts("Alice Ann", "Hill"), parts("Alice A.", "King")],
    [parts("John Paul", "Smith"), parts("John P.", "Smith Miller")],
    [parts("Bob", "Hill"), parts("Alice B.", "King")],
  ])("a new name that keeps an initial of the old one arrives: %j, %j", async (before, now) => {
    for (const isOnlyShown of [false, true]) {
      resetGoogleTables();
      const id = add(before);
      for (const names of [before, now, now]) {
        expect(await bring({ emails: [HOME], id: "x", ...names, ...(isOnlyShown && names === now ? { given: undefined, family: undefined } : {}) })).toMatchObject({ added: 0, updated: 1 });
      }
      expect(listContacts({}).data).toMatchObject([{ id }]);
      if (!isOnlyShown) expect(getContactById(id)).toMatchObject({ name: now.shown, firstName: now.given, lastName: now.family });
    }
  });

  it.each([
    [parts("Bob", "Hill"), parts("Robert B.", "Hill"), parts("Robert", "Hill")],
    [parts("Alice", "Hill"), parts("Alice H.", "King"), parts("Alice Helen", "King")],
  ])("after a merge of %j and %j, the card %j makes no second contact", async (one, other, next) => {
    for (const [kept, gone] of [[one, other], [other, one]] as const) {
      resetGoogleTables();
      const id = add(kept);
      mergeContacts({ primaryContactId: id, secondaryContactIds: [add(gone)] });
      expect(await bring({ emails: [HOME], id: "x", ...next })).toMatchObject({ added: 0, updated: 1 });
      expect(listContacts({}).data).toMatchObject([{ id }]);
    }
  });

  it.runIf(hasOwnId)("a card with the contact's whole name still renames it, and one that says less changes nothing", async () => {
    const id = add(parts("Alice", "Hill"));
    const now = async (names: Partial<GoogleCard>) => {
      expect(await bring({ emails: [HOME], id: "x", ...names })).toMatchObject({ added: 0, updated: 1 });
      return getContactById(id)!.name;
    };
    expect(await now(parts("Alice", "Hill"))).toBe("Alice Hill");
    expect(await now(parts("Carol", "Hill"))).toBe("Carol Hill");
    expect(await now(parts("C.", "Hill"))).toBe("Carol Hill");
    expect(await now({ family: "Hill" })).toBe("Carol Hill");
  });
});

/** Two people with one address, in every way to write the two contacts and the card. */
describe.each(googleWays(google))("$way: generated pairs", ({ bring }) => {
  const PAIRS = [
    { mine: ["Alice", "", "Hill"], other: ["Bob", "", "Hill"], familyFirst: false },
    { mine: ["Đức", "Văn", "Nguyễn"], other: ["Dũng", "Văn", "Nguyễn"], familyFirst: true },
    { mine: ["伟", "", "王"], other: ["芳", "", "王"], familyFirst: true },
  ];
  const full = ([given, middle, family]: string[], familyFirst: boolean) =>
    (familyFirst ? [family, middle, given] : [given, middle, family]).filter(Boolean).join(" ");
  const STORED = {
    "typed as one name": (name: string[], familyFirst: boolean) => ({ name: full(name, familyFirst) }),
    "entered separately": (name: string[], familyFirst: boolean) => ({ name: full(name, familyFirst), firstName: name[0], lastName: name[2] }),
    "without a middle name": (name: string[]) => ({ name: `${name[0]} ${name[2]}`, firstName: name[0], lastName: name[2] }),
  };
  const CARDS: Record<string, (name: string[], familyFirst: boolean) => GoogleCard> = {
    "full name": (name, familyFirst) => ({ shown: full(name, familyFirst), given: name[0], family: name[2] }),
    "no shown name": (name) => ({ given: name[0], family: name[2] }),
    "only a first name": (name) => ({ shown: name[0], given: name[0] }),
    "split at the last space": (name, familyFirst) => {
      const words = full(name, familyFirst).split(" ");
      return { shown: words.join(" "), given: words.slice(0, -1).join(" "), family: words.at(-1) };
    },
  };

  it.each(Object.keys(STORED).flatMap((stored) => Object.keys(CARDS).map((form) => [stored, form] as const)))(
    "contacts %s, card with %s",
    async (stored, form) => {
      const store = STORED[stored as keyof typeof STORED];
      for (const { mine, other, familyFirst } of PAIRS) for (const mineFirst of [true, false]) {
        resetGoogleTables();
        const label = `${mine[0]}, added ${mineFirst ? "first" : "last"}`;
        const add = (name: string[], company: string) => createContact({ ...store(name, familyFirst), email: HOME, company }).id;
        const ids = mineFirst ? [add(mine, "Acme"), add(other, "Globex")] : [add(other, "Globex"), add(mine, "Acme")];
        const [mineId, otherId] = mineFirst ? ids : [...ids].reverse();
        const before = contactState(otherId!);
        for (let round = 1; round <= 2; round++) {
          const result = await bring({ ...CARDS[form]!(mine, familyFirst), emails: [HOME], company: "Newco", id: "mine" });
          expect(result, label).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
          expect(contactState(otherId!), label).toEqual(before);
          expect(getContactById(mineId!)!.company, label).toBe("Newco");
        }
        expect(count(), label).toBe(2);
      }
    },
  );
});

describe.each(googleWays(google))("$way: cards of several people that fit one contact", ({ bring, hasOwnId }) => {
  it.each([
    ["J. Hill", ["Jane Hill", "John Hill"]],
    ["Bob Hill", ["Bob A. Hill", "Bob C. Hill"]],
    ["Mary Lee", ["Mary Ann Lee", "Mary Beth Lee", "Mary Lee Jr."]],
    ["Nguyen Duc", ["Nguyễn Đức", "Nguyễn Văn Đức"]],
  ])("%s stays as it is, and %j get contacts of their own, in any order", async (name, people) => {
    for (const order of [people, [...people].reverse()]) {
      resetGoogleTables();
      const id = contact(name, "Acme");
      const before = contactState(id);
      const cards = order.map((shown) => ({ shown, emails: [HOME], company: `${shown} Ltd`, id: shown }));
      expect(await bring(...cards)).toMatchObject({ added: people.length, updated: 0, skipped: 0, errors: [] });
      for (const again of [cards, [...cards].reverse()]) {
        expect(await bring(...again)).toEqual({ added: 0, updated: people.length, skipped: 0, errors: [] });
        expect(contactState(id)).toEqual(before);
        expect(namesAndCompanies()).toEqual([`${name}, Acme`, ...people.map((shown) => `${shown}, ${shown} Ltd`)].sort());
      }
    }
  });

  it("two cards with the same name still go to one contact", async () => {
    contact("J. Hill", "Acme");
    const cards = ["one", "two"].map((id) => ({ shown: "Jane Hill", emails: [HOME], company: "Newco", id }));
    expect(await bring(...cards)).toMatchObject({ added: 0, updated: 2, errors: [] });
    expect(namesAndCompanies()).toEqual(["J. Hill, Newco"]);
  });

  it.runIf(hasOwnId)("a contact that one of the cards was put on before stays with that card", async () => {
    const [jane, john] = ["Jane Hill", "John Hill"].map((shown) => ({ shown, emails: [HOME], company: `${shown} Ltd`, id: shown }));
    for (const order of [[jane!, john!], [john!, jane!]]) {
      resetGoogleTables();
      const id = contact("J. Hill", "Acme");
      await bring(jane!);
      updateContact(id, { name: "J. Hill" });
      expect(await bring(...order)).toMatchObject({ added: 1, updated: 1, errors: [] });
      expect(getContactById(id)!.company).toBe("Jane Hill Ltd");
      expect(count()).toBe(2);
    }
  });
});

type Name = [shown: string, given?: string, family?: string];

describe.each(googleWays(google))("$way: names of which it isn't clear what is the first name", ({ bring }) => {
  const send = ([shown, given, family]: Name): GoogleCard => ({ shown, given, family, emails: [HOME], company: "Newco", id: shown });

  it.each<[Name]>([
    [["Nguyễn Văn A."]],
    [["Nguyễn Văn A.", "Nguyễn Văn", "A."]],
    [["Trần Thị B"]],
    [["Trần Thị B", "Trần Thị", "B"]],
    [["Trần Thị B", "Trần", "Thị B"]],
    [["Nguyễn Hà T."]],
    [["Nguyễn H. T."]],
    [["Le Minh T."]],
    [["Le Minh T.", "Le Minh", "T."]],
    [["John Brian Nguyen", "John Brian", "Nguyen"]],
  ])("the card %j finds the contact it made itself", async (name) => {
    expect(await bring(send(name))).toMatchObject({ added: 1 });
    for (let round = 1; round <= 4; round++) expect(await bring(send(name))).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
    expect(namesAndCompanies()).toEqual([`${name[0]}, Newco`]);
  });

  it.each<[Name, Name]>([
    [["Kim Lee Hill", "Kim", "Hill"], ["Lee Hill", "Lee", "Hill"]],
    [["Lee Kim Hill", "Lee Kim", "Hill"], ["Kim Hill", "Kim", "Hill"]],
    [["Hill, Lee Kim", "Lee Kim", "Hill"], ["Kim Hill", "Kim", "Hill"]],
    [["Lee Robert Hill", "Lee Robert", "Hill"], ["Robert Hill", "Robert", "Hill"]],
    [["Kim Alice Hill", "Kim Alice", "Hill"], ["Alice Hill", "Alice", "Hill"]],
    [["Mai Kim van Berg", "Mai Kim", "van Berg"], ["Kim van Berg", "Kim", "van Berg"]],
    [["Nguyễn Anh", "Anh", "Nguyễn"], ["Nguyễn Anh Thu", "Anh Thu", "Nguyễn"]],
    [["John Nguyen", "John", "Nguyen"], ["John Brian Nguyen", "John Brian", "Nguyen"]],
  ])("%j and %j are two people, whoever was there first", async (one, other) => {
    for (const [stored, sent] of [[one, other], [other, one]] as const) {
      resetGoogleTables();
      const { id } = createContact({ name: stored[0], firstName: stored[1], lastName: stored[2], email: HOME, company: "Acme" });
      const before = contactState(id);
      for (const result of [{ added: 1, updated: 0 }, { added: 0, updated: 1 }]) {
        expect(await bring(send(sent))).toMatchObject(result);
        expect(contactState(id)).toEqual(before);
      }
      expect(namesAndCompanies()).toEqual([`${stored[0]}, Acme`, `${sent[0]}, Newco`].sort());
    }
  });
});

// A sync that stops at its page limit doesn't know the rest.
it("a card that the matcher hears of too late still never goes to the contact of another card", () => {
  const known = contact("Bob Hill", "Acme");
  const matcher = createCardMatcher();
  const owner = (name: string) => ({ id: name, idIsAddress: false, name: { name }, emails: [HOME], phones: [] });
  const son = owner("Bob Hill Jr.");
  const father = owner("Bob Hill");
  matcher.expect([son]);
  expect(matcher.find(son)).toMatchObject({ kind: "known", contact: { id: known } });
  matcher.remember(son, known, { platform: "gmail", platformData: "{}" });
  matcher.expect([father]);
  expect(matcher.find(father)).toEqual({ kind: "new", knownAddress: true });
});
