import { beforeEach, describe, expect, it, vi } from "vitest";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { db } from "@/lib/db/client";
import { listContactChannels } from "@/lib/db/queries/contact-channels";
import { listContactEmployments, updateContactEmployment } from "@/lib/db/queries/contact-employments";
import { archiveContact, createContact, deleteContact, getContactById, listContacts, updateContact } from "@/lib/db/queries/contacts";
import { createIdentity, listIdentitiesByContact } from "@/lib/db/queries/identities";
import { ensureOrgByName, findOrgByName, getOrgById, updateOrg } from "@/lib/db/queries/orgs";
import { contactIdentities, orgs } from "@/lib/db/schema";
import { mergeOrgs } from "@/lib/orgs/dedupe/merge";
import { importLinkedInCsv } from "@/lib/platforms/linkedin/csv-import";
import { contactState, googleWays, namesAndCompanies, resetGoogleTables, type GoogleCard } from "@/test/google-cards";

const google = vi.hoisted(() => ({ people: [] as unknown[] }));
vi.mock("@/lib/platforms/gmail/client", () => ({ getGoogleContacts: vi.fn(async () => ({ connections: google.people })) }));

const HOME = "home@example.com";
/** The first word of the name is the first name. */
const card = (name: string, extra: Partial<GoogleCard> = {}): GoogleCard => {
  const [given, ...family] = name.split(" ");
  return { shown: name, given, family: family.join(" "), emails: [HOME], company: "Newco", id: name.toLowerCase().replaceAll(" ", "-"), ...extra };
};
const rename = (id: string, name: string) => updateContact(id, { firstName: name.split(" ")[0], lastName: name.split(" ").slice(1).join(" ") });
const all = () => listContacts({ pageSize: 200 }).data;
/** Accounts as an earlier version left them: without the names of the cards, and without the mark of the one that added the contact. */
const asBefore = () => db.update(contactIdentities).set({ platformData: "{}" }).run();

const WAYS = googleWays(google);
const sync = WAYS.at(-1)!.bring;
const [ROBERT, ALICE, BOB] = [card("Robert Hill"), card("Alice Hill"), card("Bob Hill")];

beforeEach(resetGoogleTables);

describe.each(WAYS)("$way: a contact that a card added and that was renamed in Signals", ({ way, bring, hasOwnId }) => {
  async function renamed(to = "Bob Hill", first = ROBERT): Promise<string> {
    await bring(first);
    const { id } = all()[0]!;
    rename(id, to);
    return id;
  }

  // Everybody with an address has the same ID then, so the card of somebody else can be meant.
  it.runIf(!hasOwnId)("a card without an ID of its own adds a contact", async () => {
    await renamed();
    expect(await bring(ROBERT)).toMatchObject({ added: 1, updated: 0 });
  });
  if (!hasOwnId) return;

  it("stays the one of the card, with its new name", async () => {
    const id = await renamed();
    for (const next of [ROBERT, { ...ROBERT, company: "Globex", emails: [] }, { ...ROBERT, company: "Initech" }]) {
      expect(await bring(next)).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
      expect(contactState(id)).toMatchObject({ name: "Bob Hill", firstName: "Bob", lastName: "Hill", company: next.company });
    }
    archiveContact(id, "test");
    expect(await bring({ ...ROBERT, company: "Umbrella" })).toMatchObject({ added: 0, updated: 1 });
    expect([getContactById(id)!.company, all().length]).toEqual(["Umbrella", 0]);
  });

  it.each<[string, string, boolean]>([
    ["Robert Hill", "Carl Moss", false], ["Robert Hill", "Robert Moss", true], ["Robert Hill", "Hill Alice", true],
    ["Đức Nguyễn", "Duc Tran", true], ["Nguyễn Văn Đức", "Trần Văn Nam", false], ["Hans van Berg", "Eva van Dijk", false], ["R. Hill", "R. Moss", false],
    ["Đức Nguyễn", "Bảo Nguyen", true], ["Anna Le", "Binh Le", false], ["А. Иванов", "А. Петров", false],
  ])("the first or the last name has to stay: %s as %s", async (from, to, isKept) => {
    const id = await renamed(to, card(from));
    const before = contactState(id);
    expect(await bring({ ...card(from), company: "Globex" })).toMatchObject(isKept ? { added: 0, updated: 1 } : { added: 1, updated: 0 });
    expect(contactState(id)).toEqual(isKept ? { ...before, company: "Globex", title: null } : before);
  });

  it.each([
    ["ROBERT HILL", "Robert Hill"], ["Robert Obrien", "Robert O'Brien"], ["Dr. Robert Hill", "Robert Hill"], ["Robert Hill PhD", "Robert Hill"],
    ["Anna-Maria Hill", "Anna Maria Hill"], ["Robert  Hill", "Robert Hill"],
  ])("keeps a correction of how the name is written, until the card has another one: %s as %s", async (from, to) => {
    const id = await renamed(to, card(from));
    for (const company of ["Globex", "Initech"]) {
      expect(await bring({ ...card(from), company })).toMatchObject({ added: 0, updated: 1 });
      expect(contactState(id)).toMatchObject({ name: to, company });
    }
    const [given, ...family] = to.split(" ");
    expect(await bring({ ...card(from), shown: `${given} J. ${family.join(" ")}`, given: `${given} J.`, family: family.join(" ") })).toMatchObject({ added: 0, updated: 1 });
    expect(contactState(id).name).toBe(`${given} J. ${family.join(" ")}`);
  });

  it("isn't meant by a card that has another name since then", async () => {
    const id = await renamed();
    const before = contactState(id);
    expect(await bring({ ...ROBERT, shown: "Carl Hill", given: "Carl" })).toMatchObject({ added: 1, updated: 0 });
    expect(contactState(id)).toEqual(before);
  });

  it.each([[0, 1], [1, 0]])("isn't meant when a card in the same import has the new name (%i first), at whatever address", async (...order) => {
    for (const emails of [[HOME], ["bob@example.com"]]) {
      resetGoogleTables();
      const id = await renamed();
      const cards = [{ ...ROBERT, company: "Globex" }, { ...BOB, emails, company: "Initech" }];
      for (let round = 1; round <= 2; round++) await bring(...order.map((at) => cards[at]!));
      expect(contactState(id).company).not.toBe("Globex");
      expect(namesAndCompanies()).toContain("Robert Hill, Globex");
    }
  });

  it("isn't meant when another contact, or a card that came before, has the new name", async () => {
    const id = await renamed();
    const before = contactState(id);
    const other = createContact({ name: "Bob Hill" }).id;
    expect(await bring({ ...ROBERT, company: "Globex" })).toMatchObject({ added: 1, updated: 0 });
    expect([contactState(id), getContactById(other)!.company]).toEqual([before, null]);

    resetGoogleTables();
    await bring({ ...BOB, emails: ["bob@example.com"] });
    rename(all()[0]!.id, "Eve Moss");
    await bring(ROBERT);
    const robert = all().find(({ name }) => name === "Robert Hill")!.id;
    rename(robert, "Bob Hill");
    expect(await bring({ ...ROBERT, company: "Globex" })).toMatchObject({ added: 1, updated: 0 });
    expect(contactState(robert).company).toBe("Newco");
  });

  const others = [
    "bob hill", "BOB HILL", "Bob  Hill", " Bob Hill", "Böb Hill", "Hill, Bob", "Hill Bob", "Dr. Bob Hill", "Bob Hill Jr.", "Bob Hill, PhD", "Bob M. Hill", "Bob Martin Hill", "Bobb Hill",
    "B. Hill", "Hill", "Bob", "B. H.",
  ];
  const written = (name: string): GoogleCard => ({ shown: name, emails: ["bob@example.com"], company: "Initech", id: "somebody" });

  it.each(others)("isn't meant when another contact can have the new name: %s", async (name) => {
    const id = await renamed();
    const before = contactState(id);
    const other = createContact({ name }).id;
    expect(await bring({ ...ROBERT, company: "Globex" })).toMatchObject({ added: 1, updated: 0 });
    expect([contactState(id), getContactById(other)!.company]).toEqual([before, null]);
  });

  it.each(others)("isn't meant when a card that came before can have the new name: %s", async (name) => {
    await bring(written(name));
    rename(all()[0]!.id, "Eve Moss");
    await bring(ROBERT);
    const robert = all().find((one) => one.name === "Robert Hill")!.id;
    rename(robert, "Bob Hill");
    expect(await bring({ ...ROBERT, company: "Globex" })).toMatchObject({ added: 1, updated: 0 });
    expect(contactState(robert).company).toBe("Newco");
  });

  it.each(others.flatMap((name): [string, number, number][] => [[name, 0, 1], [name, 1, 0]]))("isn't meant when a card of the same import can have the new name: %s (%i first)", async (name, ...order) => {
    const id = await renamed();
    const cards = [{ ...ROBERT, company: "Globex" }, written(name)];
    await bring(...order.map((at) => cards[at]!));
    expect(contactState(id).company).not.toBe("Globex");
    expect(namesAndCompanies()).toContain("Robert Hill, Globex");
  });

  it("isn't meant when another contact has the new name with accents, or in its fields", async () => {
    const id = await renamed("Bảo Nguyen", card("Đức Nguyễn"));
    createContact({ name: "Bảo Nguyễn" });
    expect(await bring({ ...card("Đức Nguyễn"), company: "Globex" })).toMatchObject({ added: 1, updated: 0 });
    expect(contactState(id).company).toBe("Newco");

    resetGoogleTables();
    const bob = await renamed();
    createContact({ name: "Bobby", firstName: "Bob", lastName: "Hill" });
    expect(await bring({ ...ROBERT, company: "Globex" })).toMatchObject({ added: 1, updated: 0 });
    expect(contactState(bob).company).toBe("Newco");

    resetGoogleTables();
    const b = await renamed("B. Hill");
    createContact({ name: "Bob" });
    expect(await bring({ ...ROBERT, company: "Globex" })).toMatchObject({ added: 1, updated: 0 });
    expect(contactState(b).company).toBe("Newco");

    resetGoogleTables();
    const carl = await renamed("Carl Hill");
    createContact({ name: "Karl" });
    expect(await bring({ ...ROBERT, company: "Globex" })).toMatchObject({ added: 1, updated: 0 });
    expect(contactState(carl).company).toBe("Newco");
  });

  it("isn't meant when a card of the same import has another name of the contact", async () => {
    const id = await renamed();
    updateContact(id, { aliases: JSON.stringify(["Carl Moss"]) });
    await bring({ ...ROBERT, company: "Globex" }, { shown: "Carl Moss", emails: ["carl@example.com"], id: "carl" });
    expect(contactState(id).company).not.toBe("Globex");
  });

  it("isn't meant when a card without an ID of its own had the new name", async () => {
    await bring({ ...BOB, emails: ["bob@example.com"] });
    rename(all()[0]!.id, "Eve Moss");
    db.update(contactIdentities).set({ platformUserId: "bob@example.com", platformData: JSON.stringify({ cardNames: ["Carl Hill", "bob hill"] }) }).run();
    await bring(ROBERT);
    const robert = all().find(({ name }) => name === "Robert Hill")!.id;
    rename(robert, "Bob Hill");
    expect(await bring({ ...ROBERT, company: "Globex" })).toMatchObject({ added: 1, updated: 0 });
    expect(contactState(robert).company).toBe("Newco");
  });

  it("isn't meant when a LinkedIn row or an account has the new name, on that contact or on another one", async () => {
    const row = { firstName: "Bob", lastName: "Hill", url: "https://www.linkedin.com/in/bob-hill", email: HOME, company: "Acme", position: "CEO", connectedOn: "" };
    const id = await renamed();
    importLinkedInCsv([row]);
    const before = contactState(id);
    expect(before).toMatchObject({ name: "Bob Hill", company: "Acme" });
    expect(await bring({ ...ROBERT, company: "Globex" })).toMatchObject({ added: 1, updated: 0 });
    expect(contactState(id)).toEqual(before);

    resetGoogleTables();
    importLinkedInCsv([{ ...row, email: "bob@example.com" }]);
    rename(all()[0]!.id, "Eve Moss");
    await bring(ROBERT);
    const robert = all().find(({ name }) => name === "Robert Hill")!.id;
    rename(robert, "Bob Hill");
    expect(await bring({ ...ROBERT, company: "Globex" })).toMatchObject({ added: 1, updated: 0 });
    expect(contactState(robert).company).toBe("Newco");

    for (const isOnIt of [true, false]) {
      resetGoogleTables();
      const bob = await renamed();
      createIdentity({ contactId: isOnIt ? bob : createContact({ name: "Eve Moss" }).id, platform: "x", platformUserId: "7", platformHandle: "bob", displayName: "Bob Hill" });
      expect(await bring({ ...ROBERT, company: "Globex" })).toMatchObject({ added: 1, updated: 0 });
      expect(contactState(bob).company).toBe("Newco");
    }
  });

  it("is meant beside a LinkedIn row and an account with the name on the card, and with a company that is called like the contact now", async () => {
    await bring({ ...ROBERT, company: "Bob Hill" });
    const { id } = all()[0]!;
    importLinkedInCsv([{ firstName: "Robert", lastName: "Hill", url: "https://www.linkedin.com/in/robert-hill", email: HOME, company: "Bob Hill", position: "", connectedOn: "" }]);
    createIdentity({ contactId: id, platform: "x", platformUserId: "7", platformHandle: "bob", displayName: "Robert Hill" });
    rename(id, "Bob Hill");
    expect(await bring({ ...ROBERT, company: "Globex" })).toMatchObject({ added: 0, updated: 1 });
    expect(contactState(id)).toMatchObject({ name: "Bob Hill", company: "Globex" });
  });

  it("isn't meant when another contact also goes by the new name", async () => {
    const id = await renamed();
    const before = contactState(id);
    updateContact(createContact({ name: "Bob Moss" }).id, { aliases: JSON.stringify(["bob hill"]) });
    expect(await bring({ ...ROBERT, company: "Globex" })).toMatchObject({ added: 1, updated: 0 });
    expect(contactState(id)).toEqual(before);
  });

  it("is meant beside others who have another first or last name", async () => {
    const id = await renamed();
    for (const name of ["Bob Moss", "Bob M. Moss", "Rob Hill", "C. Hill", "Hill Moss", "Robert", "home@example.org"]) createContact({ name });
    expect(await bring({ ...ROBERT, company: "Globex" }, { shown: "Bob King", emails: ["king@example.com"], id: "king" })).toMatchObject({ added: 1, updated: 1 });
    expect(contactState(id)).toMatchObject({ name: "Bob Hill", company: "Globex" });
  });

  it("isn't kept from its contact by its own name, when only the accents are other ones", async () => {
    const id = await renamed("Thủy Nguyễn", card("Thúy Nguyễn"));
    expect(await bring({ ...card("Thúy Nguyễn"), company: "Globex" })).toMatchObject({ added: 0, updated: 1 });
    expect(contactState(id)).toMatchObject({ name: "Thủy Nguyễn", company: "Globex" });
  });

  it("isn't kept from its contact by its own short name", async () => {
    const HILL: GoogleCard = { shown: "Hill", family: "Hill", emails: [HOME], company: "Newco", id: "hill" };
    const id = await renamed("Bob Hill", HILL);
    expect(await bring({ ...HILL, company: "Globex" })).toMatchObject({ added: 0, updated: 1 });
    expect(contactState(id)).toMatchObject({ name: "Bob Hill", company: "Globex" });
  });

  it("isn't meant when another contact at the address has the card's name", async () => {
    const id = await renamed();
    const before = contactState(id);
    const robert = createContact({ name: "Robert Hill", email: HOME, company: "Acme" }).id;
    expect(await bring({ ...ROBERT, company: "Globex" })).toMatchObject({ added: 0, updated: 1 });
    expect([contactState(id), contactState(robert).company]).toEqual([before, "Globex"]);
  });

  it.each([[0, 1], [1, 0]])("keeps two cards with one name (%i first)", async (...order) => {
    const cards = [{ ...ROBERT, id: "one" }, { ...ROBERT, id: "two" }];
    await bring(...cards);
    rename(all()[0]!.id, "Bob Hill");
    for (let round = 1; round <= 3; round++) expect(await bring(...order.map((at) => cards[at]!))).toMatchObject({ added: 0, updated: 2 });
    expect(all().map(({ name }) => name)).toEqual(["Bob Hill"]);
  });

  it("isn't meant when it is from an earlier version, or was there before the card", async () => {
    for (const isImported of [true, false]) {
      resetGoogleTables();
      if (isImported) await bring(ROBERT);
      else createContact({ name: "Robert Hill", email: HOME });
      if (isImported) asBefore();
      await bring(ROBERT);
      const { id } = all()[0]!;
      rename(id, "Bob Hill");
      const before = contactState(id);
      expect(await bring({ ...ROBERT, company: "Globex" })).toMatchObject({ added: 1, updated: 0 });
      expect(contactState(id)).toEqual(before);
    }
  });

  it.each([true, false])("isn't meant by the card of somebody else that an earlier version put there in the same import (her own card is gone: %s)", async (isGone) => {
    await bring(ALICE);
    const alice = all()[0]!.id;
    // 0.2.43 put Bob's card and name on her.
    asBefore();
    createIdentity({ contactId: alice, platform: "gmail", platformUserId: way === "contact sync" ? "bob-hill" : "takeout:bob-hill", platformHandle: HOME, platformData: "{}" });
    rename(alice, "Bob Hill");
    if (isGone) {
      await bring(ALICE, BOB);
      deleteContact(all().find(({ id }) => id !== alice)!.id);
    } else await bring(BOB);
    rename(alice, "Alice Hill");
    const before = contactState(alice);
    for (let round = 1; round <= 2; round++) expect(await bring({ ...BOB, company: "Globex" })).toMatchObject(round === 1 ? { added: 1 } : { added: 0, updated: 1 });
    expect(contactState(alice)).toEqual(before);
  });

  it("isn't meant when the contact has the card of somebody else, too", async () => {
    const id = await renamed("Eve Moss");
    await bring({ ...card("Eve Moss"), emails: [HOME] });
    rename(id, "Bob Hill");
    const before = contactState(id);
    expect(await bring({ ...ROBERT, company: "Globex" })).toMatchObject({ added: 1, updated: 0 });
    expect(contactState(id)).toEqual(before);
  });

  it("keeps a name that was typed over the card's while the card says the same", async () => {
    const id = await renamed("Robert J. Hill");
    await bring({ ...ROBERT, company: "Globex" });
    expect(contactState(id)).toMatchObject({ name: "Robert J. Hill", company: "Globex" });
  });

  it("keeps no typed name for a card that didn't add the contact, or after a merge", async () => {
    const id = await renamed();
    await bring(BOB);
    rename(id, "Bob Moss");
    await bring({ ...BOB, company: "Globex" });
    expect(contactState(id)).toMatchObject({ name: "Bob Hill", company: "Globex" });

    resetGoogleTables();
    const robert = await renamed("Robert Moss");
    mergeContacts({ primaryContactId: robert, secondaryContactIds: [createContact({ name: "Eve Moss" }).id] });
    await bring({ ...ROBERT, company: "Globex" });
    expect(contactState(robert)).toMatchObject({ name: "Robert Hill", company: "Globex" });
  });

  it("with only another last name the card stays, also beside somebody with that name: people marry", async () => {
    const MOSS = card("Alice Moss", { emails: ["moss@example.com"] });
    await bring(ALICE);
    await bring(MOSS);
    const moss = all().find((one) => one.name === "Alice Moss")!.id;
    rename(moss, "Alice Hill");
    expect(await bring({ ...MOSS, company: "Globex" })).toMatchObject({ added: 0, updated: 1 });
    expect(all().map((one) => [one.id === moss, one.company]).sort()).toEqual([[false, "Newco"], [true, "Globex"]]);
  });

  it("an account that is on another contact now says nothing about that one", async () => {
    await renamed();
    const carl = createContact({ name: "Carl Hill", company: "Acme" }).id;
    db.update(contactIdentities).set({ contactId: carl }).run();
    const before = contactState(carl);
    expect(await bring({ ...ROBERT, company: "Globex" })).toMatchObject({ added: 1, updated: 0 });
    expect(contactState(carl)).toEqual(before);
  });

  it("after a merge the card belongs to the contact that is left", async () => {
    const id = await renamed();
    const eve = createContact({ name: "Eve Hill", company: "Acme" }).id;
    mergeContacts({ primaryContactId: eve, secondaryContactIds: [id] });
    expect(await bring({ ...ROBERT, company: "Globex" })).toMatchObject({ added: 0, updated: 1 });
    expect(all().map((one) => [one.id, one.company])).toEqual([[eve, "Globex"]]);
  });
});

/** Mulberry32, whose numbers don't repeat early. */
function randomOf(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const SEEDS = Array.from({ length: 100 }, (_, at) => at + 1);
const jobsOf = (id: string) => listContactEmployments(id).map((job) => `${getOrgById(job.orgId)!.name}/${job.title}${job.isCurrent ? "*" : ""}`).sort();
const partsOf = (id: string) => [
  ...listContactEmployments(id).map((job) => getOrgById(job.orgId)!.name),
  ...listContactChannels(id).map(({ value }) => value),
  ...listIdentitiesByContact(id).map(({ platformUserId }) => platformUserId!),
];
const everything = () => all().map(({ id, name }) => [id, name, ...jobsOf(id), ...partsOf(id).sort()]).sort();

describe("random imports, renamings and corrections", () => {
  it("nobody gets a company, an address or an account from the card of somebody else, and the same cards again change nothing", async () => {
    const NAMES = ["Robert Hill", "Bob Hill", "Alice Hill", "Alice Moss", "Carl Moss"];
    const SPELLINGS = [(name: string) => name.toLowerCase(), (name: string) => name.toUpperCase(), (name: string) => name.split(" ").reverse().join(", "),
      (name: string) => name.split(" ").reverse().join(" "), (name: string) => `Dr. ${name}`, (name: string) => name.replace("i", "í").replace("o", "ö"), (name: string) => name.replace(" ", " X. ")];
    const nameBySpelling = new Map(NAMES.flatMap((name) => [name, ...SPELLINGS.map((spell) => spell(name))].map((one) => [one, name])));
    const personOf = (name: string) => nameBySpelling.get(name.replace(/\s+/g, " ").trim()) ?? name;
    for (const seed of SEEDS) {
      resetGoogleTables();
      const random = randomOf(seed);
      const pick = <T,>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!;
      const people = NAMES.map((name) => ({ name, at: random() })).sort((a, b) => a.at - b.at).slice(0, 3).map(({ name }) => name);
      const homes = people.map((name) => (random() < 0.7 ? [HOME, `${name.replace(" ", ".")}@example.com`] : [`${name.replace(" ", ".")}@example.com`]));
      const log: string[] = [`seed ${seed}`];
      const spelled = (name: string) => (seed % 2 === 0 && random() < 0.6 ? pick(SPELLINGS)(name) : name);
      const shown = people.map(spelled);
      const cardOf = (name: string, step: number) => {
        const at = people.indexOf(name);
        return card(name, { emails: homes[at], company: `${name} ${step}`, ...(shown[at] === name ? {} : { shown: shown[at], given: undefined, family: undefined }) });
      };
      if (random() < 0.4) {
        // An earlier version put the second card, and its name, on the contact of the first.
        await sync(cardOf(people[0]!, 0));
        asBefore();
        const { id } = all()[0]!;
        createIdentity({ contactId: id, platform: "gmail", platformUserId: card(people[1]!).id!, platformHandle: HOME, platformData: "{}" });
        rename(id, people[1]!);
        log.push(`${people[1]} on ${people[0]}`);
      }
      for (let step = 1; step <= 5; step++) {
        const names = people.filter(() => random() < 0.6);
        if (names.length === 0) names.push(people[0]!);
        const before = new Map(all().map(({ id }) => [id, new Set(partsOf(id))]));
        await sync(...names.map((name) => cardOf(name, step)));
        log.push(`import ${names.map((name) => shown[people.indexOf(name)]).join(" + ")}`);
        // Somebody whose card is gone, with the contact that had it, is nobody else to Signals.
        const cardsHere = new Set(db.select({ id: contactIdentities.platformUserId }).from(contactIdentities).all().map((one) => one.id));
        for (const { id, name } of all().map((one) => ({ id: one.id, name: personOf(one.name) })).filter((one) => cardsHere.has(card(one.name).id!))) {
          const own = names.includes(name) ? cardOf(name, step) : undefined;
          // The card that is on a contact stays there with only another last name: people marry.
          const isItsCard = (other: string) => other.split(" ")[0] === name.split(" ")[0] && !!before.get(id)?.has(card(other).id!);
          const others = names.filter((other) => other !== name && !isItsCard(other)).map((other) => cardOf(other, step)).flatMap(({ company, emails = [], id: account }) => [company!, account!, ...emails]);
          const wrong = partsOf(id).filter((part) => !before.get(id)?.has(part) && others.includes(part) && ![own?.company, own?.id, ...(own?.emails ?? [])].includes(part));
          expect(wrong, `${log.join("; ")}: ${name}`).toEqual([]);
        }
        const after = everything();
        await sync(...names.map((name) => cardOf(name, step)));
        expect(everything(), log.join("; ")).toEqual(after);
        const target = pick(all());
        if (random() < 0.7) {
          const to = spelled(pick(NAMES));
          log.push(`${target.name} is renamed to ${to}`);
          rename(target.id, to);
        } else if (random() < 0.3 && all().length > 1) {
          log.push(`${target.name} is deleted`);
          deleteContact(target.id);
        }
      }
    }
  }, 60_000);

  it("the same cards again change no job, after companies were renamed, merged and corrected", async () => {
    for (const seed of SEEDS) {
      resetGoogleTables();
      const random = randomOf(seed);
      const pick = <T,>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!;
      const log: string[] = [`seed ${seed}`];
      for (let step = 0; step < 8; step++) {
        const jobs = all().flatMap(({ id }) => listContactEmployments(id));
        const rows = db.select().from(orgs).all().filter(({ metadata }) => !metadata?.includes("mergedInto"));
        const what = step === 0 ? 1 : random();
        if (what < 0.3 && rows.length > 0) {
          const [org, to] = [pick(rows), pick(["Elm", "Fir", "Alder", "Gum"])];
          if (!findOrgByName(to)) updateOrg(org.id, { name: to }, { source: "manual", tag: "test" });
          log.push(`${org.name} is renamed to ${to}`);
        } else if (what < 0.4 && jobs.length > 0) {
          const to = pick(["Oak", "Birch", "Alder"]);
          updateContactEmployment(pick(jobs).id, { orgId: ensureOrgByName(to, "test").id });
          log.push(`a job is corrected to ${to}`);
        } else if (what < 0.47 && jobs.length > 0) {
          updateContactEmployment(pick(jobs).id, { title: "Boss" });
          log.push("a title is typed");
        } else if (what < 0.52 && rows.length > 1) {
          mergeOrgs({ primaryOrgId: rows[0]!.id, secondaryOrgIds: [rows.at(-1)!.id], options: { force: true } });
          log.push(`${rows.at(-1)!.name} becomes a part of ${rows[0]!.name}`);
        } else {
          const cards = Array.from({ length: random() < 0.6 ? 1 : 2 }, (_, at) =>
            card("Ida Reed", { id: `ida${at}`, company: random() < 0.8 ? pick(["Alder", "Birch", "Cedar", "Elm"]) : undefined, title: pick(["CEO", "CTO", undefined]) }));
          log.push(`import ${cards.map(({ company, title }) => `${company}/${title}`).join(" + ")}`);
          await sync(...cards);
          const after = everything();
          await sync(...cards);
          expect(everything(), log.join("; ")).toEqual(after);
        }
      }
    }
  }, 60_000);
});
