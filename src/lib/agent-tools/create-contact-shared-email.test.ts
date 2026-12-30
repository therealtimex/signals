import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it } from "vitest";
import { POST as createViaContacts } from "@/app/api/contacts/route";
import { POST as invokeRoute } from "@/app/api/agent-tools/invoke/route";
import { handleCreateContact } from "@/lib/agent-tools/handlers";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { createContactChannel, listContactChannels } from "@/lib/db/queries/contact-channels";
import { archiveContact, createContact, getContactById, listContacts } from "@/lib/db/queries/contacts";
import { createIdentity } from "@/lib/db/queries/identities";
import { resetCoreTables } from "@/test/db";
import { eventLoopTurn } from "@/test/event-loop-turn";
import { allNames, contactAt, describeEveryName, describeLongNames, describeSharedAddress, HOME, person, wholeState, type Incoming } from "@/test/shared-address";
import { describeSwappedWords } from "@/test/swapped-words";

type Input = Parameters<typeof handleCreateContact>[0];
type Result = { id: string; isExisting: boolean; message: string; emailAlreadyKnown?: { reason: string; contacts: { id: string; name: string | null; company: string | null }[] }; possibleDuplicates?: { id: string }[] };
const create = async (input: Input) => (await handleCreateContact(input)) as Result;

beforeEach(resetCoreTables);

const inputOf = ({ name, email, company }: Incoming): Input => ({ name, email, company, headline: `Headline of ${name}`, location: "Test City" });
describeSharedAddress("create_contact", async (...people) => {
  for (const one of people) await create(inputOf(one));
});
describeSharedAddress("create_contact over REST, with the address as a channel", async (...people) => {
  for (const { name, given, family, email } of people) {
    const response = await invokeRoute(
      new NextRequest("http://localhost/api/agent-tools/invoke", {
        method: "POST",
        headers: { host: "localhost", "content-type": "application/json" },
        body: JSON.stringify({
          tool: "create_contact",
          input: { name, firstName: given, lastName: family, bio: `About ${name}`, channels: [{ channelType: "email", value: email }] },
        }),
      }),
    );
    expect(response.status).toBe(200);
  }
});
describeEveryName("create_contact", async (...people) => {
  for (const one of people) await create(inputOf(one));
});
describeLongNames("create_contact", async (...people) => {
  for (const one of people) await create(inputOf(one));
});

describeSwappedWords("create_contact", {
  reset: resetCoreTables,
  sends: { shown: true, parts: true },
  bring: async (...people) => {
    for (const one of people) {
      await create({ ...inputOf(one), ...(one.given ? { firstName: one.given, lastName: one.family } : {}) });
      await eventLoopTurn();
    }
  },
});

it.each([["Jane", "Dr. Jane Hill"], ["Hill", "Mrs. Jane Hill"], ["Hill", "Prof. Dr. Jane Hill"]])("a title isn't the first name: %s is completed by %s", async (typed, name) => {
  const { id } = createContact({ name: typed, email: HOME });
  expect(await create({ name, email: HOME })).toMatchObject({ id, isExisting: true });
  expect(getContactById(id)).toMatchObject({ name, firstName: "Jane", lastName: "Hill" });
});

it("Prof. Dr. Hill is completed like Dr. Hill, and Bob is somebody else then", async () => {
  const { id } = createContact({ name: "Prof. Dr. Hill", email: HOME });
  expect(await create({ name: "Alice Hill", email: HOME })).toMatchObject({ id, isExisting: true });
  expect(await create({ name: "Bob Hill", email: HOME })).toMatchObject({ isExisting: false });
  expect(allNames()).toEqual(["Alice Hill", "Bob Hill"]);
});

it.each(["Alice Hill, CPA", "Alice Hill, MBA, PMP", "Alice Hill, Ph.D.", "Alice Hill, M.D."])("%s is Alice Hill, whoever came first", async (name) => {
  for (const [one, other] of [["Alice Hill", name], [name, "Alice Hill"]] as const) {
    resetCoreTables();
    const { id } = await create({ name: one, email: HOME });
    for (let round = 1; round <= 2; round++) expect(await create({ name: other, email: HOME })).toMatchObject({ id, isExisting: true });
    expect(await create({ name: name.replace("Alice", "Bob"), email: HOME })).toMatchObject({ isExisting: false });
    expect(getContactById(id)!.name).toBe(one);
  }
});

it("the same calls add nobody the second time, also when more than 100 people have the address", async () => {
  const names = Array.from({ length: 120 }, (_, at) => `${String.fromCharCode(65 + (at % 26))}${"aeiou"[Math.floor(at / 26)]}lbert${"aeiou"[at % 5]} Hill, Unit ${at}`);
  const plain = Array.from({ length: 120 }, (_, at) => `Q${"bcdfghjklm"[at % 10]}a${"npqrstvwxz"[Math.floor(at / 10) % 10]}e${at >= 100 ? "ta" : "lo"} Moss`);
  for (const people of [names, plain]) {
    resetCoreTables();
    const ids = [];
    for (const name of people) ids.push((await create({ name, email: HOME })).id);
    const { total } = listContacts({});
    for (const [at, name] of people.entries()) expect(await create({ name, email: HOME }), name).toMatchObject({ id: ids[at], isExisting: true });
    expect(listContacts({}).total).toBe(total);
  }
}, 120_000);

it("with firstName and lastName anything can stand behind the comma", async () => {
  const { id } = createContact({ name: "Alice Hill", email: HOME });
  expect(await create({ name: "Alice Hill, Acme", firstName: "Alice", lastName: "Hill", email: HOME })).toMatchObject({ id, isExisting: true });
  expect(await create({ name: "Alice Hill, Acme", email: HOME })).toMatchObject({ isExisting: false });
});

describe("people at one company whose names have the same words", () => {
  const at = (name: string, more: Partial<Input> = {}): Input => ({ name, email: HOME, company: "Acme", ...more });
  it.each([
    ["with one address", HOME],
    ["with two addresses", "other@family.example"],
  ])("Nguyễn Anh Hà isn't Nguyễn Hà Anh, %s", async (_what, email) => {
    const first = await create(at("Nguyễn Hà Anh"));
    const second = await create(at("Nguyễn Anh Hà", { email }));
    expect(second).toMatchObject({ isExisting: false, possibleDuplicates: [{ id: first.id }] });
    expect(await create(at("Nguyễn Anh Hà", { email }))).toMatchObject({ id: second.id, isExisting: true });
    expect(await create(at("Hà Anh Nguyễn", { email: "third@family.example" }))).toMatchObject({ id: first.id, isExisting: true });
  });

  it("the address as the name, with the first and last name of the other one", async () => {
    const first = await create(at("Nguyễn Hà Anh"));
    const second = await create(at(HOME, { firstName: "Anh Hà", lastName: "Nguyễn" }));
    expect(second.id).not.toBe(first.id);
    expect(getContactById(first.id)).toMatchObject({ name: "Nguyễn Hà Anh" });
  });

  it.each([["Fan Linxi", "Linxi Fan"], ["Dr. Bob Robert Hill", "Bob Robert Hill"], ["Bob Robert Hill Jr.", "Bob Robert Hill"], ["Nguyen Ha Anh", "Hà Anh Nguyễn"], ["Đức Văn Nguyễn", "Nguyễn Văn Đức"]])("%s is still %s", async (one, other) => {
    const { id } = await create(at(one));
    expect(await create(at(other, { email: "other@family.example" }))).toMatchObject({ id, isExisting: true });
  });
});

describe("a call with the address as the name, and the name in firstName and lastName", () => {
  const inputFor = (firstName: string): Input => ({ name: HOME, firstName, lastName: "Hill", email: HOME, company: `${firstName} Ltd` });

  it("Alice and Bob stay two people, however often they come", async () => {
    const [alice, bob] = [await create(inputFor("Alice")), await create(inputFor("Bob"))];
    expect(bob).toMatchObject({ isExisting: false, emailAlreadyKnown: { reason: "other_name", contacts: [{ id: alice.id, name: "Alice Hill" }] } });
    for (const [one, given] of [[alice, "Alice"], [bob, "Bob"]] as const) {
      expect(await create(inputFor(given))).toMatchObject({ id: one.id, isExisting: true });
      expect(getContactById(one.id)).toMatchObject({ firstName: given, company: `${given} Ltd` });
    }
  });

  it("a contact without any name gets it, so the next person is somebody else", async () => {
    const { id } = createContact({ name: HOME, email: HOME });
    expect(await create(inputFor("Bob"))).toMatchObject({ id, isExisting: true });
    expect(getContactById(id)).toMatchObject({ name: "Bob Hill", firstName: "Bob", lastName: "Hill" });
    expect(await create(inputFor("Alice"))).toMatchObject({ isExisting: false });
  });

  it("Alice, next to a contact without any name, is found again by every call", async () => {
    const alice = contactAt("Alice Hill");
    const { id: nameless } = createContact({ name: HOME, email: HOME });
    const before = wholeState(nameless);
    for (const name of [HOME, "Unknown"]) {
      for (let call = 1; call <= 3; call++) {
        expect(await create({ ...inputFor("Alice"), name }), `${name}, call ${call}`).toMatchObject({ id: alice, isExisting: true });
        expect(wholeState(nameless)).toEqual(before);
        expect(allNames()).toEqual(["Alice Hill", HOME]);
      }
    }
  });

  it.each([HOME, "Unknown"])("Alice and Bob at one company stay two people, sent as %s", async (name) => {
    const company = "Hill Ltd";
    const alice = await create({ ...inputFor("Alice"), name, company });
    const before = wholeState(alice.id);
    for (let call = 1; call <= 3; call++) {
      const bob = await create({ ...inputFor("Bob"), name, company, headline: "Bob's headline" });
      expect(bob).toMatchObject({ name: "Bob Hill", isExisting: call > 1 });
      expect(bob.id).not.toBe(alice.id);
      expect(wholeState(alice.id)).toEqual(before);
    }
    expect(allNames()).toEqual(["Alice Hill", "Bob Hill"]);
  });
});

describe("the same call three times makes one contact at most", () => {
  const stored: Record<string, string[]> = {
    "nobody": [],
    "one with another name": ["Alice Hill"],
    "one that fits": ["Bob Hill"],
    "two that fit an initial": ["Bob Hill", "Brian Hill"],
    "two with the same name": ["Bob Hill", "Bob Hill"],
    "one named by the address": [HOME],
    "one named by the address and two people": [HOME, "Alice Hill", "Bob Hill"],
    "two named by the address": [HOME, HOME],
    "names without accents": ["Nguyễn Đức", "NGUYEN DUC"],
  };
  const inputs: Input[] = [
    { name: "Bob Hill" },
    { name: "B. Hill" },
    { name: "B. Hill", firstName: "Bob", lastName: "Hill" },
    { name: "Hill", firstName: "Bob", lastName: "Hill" },
    { name: "Hill", firstName: "Jane", lastName: "Hill" },
    { name: "Hill, Bob" },
    { name: " Bob  Hill " },
    { name: "Bob A. Hill Jr." },
    { name: "Nguyen Duc" },
    { name: HOME },
    { name: HOME.toUpperCase() },
    { name: "Unknown" },
    { name: "?" },
    { name: "王伟" },
  ];
  it.each(Object.entries(stored))("%s", async (_what, names) => {
    for (const input of inputs) {
      resetCoreTables();
      const ids = names.map((name) => createContact({ name, email: HOME }).id);
      const label = JSON.stringify(input);
      const first = await create({ ...input, email: HOME });
      const after = listContacts({}).total;
      expect(after - ids.length, label).toBe(first.isExisting ? 0 : 1);
      for (let call = 2; call <= 3; call++) {
        const again = await create({ ...input, email: HOME });
        expect({ id: again.id, isExisting: again.isExisting, total: listContacts({}).total }, label).toEqual({ id: first.id, isExisting: true, total: after });
        expect(again.emailAlreadyKnown).toBeUndefined();
      }
    }
  });
});

describe("what create_contact answers", () => {
  it("another name: a new contact, and who has the address", async () => {
    const alice = contactAt("Alice Hill");
    const result = await create({ name: "Bob Hill", email: HOME });
    expect(result).toMatchObject({
      isExisting: false,
      emailAlreadyKnown: { reason: "other_name", contacts: [{ id: alice, name: "Alice Hill", company: "Acme" }] },
    });
    expect(result.message).toContain(alice);
    expect(result.message).toContain("merge_contacts");
  });

  it("several fit: a new contact, and only those that fit are named", async () => {
    const [jane, john] = [contactAt("Jane Hill"), contactAt("John Hill")];
    contactAt("Alice Hill");
    const result = await create({ name: "J. Hill", email: HOME });
    expect(result.isExisting).toBe(false);
    expect(result.emailAlreadyKnown!.reason).toBe("several_fit");
    expect(result.emailAlreadyKnown!.contacts.map(({ id }) => id).sort()).toEqual([jane, john].sort());
  });

  it("names at most five contacts, and never another address or a phone number", async () => {
    for (const name of ["Alice", "Carl", "Dora", "Emma", "Fred", "Gina"]) contactAt(`${name} Hill`);
    expect((await create({ name: "Bob Hill", email: HOME })).emailAlreadyKnown!.contacts).toHaveLength(5);
    resetCoreTables();
    contactAt("Alice Hill");
    createContact({
      name: "private@example.com",
      phone: "+15551234567",
      channels: [{ channelType: "email", value: HOME }, { channelType: "email", value: "private@example.com" }],
    });
    contactAt("Carl Hill");
    const text = JSON.stringify(await create({ name: HOME, email: HOME }));
    expect(text).toContain("several_fit");
    expect(text).not.toContain("private@example.com");
    expect(text).not.toContain("5551234567");
  });

  it.each(["+1 555 123 4567", "Tel. 0912345678", "Carl <private@example.com>", "Carl private@example.com", "Carl (555) 123-4567", "٠٩١٢٣٤٥٦٧٨"])(
    "leaves out a name or company that holds an address or a phone number: %s",
    async (text) => {
      createContact({ name: text, email: HOME });
      createContact({ name: "Carl Hill", company: text, email: HOME });
      const result = await create({ name: "Bob Hill", email: HOME });
      expect(result.emailAlreadyKnown!.contacts.map(({ name, company }) => ({ name, company }))).toEqual(
        expect.arrayContaining([{ name: null, company: null }, { name: "Carl Hill", company: null }]),
      );
      expect(JSON.stringify(result)).not.toContain(text);
    },
  );

  it.each(["Jane Hill 3rd", "Jane @ Acme Corp", "Agent 47", "@janehill"])("keeps an ordinary name: %s", async (name) => {
    createContact({ name, email: HOME });
    expect((await create({ name: "Bob King", email: HOME })).emailAlreadyKnown!.contacts[0]!.name).toBe(name);
  });

  describe("a channel or job that can't be stored", () => {
    const website = { channelType: "website", value: "bob.example" };
    const job = { orgId: "nope", title: "Head of Tests", isCurrent: true };

    it.each<[string, Partial<Input>, string]>([
      ["channel type", { channels: [website, { channelType: "phone", value: "+15550001" }] }, "Invalid channel type: website"],
      ["organization", { employments: [job, { orgName: "Globex", isCurrent: true }] }, "Organization not found: nope"],
    ])("is left out and named when the address is known: %s", async (_what, extra, reason) => {
      contactAt("Alice Hill");
      const input = { name: "Bob Hill", email: HOME, ...extra };
      const result = await create(input);
      expect(result).toMatchObject({ isExisting: false, emailAlreadyKnown: { reason: "other_name" } });
      expect(result.message).toContain(`Left out, because it can't be stored: ${reason}.`);
      expect(getContactById(result.id)).toMatchObject(extra.channels ? { phone: "+15550001" } : { company: "Globex" });
      expect(await create(input)).toMatchObject({ id: result.id, isExisting: true });
    });

    it.each<[Partial<Input>, string]>([
      [{ channels: [website] }, "Invalid channel type: website"],
      [{ employments: [{ orgName: "Acme", isCurrent: true }, job] }, "Organization not found: nope"],
    ])("is left out too when only the order of the words says that it is somebody else: %j", async (extra, reason) => {
      const { id } = createContact({ name: "Nguyễn Hà Anh", company: "Acme" });
      const result = await create({ name: "Nguyễn Anh Hà", company: "Acme", ...extra });
      expect(result).toMatchObject({ isExisting: false, possibleDuplicates: [{ id }] });
      expect(result.message).toContain(`Left out, because it can't be stored: ${reason}.`);
    });

    it("the company is used when no job is left, and an id of another contact is ignored", async () => {
      const alice = contactAt("Alice Hill");
      const { id } = listContactChannels(alice)[0]!;
      const input = {
        name: "Bob Hill",
        company: "Globex",
        employments: [job],
        channels: [{ id, channelType: "email", value: HOME }],
      };
      const before = wholeState(alice);
      const result = await create(input);
      expect(getContactById(result.id)).toMatchObject({ company: "Globex", email: HOME });
      expect(await create(input)).toMatchObject({ id: result.id, isExisting: true });
      expect(wholeState(alice)).toEqual(before);
    });

    it.each<[Partial<Input>, string]>([
      [{ channels: [website] }, "Invalid channel type: website"],
      [{ employments: [job] }, "Organization not found: nope"],
    ])("is refused as before when nobody has the address: %j", async (extra, reason) => {
      await expect(create({ name: "Bob Hill", email: HOME, ...extra })).rejects.toThrow(reason);
      expect(listContacts({}).total).toBe(0);
    });
  });

  it("a platform actor with the address is no person to reuse", async () => {
    const actor = createContact({ name: "Bob Hill", email: HOME, metadata: JSON.stringify({ platformActor: 1 }) }).id;
    contactAt("Alice Hill");
    const first = await create({ name: "Hill, Bob", email: HOME });
    expect(first).toMatchObject({ isExisting: false });
    expect(first.id).not.toBe(actor);
    expect(JSON.stringify(first.emailAlreadyKnown)).not.toContain(actor);
    expect(await create({ name: "Hill, Bob", email: HOME })).toMatchObject({ id: first.id, isExisting: true });
  });

  it("no address, an unknown address or a fitting name: no such field", async () => {
    contactAt("Alice Hill");
    for (const input of [{ name: "Bob Hill" }, { name: "Carl Hill", email: "carl@example.com" }, { name: "Alice M. Hill", email: HOME }]) {
      expect(await create(input)).not.toHaveProperty("emailAlreadyKnown");
    }
  });

  it("the name at the same company still finds the contact when the address belongs to somebody else", async () => {
    const alice = contactAt("Alice Hill");
    const before = wholeState(alice);
    const bob = createContact({ name: "Bob Hill", company: "Globex" }).id;
    expect(await create({ name: "Bob Hill", email: HOME, company: "Globex", headline: "Bob's" })).toMatchObject({ id: bob, isExisting: true });
    expect(wholeState(alice)).toEqual(before);
  });

  it("a platform account still says who it is, whatever the name", async () => {
    const alice = contactAt("Alice Hill");
    createIdentity({ contactId: alice, platform: "x", platformUserId: "hillfamily", platformHandle: "hillfamily" });
    expect(await create({ name: "Bob Hill", email: HOME, platform: "x", platformHandle: "hillfamily" })).toMatchObject({ id: alice, isExisting: true });
    expect(getContactById(alice)!.name).toBe("Alice Hill");
  });

  const byAccount: Partial<Input>[] = [{ platform: "x", platformHandle: "alice" }, { channels: [{ channelType: "x", value: "alice" }] }];
  it.each([["Hill", 0], ["A. Hill", 1]])("a contact found by its platform account gets the full name for %s with an address it has, so the next person is somebody else (%i)", async (stored, how) => {
    const { id } = createContact({ name: stored, email: HOME });
    createIdentity({ contactId: id, platform: "x", platformUserId: "alice", platformHandle: "alice" });
    createContact({ name: "Eve Moss", email: "eve@example.com" });
    for (const other of [undefined, "other@example.com", "eve@example.com"]) {
      expect(await create({ name: "Alice Hill", email: other, ...byAccount[how] })).toMatchObject({ id, isExisting: true, name: stored });
    }
    expect(await create({ name: "Bob King", email: HOME, ...byAccount[how] })).toMatchObject({ id, name: stored });
    const byChannels = { channels: [...(byAccount[1]!.channels ?? []), { channelType: "email", value: HOME }] };
    const named = how === 0 ? { ...byAccount[0], email: ` ${HOME.toUpperCase()} ` } : byChannels;
    expect(await create({ name: "Alice Hill", ...named })).toMatchObject({ id, isExisting: true, name: "Alice Hill" });
    expect(await create({ name: "Anna Hill", email: HOME })).toMatchObject({ isExisting: false });
    expect(getContactById(id)).toMatchObject({ name: "Alice Hill", firstName: "Alice", lastName: "Hill" });
  });

  it("naming a private address of a contact found by its platform account completes no name, and is answered like an unknown address", async () => {
    const { id } = createContact({ name: "Hill" });
    createIdentity({ contactId: id, platform: "x", platformUserId: "alice", platformHandle: "alice" });
    createContactChannel({ contactId: id, channelType: "email", value: HOME, scope: "local_only", source: "test" });
    const [known, unknown] = [await create({ name: "Alice Hill", email: HOME, ...byAccount[0] }), await create({ name: "Alice Hill", email: "other@example.com", ...byAccount[0] })];
    expect(known).toEqual(unknown);
    expect(known).toMatchObject({ id, isExisting: true, name: "Hill", email: null });
  });

  it.each([0, 1])("a short name stays when somebody else at the address has the full one, so the two can be told apart (%i)", async (how) => {
    const { id } = createContact({ name: "Hill", email: HOME });
    createIdentity({ contactId: id, platform: "x", platformUserId: "alice", platformHandle: "alice" });
    const alice = createContact({ name: "Alice Hill", email: HOME }).id;
    expect(await create({ name: "Alice Hill", email: HOME, ...(how === 0 ? byAccount[0] : { platform: "x", platformUserId: "alice" }) })).toMatchObject({ id, isExisting: true, name: "Hill" });
    expect(await create({ name: "Alice Hill", email: HOME })).toMatchObject({ id: alice, isExisting: true });
    // Another first name is nobody's there.
    expect(await create({ name: "Anna Hill", email: HOME, ...byAccount[0] })).toMatchObject({ id, name: "Anna Hill" });
  });

  it.each<[string, { platformUserId: string; platformHandle: string }]>([
    ["its ID", { platformUserId: HOME, platformHandle: HOME }],
    ["an ID with the contact behind it", { platformUserId: `${HOME}#other`, platformHandle: HOME }],
    ["the handle beside an ID of its own", { platformUserId: "takeout:alice", platformHandle: HOME }],
  ])("a short name stays when somebody else has the address only as %s of a gmail account, and the full name", async (_what, account) => {
    const { id } = createContact({ name: "Hill", email: HOME });
    createIdentity({ contactId: id, platform: "x", platformUserId: "alice", platformHandle: "alice" });
    const alice = createContact({ name: "Alice Hill" }).id;
    createIdentity({ contactId: alice, platform: "gmail", ...account });
    for (const email of [HOME, ` ${HOME.toUpperCase()} `]) {
      expect(await create({ name: "Alice Hill", email, ...byAccount[0] })).toMatchObject({ id, isExisting: true, name: "Hill" });
    }
    expect(await create({ name: "Alice Hill", email: HOME })).toMatchObject({ id: alice, isExisting: true });
    // Somebody archived, or with another first name, takes no name.
    archiveContact(alice, "test");
    expect(await create({ name: "Alice Hill", email: HOME, ...byAccount[0] })).toMatchObject({ id, name: "Alice Hill" });
  });

  it("a short name is completed when somebody else has the address only as a private one, so the answer says nothing about it", async () => {
    const { id } = createContact({ name: "Hill", email: HOME });
    createIdentity({ contactId: id, platform: "x", platformUserId: "alice", platformHandle: "alice" });
    createContactChannel({ contactId: createContact({ name: "Alice Hill" }).id, channelType: "email", value: HOME, scope: "local_only", source: "test" });
    expect(await create({ name: "Alice Hill", email: HOME, ...byAccount[0] })).toMatchObject({ id, isExisting: true, name: "Alice Hill" });
  });

  it("a short name is completed when the gmail account with the address is the contact's own, or of somebody with another name", async () => {
    const { id } = createContact({ name: "Hill", email: HOME });
    createIdentity({ contactId: id, platform: "x", platformUserId: "alice", platformHandle: "alice" });
    createIdentity({ contactId: id, platform: "gmail", platformUserId: HOME, platformHandle: HOME });
    const bob = createContact({ name: "Bob Hill" }).id;
    createIdentity({ contactId: bob, platform: "gmail", platformUserId: "takeout:bob", platformHandle: HOME });
    expect(await create({ name: "Alice Hill", email: HOME, ...byAccount[0] })).toMatchObject({ id, isExisting: true, name: "Alice Hill" });
  });

  it("a short name is completed with the full one that the contact itself has as an alias", async () => {
    const { id } = createContact({ name: "Hill", email: HOME, aliases: JSON.stringify(["Alice Hill"]) });
    createIdentity({ contactId: id, platform: "x", platformUserId: "alice", platformHandle: "alice" });
    expect(await create({ name: "Alice Hill", email: HOME, ...byAccount[0] })).toMatchObject({ id, isExisting: true, name: "Alice Hill" });
  });

  it("a contact without a name gets it by its platform account too, so the next person is somebody else", async () => {
    const { id } = createContact({ name: HOME, email: HOME });
    createIdentity({ contactId: id, platform: "x", platformUserId: "alice", platformHandle: "alice" });
    expect(await create({ name: "Alice Hill", platform: "x", platformHandle: "alice" })).toMatchObject({ id, name: "Alice Hill" });
    expect(await create({ name: "Bob Hill", email: HOME })).toMatchObject({ isExisting: false });
  });

  it("the name of somebody who was merged still finds the contact", async () => {
    const [robert, bob] = [contactAt("Robert Hill"), contactAt("Bob Hill")];
    mergeContacts({ primaryContactId: robert, secondaryContactIds: [bob] });
    expect(await create({ name: "Bob Hill", email: HOME })).toMatchObject({ id: robert, isExisting: true });
  });
});

it("POST /api/contacts always adds a contact, as before", async () => {
  const alice = contactAt("Alice Hill");
  const before = wholeState(alice);
  for (const name of ["Bob Hill", "Alice Hill"]) {
    const response = await createViaContacts(
      new NextRequest("http://localhost/api/contacts", { method: "POST", body: JSON.stringify({ ...person("x"), name, email: HOME, company: "Newco" }) }),
    );
    expect(response.status).toBe(201);
  }
  expect(wholeState(alice)).toEqual(before);
  expect(allNames()).toEqual(["Alice Hill", "Alice Hill", "Bob Hill"]);
});
