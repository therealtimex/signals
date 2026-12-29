import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it } from "vitest";
import { POST as createViaContacts } from "@/app/api/contacts/route";
import { handleCreateContact, handleUpsertContactIdentity } from "@/lib/agent-tools/handlers";
import { createContactIdentities } from "@/lib/contact-identities-api";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { createContact, getContactById, listContacts, updateContact } from "@/lib/db/queries/contacts";
import { listIdentitiesByContact } from "@/lib/db/queries/identities";
import { createOrgIdentity } from "@/lib/db/queries/org-identities";
import { createOrg } from "@/lib/db/queries/orgs";
import { resetCoreTables } from "@/test/db";
import { allNames, contactAt, HOME, wholeState } from "@/test/shared-address";

type Input = Parameters<typeof handleCreateContact>[0];
type Result = { id: string; isExisting: boolean; message: string; emailAlreadyKnown?: { reason: string; contacts: object[] } };
const create = async (name: string, more: Partial<Input> = {}) => (await handleCreateContact({ name, ...more })) as Result;
const gmail = (more: Partial<Input>): Partial<Input> => ({ platform: "gmail", ...more });
const accounts = (id: string) => listIdentitiesByContact(id).map((one) => [one.platformUserId, one.platformHandle]);
const DETAILS = {
  company: "Globex", title: "Engineer", headline: "Bolts", bio: "About Bob", location: "Oslo", website: "https://bob.example.com", notes: "Bob's note",
  platformUrl: "https://bob.example.com/p", avatarUrl: "https://bob.example.com/b.png",
};

beforeEach(resetCoreTables);

const SHARED: [string, string, Partial<Input>][] = [
  ["the address as the handle", HOME, gmail({ platformHandle: HOME })],
  ["the address as the ID", HOME, gmail({ platformUserId: HOME })],
  ["the address as both, and as email", HOME, gmail({ platformUserId: HOME, platformHandle: HOME, email: HOME })],
  ["a handle that is no address", "hillfamily", gmail({ platformHandle: "hillfamily" })],
  ["the same handle and ID", "hillfamily", gmail({ platformUserId: "hillfamily", platformHandle: "@hillfamily" })],
];

describe.each(SHARED)("a gmail account named by %s", (_what, value, account) => {
  it("another name is another person, who is found again", async () => {
    const alice = await create("Alice Hill", account);
    expect(accounts(alice.id)[0]![0]).toBe(value);
    const before = wholeState(alice.id);
    const bob = await create("Bob Hill", { ...account, ...DETAILS });
    expect(bob).toMatchObject({ isExisting: false, emailAlreadyKnown: { reason: "other_name" } });
    expect(bob.emailAlreadyKnown!.contacts).toEqual([{ id: alice.id, name: "Alice Hill", company: null }]);
    expect(bob.message).toContain(value === HOME ? "The email address already belongs" : 'The "gmail" handle already belongs');
    expect(bob.message).toContain(`${value}#${bob.id}`);
    expect(accounts(bob.id)).toEqual([[`${value}#${bob.id}`, account.platformHandle ?? value]]);
    for (let call = 2; call <= 3; call++) expect(await create("Bob Hill", { ...account, ...DETAILS })).toMatchObject({ id: bob.id, isExisting: true });
    expect(accounts(bob.id)).toHaveLength(1);
    expect(wholeState(alice.id)).toEqual(before);
    expect(allNames()).toEqual(["Alice Hill", "Bob Hill"]);
  });

  it("a name that fits is the same person", async () => {
    const { id } = await create("Alice Hill", account);
    for (const name of ["Alice Hill", "Hill, Alice", "ALICE HILL", "A. Hill", "Dr. Alice Hill"]) {
      const again = await create(name, account);
      expect(again, name).toMatchObject({ id, isExisting: true });
      expect(again).not.toHaveProperty("emailAlreadyKnown");
    }
    expect(accounts(id)).toHaveLength(1);
  });

  it("Hill becomes Alice Hill, so Bob is somebody else then", async () => {
    const { id } = await create("Hill", account);
    expect(await create("Alice Hill", account)).toMatchObject({ id, isExisting: true });
    expect(await create("Bob Hill", account)).toMatchObject({ isExisting: false });
    expect(allNames()).toEqual(["Alice Hill", "Bob Hill"]);
  });
});

it("a handle is the same with and without @", async () => {
  const { id } = await create("Alice Hill", gmail({ platformHandle: "@hillfamily" }));
  expect(await create("Alice Hill", gmail({ platformHandle: "hillfamily" }))).toMatchObject({ id, isExisting: true });
});

it.each<[string, Partial<Input>, Partial<Input>]>([
  ["Google's ID", { platformUserId: "c123", platformHandle: HOME }, { platformUserId: "c123" }],
  ["Google's ID as the handle", { platformUserId: "c123" }, { platformHandle: "c123" }],
  ["Google's ID as both", { platformUserId: "c123" }, { platformUserId: "c123", platformHandle: "c123" }],
  ["the ID of an imported card", { platformUserId: `takeout:${HOME}` }, { platformUserId: `takeout:${HOME}` }],
  ["any other ID", { platformUserId: "hill" }, { platformUserId: "hill", platformHandle: "other@family.example" }],
])("%s is an account: the same contact, whatever the name", async (_what, first, second) => {
  const { id } = await create("Alice Hill", gmail(first));
  expect(await create("Bob Hill", gmail(second))).toMatchObject({ id, isExisting: true, name: "Alice Hill" });
});

it("an ID of their own next to a known address: the name decides, and the answer says that the address is known", async () => {
  const alice = await create("Alice Hill", gmail({ platformUserId: "c101", platformHandle: HOME, email: HOME }));
  const bob = await create("Bob Hill", gmail({ platformUserId: "c102", platformHandle: HOME }));
  expect(bob).toMatchObject({ isExisting: false, emailAlreadyKnown: { reason: "other_name", contacts: [{ id: alice.id }] } });
  expect(accounts(bob.id)).toEqual([["c102", HOME]]);
  expect(bob.message).not.toContain("#");
});

it("an address that somebody only has as the handle, next to an ID, is known too", async () => {
  const alice = await create("Alice Hill", gmail({ platformUserId: "c101", platformHandle: HOME }));
  const other = { isExisting: false, emailAlreadyKnown: { reason: "other_name", contacts: [{ id: alice.id }] } };
  const bob = await create("Bob Hill", gmail({ platformUserId: "c102", platformHandle: HOME }));
  expect(bob).toMatchObject(other);
  expect(bob.message).toContain("The email address already belongs");
  for (const call of [gmail({ platformHandle: HOME }), gmail({ platformUserId: HOME }), { email: HOME }]) {
    for (const name of ["Alice Hill", "A. Hill"]) expect(await create(name, call)).toMatchObject({ id: alice.id, isExisting: true });
    expect(await create("Bob Hill", call)).toMatchObject({ id: bob.id, isExisting: true });
  }
  expect([accounts(alice.id), accounts(bob.id)]).toEqual([[["c101", HOME]], [["c102", HOME]]]);
  expect(await create("Carl Hill", { email: HOME })).toMatchObject({ isExisting: false, emailAlreadyKnown: { reason: "other_name" } });
  const { id } = await create("Dora Hill", gmail({ platformHandle: HOME }));
  expect(accounts(id)).toEqual([[HOME, HOME]]);
});

it("an address is known by email and by gmail account alike", async () => {
  const alice = contactAt("Alice Hill");
  expect(await create("Alice Hill", gmail({ platformHandle: HOME }))).toMatchObject({ id: alice, isExisting: true });
  expect(await create("Bob Hill", gmail({ platformHandle: HOME }))).toMatchObject({ isExisting: false, emailAlreadyKnown: { contacts: [{ id: alice }] } });
  const { id } = await create("Carl Moss", gmail({ platformHandle: "moss@family.example" }));
  expect(await create("Carl Moss", { email: "moss@family.example" })).toMatchObject({ id, isExisting: true });
  expect(await create("Dora Moss", { email: "moss@family.example" })).toMatchObject({ isExisting: false, emailAlreadyKnown: { contacts: [{ id }] } });
});

it("a call with only email isn't refused because an archived contact or a company has the address as an account", async () => {
  const { id } = await create("Alice Hill", gmail({ platformHandle: HOME }));
  updateContact(id, { metadata: JSON.stringify({ archived: 1 }) });
  createOrgIdentity({ orgId: createOrg({ name: "Moss Ltd" }).id, platform: "gmail", platformUserId: "moss@family.example" });
  for (const [name, email] of [["Alice Hill", HOME], ["Carl Moss", "moss@family.example"]] as const) {
    const result = await create(name, { email });
    expect(result).toMatchObject({ isExisting: false });
    expect(result).not.toHaveProperty("emailAlreadyKnown");
    expect(result.id).not.toBe(id);
  }
});

it.each<[string, Partial<Input>]>([
  ["another email address", { email: "bob@work.example" }],
  ["the name and the company", { company: "Globex" }],
])("somebody found by %s gets the account of the shared address too", async (_what, more) => {
  const alice = await create("Alice Hill", gmail({ platformHandle: HOME }));
  const bob = createContact({ name: "Bob Hill", ...more }).id;
  expect(await create("Bob Hill", gmail({ platformHandle: HOME, ...more }))).toMatchObject({ id: bob, isExisting: true });
  expect(accounts(bob)).toEqual([[`${HOME}#${bob}`, HOME]]);
  expect(accounts(alice.id)).toEqual([[HOME, HOME]]);
});

it("the name of somebody who was merged still finds the contact, and adds no account", async () => {
  await create("Alice Hill", gmail({ platformHandle: HOME }));
  const bob = await create("Bob Hill", gmail({ platformHandle: HOME }));
  const robert = createContact({ name: "Robert Hill" }).id;
  mergeContacts({ primaryContactId: robert, secondaryContactIds: [bob.id] });
  expect(await create("Bob Hill", gmail({ platformHandle: HOME }))).toMatchObject({ id: robert, isExisting: true });
  expect(accounts(robert)).toHaveLength(1);
});

it("a call by the address changes nothing in an account with an ID of its own", async () => {
  const details = (one: string) => ({ platformUrl: `https://${one}.example.com/p`, avatarUrl: `https://${one}.example.com/a.png` });
  const { id } = await create("Alice Hill", gmail({ platformUserId: "c101", platformHandle: HOME, ...details("alice") }));
  const before = listIdentitiesByContact(id);
  expect(before).toMatchObject([{ platformUserId: "c101", platformHandle: HOME, ...details("alice") }]);
  for (const platformHandle of ["someone", "someone", "other@family.example", HOME]) {
    expect(await create("Alice Hill", gmail({ platformUserId: HOME, platformHandle, ...details("other") }))).toMatchObject({ id, isExisting: true });
    expect(listIdentitiesByContact(id)).toEqual(before);
  }
  expect(allNames()).toEqual(["Alice Hill"]);
});

it("a handle that is no address, next to an ID, gets an account of its own, so that it is found alone too", async () => {
  const { id } = await create("Alice Hill", gmail({ platformUserId: "c101", platformHandle: "hillfamily", company: "Globex" }));
  for (const more of [{ company: "Globex" }, {}]) {
    expect(await create("Alice Hill", gmail({ platformHandle: "hillfamily", ...more }))).toMatchObject({ id, isExisting: true });
    expect(accounts(id).sort()).toEqual([["c101", "hillfamily"], ["hillfamily", "hillfamily"]]);
  }
  expect(allNames()).toEqual(["Alice Hill"]);
});

it("a call by the address still updates the account that has the address as its ID", async () => {
  for (const name of ["Alice Hill", "Bob Hill"]) {
    const { id } = await create(name, gmail({ platformHandle: HOME }));
    const platformUrl = `https://${name.split(" ")[0]!.toLowerCase()}.example.com/p`;
    expect(await create(name, gmail({ platformHandle: HOME, platformUrl }))).toMatchObject({ id, isExisting: true });
    expect(listIdentitiesByContact(id)).toMatchObject([{ platformHandle: HOME, platformUrl }]);
  }
});

it("the account of an archived contact is refused as before", async () => {
  const { id } = await create("Alice Hill", gmail({ platformHandle: HOME }));
  updateContact(id, { metadata: JSON.stringify({ archived: 1 }) });
  await expect(create("Bob Hill", gmail({ platformHandle: HOME }))).rejects.toThrow("already claimed");
});

it("whoever is in use with the address is found when an archived contact or a company has the account", async () => {
  const [alice, bob] = [await create("Alice Hill", gmail({ platformHandle: HOME })), await create("Bob Hill", gmail({ platformHandle: HOME }))];
  const carl = contactAt("Carl Hill");
  updateContact(alice.id, { metadata: JSON.stringify({ archived: 1 }) });
  const before = wholeState(alice.id);
  for (const [name, id] of [["Bob Hill", bob.id], ["Carl Hill", carl]] as const) {
    expect(await create(name, gmail({ platformHandle: HOME }))).toMatchObject({ id, isExisting: true });
    expect(accounts(id)).toEqual([[`${HOME}#${id}`, HOME]]);
  }
  expect(wholeState(alice.id)).toEqual(before);
  createOrgIdentity({ orgId: createOrg({ name: "Moss Ltd" }).id, platform: "gmail", platformUserId: "moss@family.example" });
  const dora = contactAt("Dora Moss", "Acme", "moss@family.example");
  await expect(create("Dora Moss", gmail({ platformHandle: "moss@family.example" }))).rejects.toThrow("already claimed");
  expect(accounts(dora)).toEqual([]);
});

it("a handle that is accepted for the first person is accepted for the second", async () => {
  for (const name of ["Alice Hill", "Bob Hill", "Bob Hill"]) await create(name, gmail({ platformHandle: "facebook.com" }));
  expect(allNames()).toEqual(["Alice Hill", "Bob Hill"]);
});

it("a channel that can't be stored doesn't refuse the call when somebody has the account, also when that is no person", async () => {
  const channels = [{ channelType: "website", value: "bob.example" }];
  await expect(create("Bob Hill", gmail({ platformHandle: HOME, channels }))).rejects.toThrow("Invalid channel type");
  const { id } = await create("Alice Hill", gmail({ platformHandle: HOME }));
  for (const metadata of [{ platformActor: 1 }, {}] as { platformActor?: number }[]) {
    updateContact(id, { metadata: JSON.stringify(metadata) });
    const bob = await create(`Bob ${metadata.platformActor ? "Moss" : "King"}`, gmail({ platformHandle: HOME, channels }));
    expect(bob.isExisting).toBe(false);
    expect(bob.message).toContain("Left out, because it can't be stored: Invalid channel type: website.");
    expect(JSON.stringify(bob.emailAlreadyKnown ?? "").includes(id)).toBe(!metadata.platformActor);
  }
});

describe('a channel of the type "gmail"', () => {
  const channels = [{ channelType: "gmail", value: HOME }];

  it("another name is another person, with the address as email", async () => {
    const alice = await create("Alice Hill", gmail({ platformHandle: HOME }));
    const before = wholeState(alice.id);
    for (const email of [undefined, HOME]) {
      const bob = await create("Bob Hill", { channels: [...channels, { channelType: "email", value: HOME }], email, ...DETAILS });
      expect(getContactById(bob.id)).toMatchObject({ name: "Bob Hill", email: HOME, channelCount: 1 });
    }
    expect(await create("Bob Hill", { channels })).toMatchObject({ isExisting: true, name: "Bob Hill" });
    expect(await create("Carl Hill", { channels })).toMatchObject({ isExisting: false, email: HOME, emailAlreadyKnown: { reason: "other_name" } });
    expect(await create("Carl Hill", { channels })).toMatchObject({ isExisting: true });
    expect(wholeState(alice.id)).toEqual(before);
    expect(allNames()).toEqual(["Alice Hill", "Bob Hill", "Carl Hill"]);
  });

  it("an address that nobody has is stored as email", async () => {
    expect(await create("Alice Hill", { channels })).toMatchObject({ isExisting: false, email: HOME });
    await expect(create("Bob Hill", { channels: [{ channelType: "gmail", value: "c123" }] })).rejects.toThrow("Invalid channel type");
  });

  it("a handle goes by the name, and Google's ID doesn't", async () => {
    const handle = (value: string) => ({ channels: [{ channelType: "gmail", value }] });
    const alice = await create("Alice Hill", gmail({ platformHandle: "hillfamily" }));
    const before = wholeState(alice.id);
    const bob = await create("Bob Moss", { ...handle("@hillfamily"), ...DETAILS });
    expect(bob).toMatchObject({ isExisting: false, emailAlreadyKnown: { reason: "other_name", contacts: [{ id: alice.id }] } });
    expect(bob.message).toContain('The "gmail" handle already belongs');
    expect(await create("Bob Moss", handle("hillfamily"))).toMatchObject({ id: bob.id, isExisting: true });
    expect(accounts(bob.id)).toEqual([[`hillfamily#${bob.id}`, "hillfamily"]]);
    expect(await create("A. Hill", handle("hillfamily"))).toMatchObject({ id: alice.id, isExisting: true });
    expect(wholeState(alice.id)).toEqual(before);
    const { id } = await create("Carl Hill", gmail({ platformUserId: "c123" }));
    expect(await create("Dora Hill", handle("c123"))).toMatchObject({ id, isExisting: true });
  });

  it.each(["x", "gmail"] as const)("a handle is stored, once, when the call names platform %s and no account", async (platform) => {
    await create("Alice Hill", gmail({ platformHandle: "hillfamily" }));
    const call = { platform, channels: [{ channelType: "gmail", value: "hillfamily" }] };
    const { id } = await create("Bob Hill", call);
    expect(await create("Bob Hill", call)).toMatchObject({ id, isExisting: true });
    expect(accounts(id)).toEqual([[`hillfamily#${id}`, "hillfamily"]]);
    expect(allNames()).toEqual(["Alice Hill", "Bob Hill"]);
  });

  it("a handle that only a company has is refused as before", async () => {
    createOrgIdentity({ orgId: createOrg({ name: "Moss Ltd" }).id, platform: "gmail", platformUserId: "mossltd" });
    await expect(create("Bob Hill", { channels: [{ channelType: "gmail", value: "mossltd" }] })).rejects.toThrow("Invalid channel type");
    expect(allNames()).toEqual([]);
  });

  it("a handle that is known doesn't refuse the call, whatever it is and whoever has it", async () => {
    const handle = (value: string) => ({ channels: [{ channelType: "gmail", value }] });
    await create("Alice Hill", gmail({ platformHandle: "hi", allowUnusualHandle: true, email: HOME }));
    createContactIdentities(createContact({ name: "Eve Moss" }).id, [{ platform: "gmail", platformUserId: "linkedin.com/in/eve" }]);
    createOrgIdentity({ orgId: createOrg({ name: "Moss Ltd" }).id, platform: "gmail", platformUserId: "mossltd" });
    const bob = await create("Bob Hill", { ...handle("hi"), platformUrl: "https://www.linkedin.com/in/bob" });
    expect(accounts(bob.id)).toEqual([[`hi#${bob.id}`, "hi"]]);
    for (const [name, value] of [["Carl Hill", "mossltd"], ["Dora Hill", "linkedin.com/in/eve"]] as const) {
      const one = await create(name, { ...handle(value), email: HOME });
      expect(one.message).toContain("Left out, because it can't be stored: Invalid channel type: gmail");
      expect(accounts(one.id)).toEqual([]);
    }
  });

  it("the same person is found, also next to another email address", async () => {
    const { id } = await create("Alice Hill", gmail({ platformHandle: HOME }));
    expect(await create("Alice Hill", { channels, email: "alice@work.example" })).toMatchObject({ id, isExisting: true });
  });
});

it("upsert_contact_identity gives a second contact an account with the same address, once", async () => {
  const [alice, bob] = [contactAt("Alice Hill"), contactAt("Bob Hill")];
  for (const contactId of [alice, bob, bob]) await handleUpsertContactIdentity({ contactId, platform: "gmail", platformUserId: HOME });
  expect([accounts(alice), accounts(bob)]).toEqual([[[HOME, null]], [[`${HOME}#${bob}`, HOME]]]);
  await handleUpsertContactIdentity({ contactId: bob, platform: "gmail", platformUserId: HOME, platformHandle: "bob" });
  await handleUpsertContactIdentity({ contactId: bob, platform: "gmail", platformUserId: HOME });
  expect(accounts(bob)).toEqual([[`${HOME}#${bob}`, "bob"]]);
  for (const [platform, platformUserId] of [["gmail", "c123"], ["x", "hill"]] as const) {
    await handleUpsertContactIdentity({ contactId: alice, platform, platformUserId });
    await expect(handleUpsertContactIdentity({ contactId: bob, platform, platformUserId })).rejects.toThrow("already claimed");
  }
});

it("POST /api/contacts adds a second contact with the same address", async () => {
  for (const [name, status, platformUserId] of [["Alice Hill", 201, HOME], ["Bob Hill", 201, HOME], ["Carl Moss", 201, "c123"], ["Dora Moss", 409, "c123"]] as const) {
    const body = JSON.stringify({ name, identity: { platform: "gmail", platformUserId } });
    expect((await createViaContacts(new NextRequest("http://localhost/api/contacts", { method: "POST", body }))).status, name).toBe(status);
  }
  expect(allNames()).toEqual(["Alice Hill", "Bob Hill", "Carl Moss"]);
  const bob = listContacts({ search: "Bob" }).data[0]!.id;
  expect(accounts(bob)).toEqual([[`${HOME}#${bob}`, HOME]]);
});
