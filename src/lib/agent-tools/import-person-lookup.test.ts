import { beforeEach, describe, expect, it } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { createContact, updateContact } from "@/lib/db/queries/contacts";
import { createIdentity, listIdentitiesByContact } from "@/lib/db/queries/identities";
import { createOrgIdentity } from "@/lib/db/queries/org-identities";
import { createOrg } from "@/lib/db/queries/orgs";
import { sharedAccountId } from "@/lib/platforms/gmail/find-known-contact";
import { resetCoreTables } from "@/test/db";
import { allNames, HOME, wholeState } from "@/test/shared-address";

type Person = { isAccount: boolean; found: string; contactIds: string[] };
type Answer = { claimed?: boolean; claimant?: { contactId?: string }; total?: number; person?: Person; isExisting?: boolean; id: string; emailAlreadyKnown?: { reason: string } };
const call = (tool: string, input: object) => invokeAgentTool(tool, input) as Promise<Answer>;

/** How a row names the address: what the import looks up, what `create_contact` gets, and how a contact has it. */
const WAYS = {
  email: {
    lookup: (person: object) => call("query_contacts", { email: HOME, pageSize: 20, person }),
    create: (name: string) => call("create_contact", { name, channels: [{ channelType: "email", value: HOME, isPrimary: true }] }),
    add: (name: string) => createContact({ name, email: HOME }).id,
  },
  "a gmail address": gmailWay(HOME),
  "a gmail handle": gmailWay("hillfamily"),
};
function gmailWay(platformHandle: string) {
  return {
    lookup: (person: object) => call("resolve_platform_claim", { platform: "gmail", platformUserId: platformHandle, person: { platformHandle, ...person } }),
    create: (name: string) => call("create_contact", { name, platform: "gmail", platformHandle }),
    add: (name: string) => {
      const { id } = createContact({ name });
      createIdentity({ contactId: id, platform: "gmail", platformUserId: sharedAccountId(platformHandle, id), platformHandle });
      return id;
    },
  };
}
const FAMILIES = [["Alice Hill"], ["Hill"], ["Alice Hill", "Bob Hill"], ["Robert Hill Jr.", "Robert Hill Sr."], ["Nguyễn Văn Đức", "Alice Hill"], [HOME]];
const NAMES = ["Alice Hill", "Hill, Alice", "A. Hill", "Bob Hill", "Hill", "Robert Hill", "Robert Hill Jr.", "Đức Nguyễn Văn", "Carl Moss", HOME];

beforeEach(resetCoreTables);

describe.each(Object.entries(WAYS))("a row with %s", (_way, { lookup, create, add }) => {
  it.each(FAMILIES.flatMap((family) => NAMES.map((name) => [name, family] as const)))("%s, known: %j: the answer names whom create_contact finds", async (name, family) => {
    const planned = family.map((one, index) => ({ id: `row:${index + 1}`, name: one }));
    const { person: preview } = await lookup({ name, planned });
    const ids = family.map(add);
    const before = ids.map(wholeState);
    const { person } = await lookup({ name });
    expect([ids.map(wholeState), allNames()]).toEqual([before, [...family].sort()]);
    expect(person!.isAccount).toBe(false);
    expect({ ...preview, contactIds: preview!.contactIds.map((id) => ids[Number(id.slice(4)) - 1]).sort() }).toEqual({ ...person, contactIds: [...person!.contactIds].sort() });
    const { person: known } = await lookup({ name, planned: ids.map((id) => ({ id })) });
    expect(known).toEqual(person);

    const made = await create(name);
    expect(made.isExisting === true).toBe(person!.found === "contact");
    if (person!.found === "contact") expect(person!.contactIds).toEqual([made.id]);
    expect(person!.found === "several").toBe(made.emailAlreadyKnown?.reason === "several_fit");
    expect(person!.contactIds.length > 1).toBe(person!.found === "several");
    expect(person!.contactIds.length === 0).toBe(person!.found === "none");
  });

  it("a preview counts a contact that will get the address, unless it is archived", async () => {
    const { id } = createContact({ name: "Alice Hill" });
    expect((await lookup({ name: "Alice Hill" })).person).toMatchObject({ found: "none" });
    expect((await lookup({ name: "Alice Hill", planned: [{ id }] })).person).toMatchObject({ found: "contact", contactIds: [id] });
    expect((await lookup({ name: "Bob Hill", planned: [{ id }] })).person).toMatchObject({ found: "none" });
    updateContact(id, { metadata: JSON.stringify({ archived: 1 }) });
    expect((await lookup({ name: "Alice Hill", planned: [{ id }] })).person).toMatchObject({ found: "none" });
  });

  it("a person that can't be read is left out of the answer, and the call goes through", async () => {
    add("Alice Hill");
    for (const person of [null, "Alice", 7, [], {}, { name: "" }, { name: "  " }, { name: 7 }, { name: "Alice Hill", planned: "x" }, { name: "Alice Hill", planned: [{}] }]) {
      const sent = _way === "email"
        ? call("query_contacts", { email: HOME, person })
        : call("resolve_platform_claim", { platform: "gmail", platformUserId: HOME, person });
      expect(await sent, JSON.stringify(person)).not.toHaveProperty("person");
    }
  });
});

it("whoever has the address only as a private one counts only with includeLocalOnly", async () => {
  const home = { channelType: "email" as const, value: HOME };
  const alice = createContact({ name: "Alice Hill", channels: [{ ...home, scope: "local_only" }] }).id;
  const ask = async (name: string) => [
    (await call("query_contacts", { email: HOME, person: { name } })).person!.contactIds,
    (await call("resolve_platform_claim", { platform: "gmail", platformUserId: HOME, person: { name } })).person!.contactIds,
    (await call("query_contacts", { email: HOME, person: { name }, includeLocalOnly: true })).person!.contactIds.sort(),
  ];
  for (const name of ["Unknown", HOME, "Alice Hill"]) expect(await ask(name)).toEqual([[], [], [alice]]);
  const bob = createContact({ name: "Bob Hill", channels: [home] }).id;
  for (const name of ["Unknown", HOME]) expect(await ask(name)).toEqual([[bob], [bob], [alice, bob].sort()]);
  expect(await ask("Alice Hill")).toEqual([[], [], [alice]]);
  expect(await WAYS.email.create("Alice Hill")).toMatchObject({ id: alice, isExisting: true });

  createIdentity({ contactId: alice, platform: "gmail", platformUserId: HOME });
  expect(await ask("Alice Hill")).toEqual([[alice], [alice], [alice]]);
});

it("a planned person has the first and last name that the contact will have", async () => {
  const { person: preview } = await WAYS.email.lookup({ name: "王伟明", planned: [{ id: "row:1", name: "伟 王" }] });
  const id = WAYS.email.add("伟 王");
  expect((await WAYS.email.lookup({ name: "王伟明" })).person).toEqual({ isAccount: false, found: "contact", contactIds: [id] });
  expect(preview).toEqual({ isAccount: false, found: "contact", contactIds: ["row:1"] });
});

it("without a person the answer is as before", async () => {
  WAYS.email.add("Alice Hill");
  expect(Object.keys(await call("query_contacts", { email: HOME }))).toEqual(["total", "contacts"]);
  expect(await call("query_contacts", { person: { name: "Alice Hill" } })).not.toHaveProperty("person");
  expect(await call("resolve_platform_claim", { platform: "gmail", platformUserId: HOME })).toEqual({ claimed: false });
  expect(await call("resolve_platform_claim", { platform: "x", platformUserId: "alice", person: { name: "Alice Hill" } })).toEqual({ claimed: false });
});

it("an ID is one person's account, and the address next to it is looked up by name", async () => {
  const id = WAYS.email.add("Alice Hill");
  createIdentity({ contactId: id, platform: "gmail", platformUserId: "c101" });
  const ask = (name: string, account: object) => call("resolve_platform_claim", { platform: "gmail", platformUserId: "c101", person: { name, ...account } });
  for (const account of [{ platformUserId: "c101" }, { platformHandle: "c101" }, {}]) {
    expect(await ask("Bob Hill", account)).toMatchObject({ claimed: true, claimant: { contactId: id }, person: { isAccount: true, found: "none" } });
  }
  const other = (name: string) => call("resolve_platform_claim", { platform: "gmail", platformUserId: "c102", person: { name, platformUserId: "c102", platformHandle: HOME } });
  expect(await other("Alice Hill")).toEqual({ claimed: false, person: { isAccount: true, found: "contact", contactIds: [id] } });
  expect(await other("Bob Hill")).toEqual({ claimed: false, person: { isAccount: true, found: "none", contactIds: [] } });
});

it("an archived contact and a company still hold their account, but aren't found by name", async () => {
  const id = WAYS["a gmail address"].add("Alice Hill");
  updateContact(id, { metadata: JSON.stringify({ archived: 1 }) });
  createOrgIdentity({ orgId: createOrg({ name: "Hill Ltd" }).id, platform: "gmail", platformUserId: "hillfamily" });
  const none = { isAccount: false, found: "none", contactIds: [] };
  expect(await WAYS["a gmail address"].lookup({ name: "Alice Hill" })).toMatchObject({ claimed: true, claimant: { contactId: id, archived: true }, person: none });
  expect(await WAYS["a gmail handle"].lookup({ name: "Alice Hill" })).toMatchObject({ claimed: true, claimant: { kind: "org" }, person: none });
});

it("upsert_contact_identity takes an ID that is the same as the handle for the handle", async () => {
  const [alice, bob] = ["Alice Hill", "Bob Hill"].map((name) => createContact({ name }).id);
  const add = (contactId: string, platformUserId: string, platformHandle?: string) => call("upsert_contact_identity", { contactId, platform: "gmail", platformUserId, platformHandle });
  const accounts = (id: string) => listIdentitiesByContact(id).map((one) => one.platformUserId);
  for (let time = 1; time <= 2; time++) {
    await add(alice!, "hillfamily", "hillfamily");
    await add(bob!, "hillfamily", "@hillfamily");
    expect([accounts(alice!), accounts(bob!)]).toEqual([["hillfamily"], [`hillfamily#${bob}`]]);
  }
  for (const [id, handle] of [["hillfamily", undefined], ["hillfamily", "bob"]] as const) {
    await expect(add(createContact({ name: "Carl Moss" }).id, id!, handle)).rejects.toMatchObject({ code: "CONFLICT" });
  }
});
