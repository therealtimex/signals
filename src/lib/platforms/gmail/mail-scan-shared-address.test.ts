import { beforeEach, describe, expect, it, vi } from "vitest";
import { db, sqlite } from "@/lib/db/client";
import { listChannelsByNormalizedValue } from "@/lib/db/queries/contact-channels";
import { createContact, getContactById, listContacts, updateContact } from "@/lib/db/queries/contacts";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { platformAccounts } from "@/lib/db/schema";
import type { HimalayaEnvelope } from "@/lib/mail/himalaya";
import { syncHimalayaMailScan, type HimalayaMailScanMode } from "@/lib/platforms/gmail/himalaya-mail-scan";
import { MAX_CONTACTS_PER_ADDRESS, MAX_NAMES_PER_ADDRESS } from "@/lib/platforms/gmail/mail-people";
import { resetCoreTables } from "@/test/db";
import { eventLoopTurn } from "@/test/event-loop-turn";
import { allNames, contactAt, describeEveryName, describeLongNames, describeSharedAddress, HOME, person, wholeState, type Incoming } from "@/test/shared-address";
import { describeSwappedWords } from "@/test/swapped-words";

const mailbox = vi.hoisted(() => ({ received: [] as unknown[], sent: [] as unknown[] }));
vi.mock("@/lib/mail/himalaya", async (original) => ({
  ...(await original<typeof import("@/lib/mail/himalaya")>()),
  listHimalayaEnvelopes: vi.fn(async (_alias: string, folder: string) => ({
    envelopes: folder === "INBOX" ? mailbox.received : folder === "Sent" ? mailbox.sent : [],
    page: 1,
    pageSize: 50,
    hasMore: false,
  })),
}));

const address = (name: string | null, email = HOME) => ({ name, addr: email });
const from = (name: string | null, email = HOME, daysAgo = 1): HimalayaEnvelope => ({
  from: address(name, email),
  date: new Date(Date.now() - daysAgo * 86_400_000).toISOString(),
});
const scan = (mode: HimalayaMailScanMode = "full") => syncHimalayaMailScan("mail-account", { mode });

function reset(): void {
  resetCoreTables();
  mailbox.received = [];
  mailbox.sent = [];
  db.insert(platformAccounts)
    .values({ id: "mail-account", platform: "gmail", displayName: "me@example.com", authType: "himalaya", metadata: JSON.stringify({ himalayaAlias: "me" }) })
    .onConflictDoNothing()
    .run();
}

const counts = (id: string) => {
  const { messageFrequency } = JSON.parse(getContactById(id)!.metadata ?? "{}") as { messageFrequency?: { sent30d: number; received30d: number } };
  return messageFrequency && [messageFrequency.sent30d, messageFrequency.received30d];
};
const idOf = (name: string) => listContacts({ pageSize: 200 }).data.find((contact) => contact.name === name)!.id;
const countsOf = (name: string) => counts(idOf(name));

beforeEach(reset);

const bringBy = (mode: HimalayaMailScanMode) => async (...people: Incoming[]) => {
  mailbox.received = people.map(({ name, email }) => from(name, email));
  await scan(mode);
};
for (const mode of ["correspondents", "mail_activity", "full"] as const) {
  describeSharedAddress(`mail scan, ${mode}`, bringBy(mode), reset, false);
}
describeEveryName("mail scan", bringBy("full"), reset);
describeLongNames("mail scan", bringBy("full"), reset);
describeSwappedWords("mail scan", {
  reset,
  sends: { shown: true, parts: false },
  // One scan adds only so many contacts. Two people of one address come one after the other, so they stay together.
  bring: async (...people) => {
    for (let at = 0; at < people.length; at += 100) {
      await bringBy("full")(...people.slice(at, at + 100));
      await eventLoopTurn();
    }
  },
});

describe("whose mail it is", () => {
  it("counts every message for the person it names, and the employer goes with it", async () => {
    contactAt("Alice Hill", "");
    mailbox.received = [from("Bob Hill"), from("Alice Hill"), from("Bob Hill"), from("Hill, Bob")];
    mailbox.sent = [{ to: [address("Alice Hill")], date: new Date().toISOString() }];
    for (let round = 1; round <= 2; round++) {
      const result = await scan();
      expect(result.uncountedMessages).toBeUndefined();
      expect(result.errors).toEqual([]);
      expect(allNames()).toEqual(["Alice Hill", "Bob Hill"]);
      expect([countsOf("Alice Hill"), countsOf("Bob Hill")]).toEqual([[1, 1], [0, 3]]);
      expect(getContactById(idOf("Bob Hill"))!.company).toBe(getContactById(idOf("Alice Hill"))!.company);
    }
  });

  it("without a name it belongs to the only contact with the address", async () => {
    const alice = contactAt("Alice Hill");
    mailbox.received = [from(null), from(HOME), from("Alice Hill")];
    expect((await scan()).uncountedMessages).toBeUndefined();
    expect(counts(alice)).toEqual([0, 3]);
  });

  it("without a name, or with a name that fits both, it is counted for nobody when two share the address", async () => {
    const [jane, john] = [contactAt("Jane Hill"), contactAt("John Hill")];
    const before = [jane, john].map(wholeState);
    mailbox.received = [from(null), from("J. Hill"), from(HOME)];
    for (let round = 1; round <= 2; round++) {
      expect(await scan()).toEqual({ added: 0, updated: 0, skipped: 3, errors: [], uncountedMessages: 3 });
      expect([jane, john].map(wholeState)).toEqual(before);
    }
    mailbox.received.push(from("Jane Hill"));
    expect((await scan()).uncountedMessages).toBe(3);
    expect([counts(jane), counts(john)]).toEqual([[0, 1], undefined]);
  });

  it("a message to both people at one address adds them and is counted for neither", async () => {
    mailbox.sent = [{ to: [address("Alice Hill"), address("Bob Hill"), address("Carl", "carl@example.com")], date: new Date().toISOString() }];
    expect(await scan()).toMatchObject({ added: 3, uncountedMessages: 1 });
    expect([countsOf("Alice Hill"), countsOf("Bob Hill"), countsOf("Carl")]).toEqual([undefined, undefined, [1, 0]]);
  });

  it("the same person under two names in one message is counted once", async () => {
    mailbox.received = [{ from: address("Alice Hill"), reply_to: address("Hill, Alice"), date: new Date().toISOString() }];
    expect(await scan()).toMatchObject({ added: 1 });
    expect(countsOf("Alice Hill")).toEqual([0, 1]);
  });

  it("the names of somebody who was merged still find that contact", async () => {
    const [robert, bob] = [contactAt("Robert Hill"), contactAt("Bob Hill")];
    mergeContacts({ primaryContactId: robert, secondaryContactIds: [bob] });
    mailbox.received = [from("Bob Hill"), from("Robert Hill")];
    expect(await scan()).toMatchObject({ added: 0 });
    expect(counts(robert)).toEqual([0, 2]);
  });
});

describe("who is added", () => {
  it("the result says how many were added next to somebody with the same address", async () => {
    mailbox.received = [from("Alice Hill"), from("Bob Hill"), from("Carl", "carl@example.com")];
    expect(await scan()).toMatchObject({ added: 3, addedWithKnownAddress: 1 });
    mailbox.received = [from("Alice Hill"), from("Dora Hill"), from("Emil Hill")];
    expect(await scan()).toMatchObject({ added: 2, addedWithKnownAddress: 2 });
    expect((await scan()).addedWithKnownAddress).toBeUndefined();
  });

  it("Ana and Juan, with their first names in capitals behind the comma, aren't somebody called García López", async () => {
    const { id } = createContact({ name: "García López", email: HOME });
    mailbox.received = ["García López, ANA", "García López, JUAN", "García López"].map((name) => from(name));
    for (let round = 1; round <= 2; round++) {
      await scan();
      expect([counts(id), countsOf("García López, ANA"), countsOf("García López, JUAN")]).toEqual([[0, 1], [0, 1], [0, 1]]);
      expect(allNames()).toHaveLength(3);
    }
  });

  it.each(["Alice Hill, CPA", "Alice Hill, MBA, PMP", "Alice Hill, Ph.D.", "Alice Hill, M.D.", "Prof. Dr. Alice Hill"])("%s is Alice Hill, whoever came first", async (name) => {
    for (const names of [["Alice Hill", name], [name, "Alice Hill"]]) {
      reset();
      for (const one of [names[0]!, ...names]) {
        mailbox.received = [from(one)];
        expect((await scan()).uncountedMessages).toBeUndefined();
      }
      expect(allNames()).toEqual([names[0]]);
      mailbox.received = names.map((one) => from(one));
      await scan();
      expect(countsOf(names[0]!)).toEqual([0, 2]);
    }
    reset();
    mailbox.received = [from(name), from("Alice Hill")];
    expect(await scan()).toMatchObject({ added: 1 });
    expect(allNames()).toEqual(["Alice Hill"]);
  });

  const permutations = <T,>(items: T[]): T[][] =>
    items.length < 2 ? [items] : items.flatMap((item, at) => permutations(items.filter((_, i) => i !== at)).map((rest) => [item, ...rest]));
  /** All orders of up to four names. Of five there are 120, so only every rotation and its reverse. */
  const orders = <T,>(items: T[]): T[][] =>
    items.length < 5
      ? permutations(items)
      : items.map((_, at) => [...items.slice(at), ...items.slice(0, at)]).flatMap((order) => [order, [...order].reverse()]);

  it.each([
    ["two people", null, ["Alice Hill", "Bob Hill"], ["Alice Hill", "Bob Hill"]],
    ["two people and a contact without a name", HOME, ["Alice Hill", "Bob Hill", "Alice M. Hill"], ["Alice Hill", "Bob Hill", HOME]],
    ["one person with several names", null, ["Jane", "Jane Hill", "J. Hill", "HILL, Jane"], ["Jane Hill"]],
    ["an initial that fits two", null, ["Jane Hill", "J. Hill", "John Hill"], ["Jane Hill", "John Hill"]],
    ["a contact with an initial that fits two", "J. Hill", ["Jane Hill", "John Hill"], ["J. Hill", "Jane Hill", "John Hill"]],
    ["an initial that could be the new person too", "John Hill", ["J. Hill", "Jane Hill"], ["Jane Hill", "John Hill"]],
    ["a name that is clear only when the others were added", null, ["Kim, Mary", "Lee Ann Kim", "Kim", "Mary Hill", "Mary"], ["Kim, Mary", "Lee Ann Kim", "Mary Hill"]],
    ["short forms of one full name", "Jane Hill", ["Jane H.", "J. Hill", "Jane"], ["Jane Hill"]],
    ["a name with something behind it", null, ["Jane Hill via Docs", "Jane Hill", "JANE HILL"], ["Jane Hill"]],
    ["a contact without a name and one with several", HOME, ["Hill, Jane", "Jane", "Jane Hill via Docs", "Jane Hill"], ["Jane Hill"]],
  ])("%s, whatever the order of the messages", async (_what, stored, names, expected) => {
    for (const order of orders(names)) {
      reset();
      if (stored) createContact({ name: stored, email: HOME });
      mailbox.received = order.map((name) => from(name));
      const results = [await scan(), await scan(), await scan()];
      expect(allNames(), order.join(", ")).toEqual(expected);
      expect(results.slice(1).map(({ added }) => added)).toEqual([0, 0]);
      expect(results[1]!.uncountedMessages).toBe(results[0]!.uncountedMessages);
    }
  });

  it.each([
    ["via two services", ["Jane Hill", "Jane Hill via Docs", "Jane Hill via Jira"]],
    ["two brackets", ["Jane Hill", "Jane Hill (Acme)", "Jane Hill (Jira)"]],
    ["two middle initials", ["Jane Hill", "Jane A. Hill", "Jane B. Hill"]],
    ["a company and two departments", ["Acme Corp", "Acme Corp Billing", "Acme Corp Support"]],
  ])("a plain name and longer forms of it are one contact: %s", async (_what, names) => {
    const short = names[0]!.split(" ")[0]!;
    for (const stored of [null, names[0]!, HOME, short]) {
      for (const order of orders(names)) {
        reset();
        if (stored) createContact({ name: stored, email: HOME });
        mailbox.received = order.map((name) => from(name));
        for (let round = 1; round <= 2; round++) {
          expect((await scan()).uncountedMessages, `${stored}: ${order.join(", ")}`).toBeUndefined();
          expect(allNames(), `${stored}: ${order.join(", ")}`).toEqual([stored === short ? short : names[0]]);
        }
        expect(counts(listContacts({}).data[0]!.id)).toEqual([0, 3]);
      }
    }
  });

  const twoPeople: [string, [string, string]][] = [
    ...["Hill", "Mr. Hill", "Mrs. Hill", "Dr. Hill", "Prof. Dr. Hill", "Hill, Mr.", "Hill Jr.", "Hill, Jr.", "Hill 🌻", "Hill 2"].map(
      (short): [string, [string, string]] => [short, ["Alice Hill", "Robert Hill"]],
    ),
    ...["Jane", "Ms. Jane", "Jane 😀", "Jane ❤️", "😀 Jane"].map((short): [string, [string, string]] => [short, ["Jane Hill", "Jane King"]]),
  ];

  it.each(twoPeople)("a title, a suffix or an emoji makes no second name: %s and two people it could be", async (short, people) => {
    for (const isStored of [false, true]) {
      for (const order of orders(isStored ? people : [short, ...people])) {
        reset();
        if (isStored) createContact({ name: short, email: HOME });
        mailbox.received = order.map((name) => from(name));
        for (let round = 1; round <= 2; round++) {
          await scan();
          const label = `${isStored ? "stored" : "new"}, ${order.join(" | ")}, round ${round}`;
          expect(allNames(), label).toEqual(expect.arrayContaining(people));
          expect(people.map(countsOf), label).toEqual([[0, 1], [0, 1]]);
          if (isStored) expect(countsOf(short), label).toBeUndefined();
        }
      }
    }
  });

  it.each([
    ["Jane", "Jane Hill"], ["Jane", "Jane Acme"], ["Kim", "Mary Kim"], ["Hill", "Alice Hill"], ["J. Hill", "Jane Hill"], ["Jane", "Hill, Jane"],
    ["Jane", "Jane from Acme"], ["Jane", "Jane (Acme)"], ["Jane", "Jane via Docs"], ["Jane", "Jane - Acme"], ["Jane", "Jane @ Acme"],
  ])("a sender never changes a name that somebody typed: %s stays when mail comes from %s", async (stored, name) => {
    const { id } = createContact({ name: stored, email: HOME });
    const { firstName, lastName } = getContactById(id)!;
    mailbox.received = [from(name)];
    for (let round = 1; round <= 2; round++) {
      expect(await scan()).toMatchObject({ added: 0 });
      expect(getContactById(id)).toMatchObject({ name: stored, firstName, lastName });
      expect([allNames(), countsOf(stored)]).toEqual([[stored], [0, 1]]);
    }
  });

  it("a first name that was typed for a contact called like its address stays the only one", async () => {
    const { id } = createContact({ name: HOME, firstName: "Jane", email: HOME });
    mailbox.received = [from("Jane Acme")];
    await scan();
    expect(getContactById(id)).toMatchObject({ name: HOME, firstName: "Jane", lastName: null });
  });

  it("a contact at a shared mailbox keeps its short name", async () => {
    createContact({ name: "Jane", email: "support@acme.example" });
    mailbox.received = [from("Jane Hill", "support@acme.example")];
    await scan();
    expect(allNames()).toEqual(["Jane"]);
  });

  it("a name that begins like a suffix is still a first and a last name", async () => {
    mailbox.received = ["Md Rahman", "Md Rahman via Docs", "Md Rahman via Jira"].map((name) => from(name));
    expect(await scan()).toMatchObject({ added: 1 });
    expect([allNames(), countsOf("Md Rahman")]).toEqual([["Md Rahman"], [0, 3]]);
  });

  it.each([
    ["one longer form", ["Jane Hill via Docs"], ["Jane Hill via Docs"], [0, 2], undefined],
    ["two longer forms: they are contacts already, and hers is counted for neither", ["Jane Hill via Docs", "Jane Hill via Jira"], ["Jane Hill via Docs", "Jane Hill via Jira"], [0, 1], 1],
  ])("the plain name comes only with a later scan, after %s", async (_what, earlier, expected, docs, uncounted) => {
    mailbox.received = earlier.map((name) => from(name));
    await scan();
    mailbox.received = [...earlier, "Jane Hill"].map((name) => from(name));
    for (let round = 1; round <= 2; round++) {
      const result = await scan();
      expect([result.added, result.uncountedMessages, allNames()]).toEqual([0, uncounted, expected]);
      expect(countsOf("Jane Hill via Docs")).toEqual(docs);
    }
  });

  it("the plain name comes after so many longer forms that the address counts as a shared mailbox", async () => {
    const earlier = services.map((name) => `Jane Hill via ${name}`);
    mailbox.received = earlier.map((name) => from(name));
    expect(await scan()).toMatchObject({ added: 1, uncountedMessages: 7 });
    const [only] = allNames();
    mailbox.received = [...earlier, "Jane Hill"].map((name) => from(name));
    expect(await scan()).toMatchObject({ added: 0, uncountedMessages: 7 });
    expect([allNames(), countsOf(only!)]).toEqual([[only], [0, 2]]);
  });

  const services = ["Docs", "Jira", "Slack", "Asana", "Figma", "Miro", "Zoom", "Teams"];
  const departments = ["Billing", "Support", "News", "Alerts", "Jobs", "Events"].map((name) => `Acme Corp ${name}`);
  it.each<[string, string[], string[]]>([
    ["one person through eight services", [], ["Jane Hill", ...services.map((name) => `Jane Hill via ${name}`)]],
    ["one person through eight services, somebody else is known", ["Bob King"], ["Jane Hill", ...services.map((name) => `Jane Hill (${name})`)]],
    ["ticket numbers", [], ["Jane Hill", ...Array.from({ length: 20 }, (_, at) => `Jane Hill (${101 + at})`)]],
    ["ticket numbers without the plain name", [], Array.from({ length: 20 }, (_, at) => `Jane Hill (${101 + at})`)],
    ["a company and its departments", [], ["Acme Corp", ...departments]],
    ["departments only", [], departments],
    ["departments only, somebody else is known", ["Bob King"], departments],
    ["departments only and a contact without a name", [HOME], departments],
    ["short names", [], ["Hill", "H. Lee", "Hà H. Trần", "Hà, John", "atrần", "H. Kim"]],
    ["short names, more of them", [], ["Kim L.", "Lee K.", "kkim", "Lee", "mkim", "Kim Ann Hill", "John Ann Kim"]],
    ["short names, one is known", ["Mary"], ["K. Kim", "Mary Hill", "Lee John", "Lee Hà", "Kim", "Hà", "L. Kim", "Hill Mary", "Lee K."]],
    ["short names, two are known", ["Mary Kim Lee", "M. Kim"], ["Hill", "John H. Lee", "Kim H.", "L. Hill"]],
  ])("an address never gets more contacts than the limit: %s", async (_what, stored, names) => {
    for (const order of [names, [...names].reverse()]) {
      reset();
      stored.forEach((name) => createContact({ name, email: HOME }));
      mailbox.received = order.map((name) => from(name));
      await scan();
      const now = allNames();
      expect(now.length).toBeLessThanOrEqual(MAX_CONTACTS_PER_ADDRESS);
      expect(await scan()).toMatchObject({ added: 0 });
      expect(allNames()).toEqual(now);
    }
  });

  it("a contact without a name isn't named after one person while others fit it too", async () => {
    contactAt("Mary", "");
    createContact({ name: HOME, email: HOME });
    mailbox.received = ["Mary Lee via Docs", "MARY ANN HILL", "Lee Lee via Docs", "Mary"].map((name) => from(name));
    await scan();
    const people = allNames();
    expect(people).toEqual(expect.arrayContaining(["MARY ANN HILL", "Mary", "Mary Lee via Docs"]));
    expect(await scan()).toMatchObject({ added: 0 });
    expect(allNames()).toEqual(people);
  });

  it("two people from two pages of the mailbox are matched together", async () => {
    mailbox.received = [from("J. Hill")];
    mailbox.sent = [{ to: address("Jane Hill"), date: new Date().toISOString() }, { to: address("John Hill"), date: new Date().toISOString() }];
    expect(await scan()).toMatchObject({ added: 2, uncountedMessages: 1 });
    expect(allNames()).toEqual(["Jane Hill", "John Hill"]);
  });

  const many = ["Alice Hill", "Bob King", "Carl Moss", "Dora Lane", "Emma Wood", "Fred Page"];

  it("an address with too many people keeps the contacts it has, and one is added when there is none", async () => {
    const list = "notifications@code.example";
    mailbox.received = many.map((name) => from(name, list));
    expect(await scan()).toMatchObject({ added: 1, uncountedMessages: 5 });
    expect(await scan()).toMatchObject({ added: 0, uncountedMessages: 5 });
    expect(allNames()).toEqual(["Bob King"]);
    expect(countsOf("Bob King")).toEqual([0, 1]);
  });

  it("adds people up to the limit, also over several scans, and never takes one away", async () => {
    for (const name of many) {
      mailbox.received = [from(name)];
      await scan();
    }
    expect(allNames()).toEqual(many.slice(0, MAX_CONTACTS_PER_ADDRESS));
    const fifth = contactAt("Gina Ford");
    mailbox.received = [from("Gina Ford"), from("Emma Wood")];
    expect(await scan()).toMatchObject({ added: 0, uncountedMessages: 1 });
    expect(counts(fifth)).toEqual([0, 1]);
    expect(allNames()).toHaveLength(5);
  });

  it("archived contacts don't count for the limit", async () => {
    many.slice(0, 4).forEach((name) => createContact({ name, email: HOME, metadata: JSON.stringify({ archived: 1 }) }));
    mailbox.received = [from("Emma Wood")];
    expect(await scan()).toMatchObject({ added: 1 });
  });

  it("a shared mailbox gets its first contact and no more", async () => {
    const mailboxAddress = "support@acme.example";
    mailbox.received = [from("Alice at Acme", mailboxAddress), from("Bob at Acme", mailboxAddress), from(null, mailboxAddress)];
    expect(await scan()).toMatchObject({ added: 1, uncountedMessages: 1 });
    expect(await scan()).toMatchObject({ added: 0, uncountedMessages: 1 });
    expect(allNames()).toEqual(["Bob at Acme"]);
    expect(countsOf("Bob at Acme")).toEqual([0, 2]);
  });

  it.each([
    "drive-shares-dm-noreply@docs.example", "no-reply+abc123@code.example", "comments-noreply@docs.example", "noreply-apps@docs.example",
    "acmenoreply@acme.example", "team.do-not-reply@acme.example", "donotreply@acme.example", "notifications@code.example", "jira-notification@acme.example",
    "alerts@acme.example", "invitations@network.example", "newsletter@acme.example", "MAILER-DAEMON@acme.example",
  ])("a service that writes in the name of many people gets its first contact and no more: %s", async (email) => {
    const names = ["Jane Hill (via Acme Drive)", "Bob Lee (via Acme Drive)", "Ann King (via Acme Drive)"];
    mailbox.received = names.map((name) => from(name, email));
    expect(await scan()).toMatchObject({ added: 1, uncountedMessages: 2 });
    expect(await scan()).toMatchObject({ added: 0, uncountedMessages: 2 });
    expect(allNames()).toHaveLength(1);
  });

  it.each(["nino.reply@family.example", "alertson@family.example", "digesto@family.example", "hill.family@family.example"])("%s is an address like any other", async (email) => {
    mailbox.received = [from("Alice Hill", email), from("Bob Hill", email)];
    expect(await scan()).toMatchObject({ added: 2 });
  });

  it.each([
    ["a shared mailbox", "support@acme.example", ["Alice at Acme", "Bob at Acme", "Bob at Acme"]],
    ["too many names", HOME, ["Alice Hill", "Bob King", "Carl Moss", "Dora Lane", "Emma Wood"]],
  ])("the order of the messages doesn't decide who is added: %s", async (_what, email, names) => {
    const results = [];
    for (const order of [names, [...names].reverse()]) {
      reset();
      mailbox.received = order.map((name) => from(name, email));
      const { uncountedMessages } = await scan();
      results.push({ names: allNames(), counts: countsOf(allNames()[0]!), uncountedMessages });
    }
    expect(results[1]).toEqual(results[0]);
  });

  it("500 spellings of one name are not compared with each other", async () => {
    const spellings = Array.from({ length: 500 }, (_, at) => {
      const letters = [...at.toString(2).padStart(9, "0")];
      return [..."janemhill"].map((letter, i) => (letters[i] === "1" ? letter.toUpperCase() : letter)).join("").replace(/^(.{4})(.)/, "$1 $2 ");
    });
    expect(new Set(spellings).size).toBe(500);
    mailbox.received = spellings.map((name) => from(name));
    for (const added of [1, 0]) {
      const result = await scan();
      expect(result).toMatchObject({ added, errors: [] });
      expect(result.uncountedMessages).toBeUndefined();
    }
    expect(countsOf(allNames()[0]!)).toEqual([0, 500]);
  }, 10_000);

  it("50 long names at one address are compared quickly", async () => {
    mailbox.received = Array.from({ length: MAX_NAMES_PER_ADDRESS }, (_, at) => from(`Person${at} ${Array.from({ length: 60 }, (_, i) => `n${at}x${i}`).join(" ")}`));
    const start = performance.now();
    expect(await scan()).toMatchObject({ added: 1 });
    expect(performance.now() - start).toBeLessThan(5000);
    expect(await scan()).toMatchObject({ added: 0 });
  }, 120_000);

  it("a contact at an address with too many spellings stays as it is", async () => {
    const alice = contactAt("Alice Hill");
    mailbox.received = Array.from({ length: MAX_NAMES_PER_ADDRESS + 1 }, (_, at) => from(`Bob Number${at}`));
    expect(await scan()).toMatchObject({ added: 0, uncountedMessages: MAX_NAMES_PER_ADDRESS + 1 });
    expect([allNames(), counts(alice)]).toEqual([["Alice Hill"], undefined]);
  });

  it("a message without any name adds a contact named by the address, and a renamed contact stays", async () => {
    mailbox.received = [from(null)];
    expect(await scan("correspondents")).toEqual({ added: 1, updated: 0, skipped: 0, errors: [] });
    expect(allNames()).toEqual([HOME]);
    updateContact(idOf(HOME), { firstName: "Alice", lastName: "Hill" });
    expect(await scan("correspondents")).toEqual({ added: 0, updated: 0, skipped: 1, errors: [] });
    expect(allNames()).toEqual(["Alice Hill"]);
  });
});

describe("a scan of many addresses", () => {
  const soon = () => new Promise<void>((resolve) => setImmediate(resolve));
  const emails = Array.from({ length: 30 }, (_, at) => `person-${at}@example.com`);
  const readsOfMergedNames = (calls: unknown[][]) => calls.filter(([text]) => String(text).includes("mergedIntoContactId")).length;

  it("reads the names of merged contacts once, and lets the app work between two addresses", async () => {
    emails.slice(0, 20).forEach((email, at) => contactAt(`Alice Hill${at}`, "", email));
    mailbox.received = emails.map((email, at) => from(`Alice Hill${at}`, email));
    const prepare = vi.spyOn(sqlite, "prepare");
    let turns = 0;
    let isRunning = true;
    const others = (async () => {
      while (isRunning) {
        await soon();
        turns++;
      }
    })();
    try {
      expect(await scan()).toMatchObject({ added: 10, errors: [] });
      expect(readsOfMergedNames(prepare.mock.calls)).toBe(1);
      expect(turns).toBeGreaterThanOrEqual(3 * emails.length);
    } finally {
      isRunning = false;
      await others;
      prepare.mockRestore();
    }
  });

  it("the counts of a contact that is merged at any moment while messages are counted go to the one that is left", async () => {
    const lost: string[] = [];
    let during = 0;
    for (let turn = 1; turn <= 40; turn++) {
      reset();
      const [robert, bob] = [contactAt("Robert Hill", ""), contactAt("Bob Hill", "")];
      const others = emails.slice(0, 6).map((email, at) => from(`Alice Hill${at}`, email));
      mailbox.received = [...others, ...Array.from({ length: 40 }, () => from("Bob Hill")), from("Robert Hill", HOME, 3), ...others];
      let isRunning = true;
      const running = scan().finally(() => (isRunning = false));
      for (let at = 0; at < turn && isRunning; at++) await soon();
      if (!isRunning) continue;
      during++;
      mergeContacts({ primaryContactId: robert, secondaryContactIds: [bob] });
      expect(await running).toMatchObject({ errors: [] });
      // When Bob had his counts already, it is a merge after a scan, and the next scan adds them up.
      const { received30d } = (JSON.parse(getContactById(bob)!.metadata!) as { messageFrequency?: { received30d: number } }).messageFrequency ?? {};
      const [, got = 0] = counts(robert) ?? [];
      if (got + (received30d ?? 0) !== 41) lost.push(`turn ${turn}: ${got} for Robert, ${received30d} for Bob`);
    }
    expect(during).toBeGreaterThan(10);
    expect(lost).toEqual([]);
  });

  it.each(["merged", "archived"])("knows a contact that was %s while it ran", async (what) => {
    const [robert, bob] = [contactAt("Robert Hill", ""), contactAt("Bob Hill", "")];
    contactAt("Alice Hill0", "", emails[0]);
    mailbox.received = [...emails.map((email, at) => from(`Alice Hill${at}`, email)), from("Bob Hill"), from("Robert Hill")];
    const running = scan();
    while (listChannelsByNormalizedValue("email", emails[10]!).length === 0) await soon();
    if (what === "merged") mergeContacts({ primaryContactId: robert, secondaryContactIds: [bob] });
    else updateContact(bob, { metadata: JSON.stringify({ archived: 1 }) });
    expect(await running).toMatchObject({ added: what === "merged" ? 29 : 30, errors: [] });
    expect(counts(robert)).toEqual([0, what === "merged" ? 2 : 1]);
    expect(counts(bob)).toBeUndefined();
  });
});

it("a contact with only a fitting name keeps its details", async () => {
  const alice = contactAt("Alice Hill");
  await bringBy("correspondents")(person("Alice"));
  expect(getContactById(alice)).toMatchObject({ name: "Alice Hill", company: "Acme" });
});
