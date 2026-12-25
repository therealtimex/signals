import { beforeEach, describe, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db } from "@/lib/db/client";
import { createContact, getContactById, listContacts } from "@/lib/db/queries/contacts";
import { createIdentity, listIdentitiesByContact } from "@/lib/db/queries/identities";
import { platformAccounts } from "@/lib/db/schema";
import { syncHimalayaMailScan } from "@/lib/platforms/gmail/himalaya-mail-scan";
import { importLinkedInCsv } from "@/lib/platforms/linkedin/csv-import";
import { googleWays, resetGoogleTables } from "@/test/google-cards";
import { HOME, wholeState } from "@/test/shared-address";

const box = vi.hoisted(() => ({ mail: [] as unknown[], people: [] as unknown[] }));
vi.mock("@/lib/mail/himalaya", async (original) => ({
  ...(await original<typeof import("@/lib/mail/himalaya")>()),
  listHimalayaEnvelopes: vi.fn(async (_alias: string, folder: string) => ({ envelopes: folder === "INBOX" ? box.mail : [], page: 1, pageSize: 50, hasMore: false })),
}));
vi.mock("@/lib/platforms/gmail/client", () => ({ getGoogleContacts: vi.fn(async () => ({ connections: box.people })) }));

type Person = { first: string; last: string };
const row = ({ first, last }: Person, account: string, company = "Globex") => ({
  firstName: first, lastName: last, email: HOME, company, position: "CEO", connectedOn: "", url: account && `https://www.linkedin.com/in/${account}`,
});
const file = (...rows: ReturnType<typeof row>[]) => importLinkedInCsv(rows);

/** Everything but a person that can make a contact for somebody at a known address. */
const WAYS: [string, (person: Person) => Promise<unknown>][] = [
  ["a mail scan", async ({ first, last }) => {
    box.mail = [{ from: { name: `${first} ${last}`, addr: HOME }, date: new Date().toISOString() }];
    return syncHimalayaMailScan("mail-account", { mode: "full" });
  }],
  ["an agent", ({ first, last }) => invokeAgentTool("create_contact", { name: `${first} ${last}`, email: HOME })],
  ...googleWays(box).map(({ way, bring }): (typeof WAYS)[number] => [`Google, ${way}`, ({ first, last }) => bring({ shown: `${first} ${last}`, given: first, family: last, emails: [HOME], id: "one" })]),
  ["a LinkedIn file, with a second profile", async (person) => file(row(person, "second-profile"))],
  ["a LinkedIn file, without a profile", async (person) => file(row(person, ""))],
];

/** What an earlier version did: the account in the file went to whoever had the address. */
function contactWithAccount(name: string, account: string): string {
  const { id } = createContact({ name, email: HOME, company: "Acme" }, "manual:create_contact");
  createIdentity({ contactId: id, platform: "linkedin", platformUserId: account, platformHandle: account, platformData: JSON.stringify({ source: "csv_import", connectedOn: "" }) });
  return id;
}
const accountsOf = (id: string) => listIdentitiesByContact(id).filter((one) => one.platform === "linkedin").map((one) => one.platformUserId).sort();
const all = () => listContacts({ pageSize: 50 }).data;

const LIZ: Person = { first: "Elizabeth", last: "Hill" };

beforeEach(() => {
  resetGoogleTables();
  db.insert(platformAccounts)
    .values({ id: "mail-account", platform: "gmail", displayName: "me@example.com", authType: "himalaya", metadata: JSON.stringify({ himalayaAlias: "me" }) })
    .onConflictDoNothing()
    .run();
});

describe.each(WAYS)("a contact that %s made for the same person", (way, make) => {
  it.each([["first", 0], ["after a first import", 1]])("doesn't take the account of Liz Hill, %s", async (_when, imports) => {
    const liz = contactWithAccount("Liz Hill", "elizabeth-hill");
    for (let i = 0; i < imports; i++) file(row(LIZ, "elizabeth-hill"));
    await make(LIZ);
    expect(all()).toHaveLength(2);
    for (let round = 1; round <= 3; round++) {
      expect(file(row(LIZ, "elizabeth-hill"))).toEqual({ added: 0, updated: 1, skipped: 0, errors: [] });
      expect([accountsOf(liz), getContactById(liz)!.name, getContactById(liz)!.company]).toEqual([["elizabeth-hill"], "Liz Hill", "Globex"]);
      expect(all()).toHaveLength(2);
    }
  });

  it("doesn't keep the account from somebody else who is in the file as well", async () => {
    const bob = contactWithAccount("Bob Hill", "elizabeth-hill");
    await make(LIZ);
    file(row(LIZ, "elizabeth-hill"), row({ first: "Bob", last: "Hill" }, "bob-hill", "Initech"));
    expect([accountsOf(bob), getContactById(bob)!.company]).toEqual([["bob-hill"], "Initech"]);
    expect(all().map((one) => one.name).sort()).toEqual(["Bob Hill", "Elizabeth Hill"]);
  });

  it.each([["with", HOME], ["without", ""]])("gets the account when somebody else in the file shows that it isn't Bob's, in a file %s addresses", async (_what, email) => {
    const bob = contactWithAccount("Bob Hill", "elizabeth-hill");
    createIdentity({ contactId: bob, platform: "linkedin", platformUserId: "bob-hill", platformHandle: "bob-hill", platformData: JSON.stringify({ source: "csv_import" }) });
    await make(LIZ);
    const liz = all().find((one) => one.id !== bob)!.id;
    const before = accountsOf(liz);
    for (let round = 1; round <= 2; round++) {
      file({ ...row(LIZ, "elizabeth-hill"), email }, { ...row({ first: "Bob", last: "Hill" }, "bob-hill", "Initech"), email });
      expect([accountsOf(bob), accountsOf(liz)]).toEqual([["bob-hill"], [...before, "elizabeth-hill"].sort()]);
      expect(all().map((one) => [one.name, one.company]).sort()).toEqual([["Bob Hill", "Initech"], ["Elizabeth Hill", "Globex"]]);
    }
  });

  it("isn't a second Alice Hill because of a credential in the file", async () => {
    const alice = contactWithAccount("Alice Hill", "alice");
    const credential = { first: "Alice", last: "Hill, CPA" };
    await make(credential);
    // Google can change a name, and this card has the credential in its last name.
    const name = getContactById(alice)!.name;
    expect(name).toBe(way.startsWith("Google") ? "Alice Hill, CPA" : "Alice Hill");
    for (let round = 1; round <= 2; round++) file(row(credential, "alice"));
    expect(accountsOf(alice)).toContain("alice");
    expect(all().map((one) => [one.name, one.company])).toEqual([[name, "Globex"]]);
  });
});

it.each(["manual:create_contact", "api:create_contact"] as const)("a contact that a person made still shows that the account is hers: %s", (tag) => {
  const bob = contactWithAccount("Bob Hill", "elizabeth-hill");
  const { id } = createContact({ name: "Elizabeth Hill", email: HOME }, tag);
  file(row(LIZ, "elizabeth-hill"));
  expect([accountsOf(bob), accountsOf(id), getContactById(bob)!.company]).toEqual([[], ["elizabeth-hill"], "Acme"]);
});

it("one file with two profiles of Elizabeth Hill leaves the account on Liz, also the second time", () => {
  const liz = contactWithAccount("Liz Hill", "elizabeth-hill");
  for (let round = 1; round <= 3; round++) {
    file(row(LIZ, "elizabeth-hill"), row(LIZ, "eliza-hill-2"));
    expect(accountsOf(liz)).toEqual(["elizabeth-hill"]);
    expect(all()).toHaveLength(2);
  }
});

describe("an account that an agent confirmed", () => {
  it.each([
    ["create_contact", "agent_verified"],
    ["create_contact", "self_declared"],
    ["upsert_contact_identity", "agent_verified"],
    ["upsert_contact_identity", "self_declared"],
  ])("stays, with what is known about it: %s, %s", async (tool, kind) => {
    const liz = contactWithAccount("Liz Hill", "elizabeth-hill");
    const provenance = { kind, method: "profile_page_read", sourceUrl: "https://liz.example/about" };
    const account = { platform: "linkedin", platformUserId: "elizabeth-hill", platformHandle: "elizabeth-hill", provenance };
    await invokeAgentTool(tool, tool === "create_contact" ? { name: "Liz Hill", ...account } : { contactId: liz, ...account });
    const proof = () => listIdentitiesByContact(liz).map(({ platformUserId, provenanceKind, provenanceSourceUrl }) => [platformUserId, provenanceKind, provenanceSourceUrl]);
    const before = proof();
    expect(before).toEqual([["elizabeth-hill", kind, provenance.sourceUrl]]);
    const { id: other } = createContact({ name: "Elizabeth Hill", email: HOME }, "manual:create_contact");
    const otherBefore = wholeState(other);
    for (let round = 1; round <= 2; round++) {
      file(row(LIZ, "elizabeth-hill"));
      // The other proof that there are two people: somebody in the file is called like the contact.
      file(row(LIZ, "elizabeth-hill"), row({ first: "Liz", last: "Hill" }, "liz-hill"));
      expect(proof()).toEqual(before);
      expect(wholeState(other)).toEqual(otherBefore);
    }
  });
});

describe("a credential in the last name of a row", () => {
  const LAST = ["Hill, CPA", "Hill, MBA, PMP", "Hill, Ph.D.", "Hill, PhD", "Hill, Realtor", "Hill,CPA"];
  it.each(LAST)("%s next to Alice Hill, and Alice Hill next to it, is one contact", async (last) => {
    const { id } = createContact({ name: "Alice Hill", email: HOME }, "manual:create_contact");
    for (let round = 1; round <= 2; round++) expect(file(row({ first: "Alice", last }, ""))).toMatchObject({ added: 0, updated: 1 });
    expect(getContactById(id)).toMatchObject({ name: "Alice Hill", firstName: "Alice", lastName: "Hill", company: "Globex" });

    resetGoogleTables();
    for (let round = 1; round <= 2; round++) file(row({ first: "Alice", last }, ""));
    file(row({ first: "Alice", last: "Hill" }, ""));
    expect(all().map((one) => one.name)).toEqual([`Alice ${last}`]);
    file(row({ first: "Bob", last }, ""));
    expect(all().map((one) => one.name).sort()).toEqual([`Alice ${last}`, `Bob ${last}`]);
  });

  it.each(LAST.slice(0, 4))("mail and an agent know Alice %s as Alice Hill", async (last) => {
    file(row({ first: "Alice", last }, "alice"));
    for (const [, make] of WAYS.slice(0, 2)) await make({ first: "Alice", last: "Hill" });
    expect(all().map((one) => one.name)).toEqual([`Alice ${last}`]);
  });

  it("a row for Alice Hill, Realtor finds the contact that somebody typed like that, and not Bob Hill, Realtor", () => {
    const { id } = createContact({ name: "Alice Hill, Realtor", email: HOME }, "manual:create_contact");
    for (let round = 1; round <= 2; round++) file(row({ first: "Alice", last: "Hill, Realtor" }, ""));
    expect(all().map((one) => one.id)).toEqual([id]);
    file(row({ first: "Bob", last: "Hill, Realtor" }, ""));
    expect(all()).toHaveLength(2);
  });

  it.each(WAYS)("a contact that a row made for Alice Hill, Realtor is found by %s, but not García López, Ana, whom somebody typed", async (way, make) => {
    file(row({ first: "Alice", last: "Hill, Realtor" }, ""));
    await make({ first: "Alice", last: "Hill" });
    expect(all()).toHaveLength(1);
    await WAYS[1]![1]({ first: "Bob", last: "Hill" });
    expect(all()).toHaveLength(2);

    resetGoogleTables();
    const { id } = createContact({ name: "García López, Ana", email: HOME, company: "Acme" }, "manual:create_contact");
    const before = wholeState(id);
    for (let round = 1; round <= 2; round++) await make({ first: "García", last: "López" });
    expect([way, all().length, wholeState(id)]).toEqual([way, 2, before]);
  });

  it.each(["Hill, Jr., CPA", "Hill, Jr. CPA", "Hill, CPA, Jr."])("keeps a suffix that tells two people apart: %s", (last) => {
    createContact({ name: "Bob Hill Sr.", email: HOME }, "manual:create_contact");
    file(row({ first: "Bob", last }, "bob-junior"));
    expect(all().map((one) => one.name).sort()).toEqual(["Bob Hill Sr.", `Bob ${last}`].sort());
  });

  it.each([["Hill, Snr", "Hill, Jnr"], ["Hill, 2nd", "Hill, 3rd"], ["Hill, 3rd", "Hill, 4th"], ["Hill, Sr.", "Hill, Jr."], ["Hill, Snr", "Hill, Jr."]])("keeps Bob %s and Bob %s apart, in one file and in two", (one, other) => {
    const rows = [row({ first: "Bob", last: one }, "b1", "One"), row({ first: "Bob", last: other }, "b2", "Two")];
    for (const files of [[rows], rows.map((each) => [each])]) {
      resetGoogleTables();
      for (let round = 1; round <= 2; round++) {
        for (const each of files) file(...each);
        expect(all().map((each) => [each.name, each.company, accountsOf(each.id)]).sort()).toEqual([[`Bob ${one}`, "One", ["b1"]], [`Bob ${other}`, "Two", ["b2"]]].sort());
      }
    }
  });

  it.each(["Hill, CPA", "Hill, MBA, PMP", "Hill, Ph.D.", "Hill, Realtor"])("completes a short name without what is behind the comma: %s", (last) => {
    createContact({ name: "Hill", email: HOME }, "manual:create_contact");
    file(row({ first: "Alice", last }, "alice-hill"));
    expect(all().map((one) => one.name)).toEqual(["Alice Hill"]);
  });
});
