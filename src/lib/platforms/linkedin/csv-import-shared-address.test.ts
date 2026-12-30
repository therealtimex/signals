import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { ensureOrgByName } from "@/lib/db/queries/orgs";
import { listContactChannels } from "@/lib/db/queries/contact-channels";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { createContact, getContactById, listContacts, updateContact } from "@/lib/db/queries/contacts";
import { createIdentity, listIdentitiesByContact } from "@/lib/db/queries/identities";
import { importLinkedInCsv, parseLinkedInCsv } from "@/lib/platforms/linkedin/csv-import";
import { resetCoreTables } from "@/test/db";
import { namesAndCompanies } from "@/test/google-cards";
import { allNames, contactAt, describeEveryName, describeLongNames, describeSharedAddress, HOME, person, wholeState, type Incoming } from "@/test/shared-address";
import { describeSwappedWords } from "@/test/swapped-words";

/** Through the real reader of the connections file. */
function bring(...people: Incoming[]) {
  const cell = (value: string) => `"${value}"`;
  return importLinkedInCsv(
    parseLinkedInCsv(
      [
        "First Name,Last Name,URL,Email Address,Company,Position,Connected On",
        ...people.map(({ given, family, email, company, account }) =>
          [given, family, account && `https://www.linkedin.com/in/${account}`, email, company, "Head of Tests", "01 Dec 2026"].map(cell).join(","),
        ),
      ].join("\r\n"),
    ),
  );
}

const accounts = (id: string) => listIdentitiesByContact(id).map((account) => account.platformUserId).sort();
const idOf = (name: string) => listContacts({ pageSize: 200 }).data.find((contact) => contact.name === name)!.id;

/** What an earlier version did: Bob's account went to Alice, because of the address. */
function putOn(contactId: string, account: string, source = "csv_import"): void {
  createIdentity({ contactId, platform: "linkedin", platformUserId: account, platformHandle: account, platformData: JSON.stringify({ source }) });
}

beforeEach(resetCoreTables);
afterEach(() => void vi.useRealTimers());

const bringAsync = async (...people: Incoming[]) => bring(...people);
describeSharedAddress("LinkedIn file", bringAsync);
describeSharedAddress("LinkedIn file without profile links", async (...people) => bring(...people.map((one) => ({ ...one, account: "" }))));
describeEveryName("LinkedIn file", bringAsync);
describeLongNames("LinkedIn file", bringAsync);
describeSwappedWords("LinkedIn file", { bring: bringAsync, reset: resetCoreTables, sends: { shown: false, parts: true } });

describe("a LinkedIn file", () => {
  it("updates the contact whose name fits and gives it the account", () => {
    const alice = contactAt("Alice Hill");
    expect(bring(person("Alice"))).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
    expect(getContactById(alice)).toMatchObject({ company: "Newco", title: "Head of Tests" });
    expect(accounts(alice)).toEqual(["alice-hill"]);
  });

  it("says how many were added next to a contact with the same address", () => {
    contactAt("Alice Hill");
    expect(bring(person("Bob"))).toEqual({ added: 1, updated: 0, skipped: 0, errors: [], addedWithKnownAddress: 1 });
    expect(namesAndCompanies()).toEqual(["Alice Hill, Acme", "Bob Hill, Newco"]);
  });

  it("skips and names somebody who fits several contacts", () => {
    const ids = [contactAt("Jane Hill"), contactAt("John Hill")];
    const before = ids.map(wholeState);
    for (let round = 1; round <= 2; round++) {
      expect(bring(person("J."))).toEqual({ added: 0, updated: 0, skipped: 1, errors: [], unclear: ["J. Hill"] });
      expect(ids.map(wholeState)).toEqual(before);
    }
  });

  it.each([[["Jane", "John"]], [["John", "Jane"]]])("two people in one file never go to one contact: %s", (order) => {
    const { id } = createContact({ name: "J. Hill", email: HOME, company: "Acme" });
    const before = wholeState(id);
    for (let round = 1; round <= 2; round++) {
      bring(...order.map((given) => person(given)));
      expect(wholeState(id)).toEqual(before);
      expect(allNames()).toEqual(["J. Hill", "Jane Hill", "John Hill"]);
    }
  });
});

describe("a LinkedIn account that Signals knows", () => {
  it.each<[string, Partial<Incoming>]>([["with the address", {}], ["without it", { email: "" }]])(
    "moves to a contact of its own when the import had put it on somebody else who is in the file, %s in its row",
    (_what, extra) => {
      const alice = contactAt("Alice Hill");
      putOn(alice, "bob-hill");
      updateContact(alice, { metadata: JSON.stringify({ notes: "Typed for Alice" }) });
      bring(person("Bob", extra), person("Alice", { company: "Acme" }));
      expect(getContactById(alice)).toMatchObject({ name: "Alice Hill", company: "Acme", email: HOME });
      expect(getContactById(alice)!.metadata).toContain("Typed for Alice");
      expect(accounts(alice)).toEqual(["alice-hill"]);
      expect(accounts(idOf("Bob Hill"))).toEqual(["bob-hill"]);
      expect(bring(person("Bob", extra))).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
      expect(namesAndCompanies()).toEqual(["Alice Hill, Acme", "Bob Hill, Newco"]);
    },
  );

  it("stays when only its own name differs, and company and title follow as before", () => {
    const alice = contactAt("Alice Hill");
    putOn(alice, "bob-hill");
    for (let round = 1; round <= 2; round++) {
      expect(bring(person("Bob"), person("Carl", { email: "carl@example.com" }))).toMatchObject({ errors: [] });
      expect(getContactById(alice)).toMatchObject({ name: "Alice Hill", company: "Newco", title: "Head of Tests" });
      expect([allNames(), accounts(alice)]).toEqual([["Alice Hill", "Carl Hill"], ["bob-hill"]]);
    }
  });

  it.each<[string, Partial<Incoming>]>([["with the address", {}], ["without it", { email: "" }]])(
    "two people whom an earlier import put on one contact are told apart by files that come one after the other, %s",
    (_what, extra) => {
      const alice = contactAt("Alice Hill");
      putOn(alice, "alice-hill");
      putOn(alice, "bob-hill");
      bring(person("Alice", { company: "Acme", ...extra }));
      bring(person("Bob", { company: "Globex", ...extra }));
      expect(namesAndCompanies()).toEqual(["Alice Hill, Acme", "Bob Hill, Globex"]);
      expect([accounts(alice), accounts(idOf("Bob Hill"))]).toEqual([["alice-hill"], ["bob-hill"]]);
    },
  );

  describe.each<[string, Partial<Incoming>]>([["with the address", {}], ["without it", { email: "" }], ["with a new address", { email: "liz@new.example" }]])(
    "a row %s",
    (_what, extra) => {
      const expectStays = (id: string, name: string) => {
        expect([allNames(), accounts(id), getContactById(id)!.company]).toEqual([[name], ["elizabeth-hill"], "Globex"]);
      };

      it("stays on Elizabeth Hill when the user calls her Liz", () => {
        const id = contactAt("Elizabeth Hill");
        bring(person("Elizabeth"));
        updateContact(id, { firstName: "Liz", lastName: "Hill" });
        for (let round = 1; round <= 2; round++) {
          expect(bring(person("Elizabeth", { company: "Globex", ...extra }))).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
          expectStays(id, "Liz Hill");
        }
      });

      it("stays when an earlier version attached it and kept no name", () => {
        const id = contactAt("Liz Hill");
        putOn(id, "elizabeth-hill");
        for (let round = 1; round <= 2; round++) {
          expect(bring(person("Elizabeth", { company: "Globex", ...extra }))).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
          expectStays(id, "Liz Hill");
        }
      });

      it.each<[string, string[]]>([["Hill", []], ["Mr. Hill", []], ["E. Hill", []], ["Hill", ["Bob"]], ["Elizabeth", []], ["Elizabeth King", []]])(
        "stays on Liz next to a contact without her whole name: %s, also known as %j",
        (name, aliases) => {
          const id = contactAt("Liz Hill");
          putOn(id, "elizabeth-hill");
          const { id: other } = createContact({ name, email: HOME, company: "Other Ltd", aliases: JSON.stringify(aliases) });
          const before = wholeState(other);
          for (let round = 1; round <= 2; round++) {
            expect(bring(person("Elizabeth", { company: "Globex", ...extra }))).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
            expect(wholeState(other)).toEqual(before);
            expect([accounts(id), getContactById(id)!.company, getContactById(id)!.name]).toEqual([["elizabeth-hill"], "Globex", "Liz Hill"]);
          }
        },
      );

      it.each<[string, Partial<Incoming>]>([
        ["Emma Hill", { name: "E. Hill", given: "E." }],
        ["Elizabeth Hayes", { name: "Elizabeth H.", family: "H." }],
        ["Elizabeth Moss", { name: "Elizabeth", family: "" }],
      ])("stays on Liz next to %s when the row has only a part of a name: %j", (name, part) => {
        const id = contactAt("Liz Hill");
        putOn(id, "elizabeth-hill");
        const other = contactAt(name, "Other Ltd");
        const before = wholeState(other);
        for (let round = 1; round <= 2; round++) {
          expect(bring(person("Elizabeth", { company: "Globex", ...part, ...extra }))).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
          expect(wholeState(other)).toEqual(before);
          expect([accounts(id), getContactById(id)!.company, getContactById(id)!.name]).toEqual([["elizabeth-hill"], "Globex", "Liz Hill"]);
        }
      });

      it.each<[string, Partial<Incoming>]>([
        ["Elizabeth Hill", {}],
        ["Elizabeth Ann Hill", {}],
        ["Hill, Elizabeth", {}],
        ["E. Hill", { name: "E. Hill", given: "E." }],
      ])("moves to %s when the row says the whole name, or exactly this one: %j", (name, part) => {
        const id = contactAt("Liz Hill");
        putOn(id, "elizabeth-hill");
        const { id: other } = createContact({ name, email: HOME, company: "Other Ltd" });
        bring(person("Elizabeth", { company: "Globex", ...part, ...extra }));
        expect([accounts(id), accounts(other)]).toEqual([[], ["elizabeth-hill"]]);
        expect([id, other].map((one) => getContactById(one)!.company)).toEqual(["Acme", "Globex"]);
      });

      it.each<[string, Partial<Incoming>]>([
        ["last", { name: "Elizabeth King", family: "King" }],
        ["first", { name: "Liz Hill", given: "Liz" }],
        ["whole", { name: "Liz King", given: "Liz", family: "King" }],
      ])("stays when she changes her %s name on LinkedIn", (_part, name) => {
        const id = contactAt("Elizabeth Hill");
        bring(person("Elizabeth"));
        for (let round = 1; round <= 2; round++) {
          expect(bring(person("Elizabeth", { company: "Globex", ...name, ...extra }))).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
          expectStays(id, "Elizabeth Hill");
        }
      });

      it("stays on Liz, whose account it surely is, also next to an Elizabeth Hill with her address", () => {
        const id = contactAt("Elizabeth Hill");
        bring(person("Elizabeth"));
        updateContact(id, { firstName: "Liz", lastName: "Hill" });
        const other = contactAt("Elizabeth Hill", "Other Ltd");
        const before = wholeState(other);
        bring(person("Elizabeth", { company: "Globex", ...extra }));
        expect(wholeState(other)).toEqual(before);
        expect([accounts(id), getContactById(id)!.company]).toEqual([["elizabeth-hill"], "Globex"]);
      });
    },
  );

  it.each([["Alice"], ["Hill"], ["A. Hill"]])("leaves the short name of its contact as it is: %s", (stored) => {
    const { id } = createContact({ name: stored, email: HOME });
    putOn(id, "alice-hill", "manual");
    const { firstName, lastName } = getContactById(id)!;
    for (let round = 1; round <= 2; round++) {
      expect(bring(person("Alice"))).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
      expect(getContactById(id)).toMatchObject({ name: stored, firstName, lastName, company: "Newco" });
    }
  });

  it("names a contact that has no name, so the next person is somebody else", () => {
    const { id } = createContact({ name: HOME, email: HOME });
    putOn(id, "alice-hill", "manual");
    bring(person("Alice"));
    bring(person("Bob"));
    expect(getContactById(id)!.name).toBe("Alice Hill");
    expect(allNames()).toEqual(["Alice Hill", "Bob Hill"]);
  });

  it("moves to the contact it belongs to when that one is there", () => {
    const [alice, bob] = [contactAt("Alice Hill"), contactAt("Bob Hill")];
    putOn(alice, "bob-hill");
    bring(person("Bob"));
    expect([accounts(alice), accounts(bob)]).toEqual([[], ["bob-hill"]]);
    expect(getContactById(alice)!.company).toBe("Acme");
  });

  it("stays when it isn't clear whose it is, and the row is named", () => {
    const [alice] = [contactAt("Alice Hill"), contactAt("Jane Hill"), contactAt("John Hill")];
    putOn(alice!, "j-hill");
    const before = wholeState(alice!);
    expect(bring(person("J.", { account: "j-hill" }))).toMatchObject({ skipped: 1, unclear: ["J. Hill"] });
    expect(wholeState(alice!)).toEqual(before);
  });

  it.each(["a person", "an agent"])("stays when %s attached it: company and title follow, name and address don't", (_who) => {
    const { id } = createContact({ name: "Alice Hill", email: "alice@example.com", company: "Acme" });
    putOn(id, "bob-hill", "manual");
    for (let round = 1; round <= 2; round++) {
      expect(bring(person("Bob"))).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
      expect(getContactById(id)).toMatchObject({ name: "Alice Hill", company: "Newco", title: "Head of Tests", email: "alice@example.com" });
      expect(listContactChannels(id).filter((channel) => channel.channelType === "email").map((channel) => channel.value)).toEqual(["alice@example.com"]);
      expect(accounts(id)).toEqual(["bob-hill"]);
    }
    expect(allNames()).toEqual(["Alice Hill"]);
  });

  it.each([["Alice", "Bob"], ["Bob", "Alice"]])("an earlier import of one file put both on one contact: the next one tells them apart, %s first", (...order) => {
    // Of two current jobs, the one that was added in a later second is shown.
    vi.setSystemTime(new Date());
    const [alice, bob] = [person("Alice", { company: "Acme" }), person("Bob", { company: "Globex" })];
    bring(alice);
    putOn(idOf("Alice Hill"), "bob-hill");
    createContactEmployment({ contactId: idOf("Alice Hill"), orgId: ensureOrgByName("Globex").id, source: "import:linkedin_csv" });
    for (let round = 1; round <= 3; round++) {
      bring(...order.map((given) => (given === "Alice" ? alice : bob)));
      expect(namesAndCompanies()).toEqual(["Alice Hill, Acme", "Bob Hill, Globex"]);
      expect([accounts(idOf("Alice Hill")), accounts(idOf("Bob Hill"))]).toEqual([["alice-hill"], ["bob-hill"]]);
    }
  });

  it.each([["Alice", "Bob"], ["Bob", "Alice"]])("stays after a merge: %s was kept", (kept, merged) => {
    const rows = [person("Alice"), person("Bob")];
    bring(rows[0]!);
    bring(rows[1]!);
    mergeContacts({ primaryContactId: idOf(`${kept} Hill`), secondaryContactIds: [idOf(`${merged} Hill`)] });
    for (let round = 1; round <= 3; round++) {
      expect(bring(...rows)).toMatchObject({ added: 0, updated: 2, errors: [] });
      expect(allNames()).toEqual([`${kept} Hill`]);
      expect(accounts(idOf(`${kept} Hill`))).toEqual(["alice-hill", "bob-hill"]);
    }
  });

  it("stays on the contact that the import had added, also when that was renamed in Signals", () => {
    bring(person("Robert"));
    const robert = idOf("Robert Hill");
    updateContact(robert, { firstName: "Bob", lastName: "Hill" });
    expect(bring(person("Robert", { company: "Globex" }))).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
    expect(namesAndCompanies()).toEqual(["Bob Hill, Globex"]);
  });
});
