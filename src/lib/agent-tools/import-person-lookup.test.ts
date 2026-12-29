import { beforeEach, describe, expect, it } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { createContact, getContactById, updateContact } from "@/lib/db/queries/contacts";
import { createIdentity, listIdentitiesByContact } from "@/lib/db/queries/identities";
import { createOrgIdentity } from "@/lib/db/queries/org-identities";
import { createOrg } from "@/lib/db/queries/orgs";
import { sharedAccountId } from "@/lib/platforms/gmail/find-known-contact";
import { resetCoreTables } from "@/test/db";
import { allNames, HOME, wholeState } from "@/test/shared-address";

type Person = { isAccount: boolean; found: string; contactIds: string[]; takesName?: Taken | null };
type Taken = { name: string; nameKey: string; emails: string[]; handles: string[] };
type Answer = { fieldsUpdated?: string[]; claimed?: boolean; claimant?: { contactId?: string }; total?: number; person?: Person; isExisting?: boolean; id: string; emailAlreadyKnown?: { reason: string } };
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

describe("a contact whose name doesn't say who it is", () => {
  const STORED = [HOME, "Unknown", "Hill", "B. Hill", "Hill Jr.", "Đ. Hill", "Alice Hill", "Alice", "王"];
  const nameOf = (id: string) => {
    const { name, firstName, lastName } = getContactById(id)!;
    return { name, firstName, lastName };
  };

  it.each(STORED.flatMap((stored) => [true, false].map((byAddress) => [stored, byAddress] as const)))("%j, byAddress %s: query_contacts says beforehand which name enrich_contact gives", async (stored, byAddress) => {
    for (const name of [...NAMES, "Brian Hill", "Đức Hill", "王伟", "Alice (Acme)", "Unknown"]) {
      resetCoreTables();
      const id = WAYS.email.add(stored);
      const before = wholeState(id);
      const person = { name, byAddress };
      const { person: preview } = await call("query_contacts", { contactId: id, person });
      const { person: planned } = await call("query_contacts", { contactId: "row:1", person: { ...person, planned: [{ id: "row:1", name: stored }] } });
      expect(wholeState(id)).toEqual(before);

      const answer = await call("enrich_contact", { contactId: id, person });
      expect(preview!.takesName?.name ?? stored, name).toBe(nameOf(id).name);
      expect(planned!.takesName?.name ?? stored, name).toBe(nameOf(id).name);
      expect(answer.fieldsUpdated).toEqual(preview!.takesName ? ["name"] : []);
      if (stored === "Alice Hill" || (stored !== HOME && stored !== "Unknown" && !byAddress)) expect(preview!.takesName).toBeNull();

      // Whoever comes next is compared with the name that the contact has by then.
      for (const next of ["Alice Hill", "Bob Hill", "Hill"]) {
        const { person: now } = await WAYS.email.lookup({ name: next });
        resetCoreTables();
        const again = WAYS.email.add(stored);
        const { person: then } = await WAYS.email.lookup({ name: next, planned: [{ id: again, takes: [person] }] });
        expect([then!.found, then!.contactIds.length], `${name}, then ${next}`).toEqual([now!.found, now!.contactIds.length]);
        await call("enrich_contact", { contactId: again, person });
      }
    }
  });

  it("the answer has the addresses at which the contact is found, without private ones", async () => {
    const { id } = createContact({ name: "Unknown", channels: [{ channelType: "email", value: HOME }, { channelType: "email", value: "secret@hill.example", scope: "local_only" }] });
    createIdentity({ contactId: createContact({ name: "Carl Moss" }).id, platform: "gmail", platformUserId: "hillfamily" });
    createIdentity({ contactId: id, platform: "gmail", platformUserId: sharedAccountId("hillfamily", id), platformHandle: "hillfamily" });
    createIdentity({ contactId: id, platform: "gmail", platformUserId: "c101", platformHandle: "office@hill.example" });
    const { person } = await call("query_contacts", { contactId: id, person: { name: "Alice Hill" } });
    expect({ ...person, takesName: { ...person!.takesName, handles: person!.takesName!.handles.toSorted() } }).toEqual({ takesName: { name: "Alice Hill", nameKey: "alice hill", emails: [HOME], handles: ["hillfamily", "office@hill.example"] } });
    expect(await call("query_contacts", { contactId: "nobody", person: { name: "Alice Hill" } })).not.toHaveProperty("person");
  });

  it("a person that can't be read changes nothing, and the call goes through", async () => {
    const id = WAYS.email.add(HOME);
    for (const person of [null, "Alice Hill", {}, { name: "" }, { name: 7 }, { name: "Alice Hill", byAddress: "yes" }]) {
      expect(await call("enrich_contact", { contactId: id, person, tags: ["tea"] })).toMatchObject({ contactId: id });
      expect(getContactById(id)!.name).toBe(HOME);
    }
    expect(await call("enrich_contact", { contactId: id, person: { name: "Alice Hill" }, dryRun: true })).toMatchObject({ dryRun: true, fieldsUpdated: ["name"] });
    expect(getContactById(id)!.name).toBe(HOME);
  });
});

it.each<[string, () => string, string, string]>([
  ["more than a name", () => WAYS.email.add(HOME), "Jane (Acme)", HOME],
  ["a name that doesn't fit the stored first name", () => createContact({ name: HOME, firstName: "Alice", email: HOME }).id, "Bob Hill", HOME],
  ["a name that doesn't fit an alias", () => createContact({ name: HOME, email: HOME, aliases: JSON.stringify(["Alice Hill"]) }).id, "Bob Hill", HOME],
  ["a contact with a first and a last name", () => createContact({ name: HOME, firstName: "Alice", lastName: "Hill", email: HOME }).id, "A. Hill", "Alice Hill"],
  ["a last name in front of a comma", () => WAYS.email.add("Hill"), "Hill, Alice", "Hill"],
])("which name a contact without a full name gets: %s", async (_case, add, name, expected) => {
  const id = add();
  const person = { name, byAddress: true };
  const stored = getContactById(id)!.name;
  const { person: preview } = await call("query_contacts", { contactId: id, person });
  await call("enrich_contact", { contactId: id, person });
  expect([preview!.takesName?.name ?? stored, getContactById(id)!.name]).toEqual([expected, expected]);
});

it("an address that is the handle of the contact's account with an ID of its own adds no second account", async () => {
  const id = WAYS.email.add("Alice Hill");
  createIdentity({ contactId: id, platform: "gmail", platformUserId: "c101", platformHandle: HOME });
  for (const account of [{ platformUserId: HOME }, { platformUserId: HOME, platformHandle: HOME }]) {
    await call("upsert_contact_identity", { contactId: id, platform: "gmail", ...account });
    expect(listIdentitiesByContact(id).map((one) => [one.platformUserId, one.platformHandle])).toEqual([["c101", HOME]]);
  }
  await call("upsert_contact_identity", { contactId: id, platform: "gmail", platformUserId: "other@hill.example" });
  expect(listIdentitiesByContact(id)).toHaveLength(2);
});

describe("an account that is named only by its address keeps what it has and gets what it doesn't have", () => {
  const FIELDS: [string, string | number | boolean | object, string | number | boolean | object][] = [
    ["platformUrl", "https://contacts.google.com/person/c101", "https://alice.example/page"], ["avatarUrl", "https://pictures.example/one.jpg", "https://pictures.example/two.jpg"],
    ["displayName", "Alice Hill", "A. Hill"], ["headline", "Baker", "Cook"], ["bio", "Bakes bread", "Cooks soup"], ["location", "Huế", "Berlin"], ["websiteUrl", "https://hill.example", "https://soup.example"],
    ["isVerified", false, true], ["followersCount", 0, 7], ["followingCount", 1, 7], ["postsCount", 2, 7], ["listedCount", 3, 7], ["platformCreatedAt", 1000, 2000], ["lastSyncedAt", 1000, 2000],
    ["platformData", { from: "google" }, { from: "a file" }],
  ];
  const account = (id: string) => listIdentitiesByContact(id).map(({ updatedAt: _updatedAt, ...one }) => one);
  const start = (more: object = {}) => {
    const { id } = createContact({ name: "Alice Hill", email: HOME });
    createIdentity({ contactId: id, platform: "gmail", platformUserId: "c101", platformHandle: HOME, ...more });
    return id;
  };
  const send = (contactId: string, more: object) => call("upsert_contact_identity", { contactId, platform: "gmail", platformUserId: HOME, platformHandle: HOME, ...more });

  it.each(FIELDS)("%s", async (field, stored, sent) => {
    const text = (value: unknown) => (field === "platformData" ? JSON.stringify(value) : value);
    const [filled, empty] = [start({ [field]: text(stored) }), createContact({ name: "Bob Hill" }).id];
    const before = account(filled);
    await send(filled, { [field]: sent });
    expect(account(filled)).toEqual(before);
    createIdentity({ contactId: empty, platform: "gmail", platformUserId: "c102", platformHandle: "bob@hill.example" });
    await call("upsert_contact_identity", { contactId: empty, platform: "gmail", platformUserId: "bob@hill.example", [field]: sent });
    expect(account(empty)).toMatchObject([{ platformUserId: "c102", [field]: text(sent) }]);
  });

  it("what an import sends for a row", async () => {
    const id = start({ platformUrl: "https://contacts.google.com/person/c101" });
    await send(id, { platformUrl: "https://alice.example/page", avatarUrl: "https://pictures.example/two.jpg", provenance: { kind: "self_declared" } });
    expect(account(id)).toMatchObject([{ platformUserId: "c101", platformUrl: "https://contacts.google.com/person/c101", avatarUrl: "https://pictures.example/two.jpg", provenanceKind: "self_declared" }]);
  });

  it("numbers that are stored stay when platformData brings others", async () => {
    const id = start({ followersCount: 5 });
    const before = account(id);
    await send(id, { platformData: { public_metrics: { followers_count: 9 } } });
    expect(account(id)).toEqual(before);
  });

  it("isPrimary and isActive are set, and a call with the account's ID replaces its values", async () => {
    const id = start({ headline: "Baker" });
    await send(id, { isPrimary: true, isActive: false });
    expect(account(id)).toMatchObject([{ isPrimary: 1, isActive: 0, headline: "Baker" }]);
    await call("upsert_contact_identity", { contactId: id, platform: "gmail", platformUserId: "c101", headline: "Cook" });
    expect(account(id)).toMatchObject([{ platformUserId: "c101", headline: "Cook" }]);
  });
});

it("the address names the account that has it as its ID, or the one that the call names by id, and another handle none of them", async () => {
  const start = (...more: [string, string][]) => {
    resetCoreTables();
    const id = WAYS.email.add("Alice Hill");
    for (const [platformUserId, platformHandle] of [["c101", HOME], ...more] as const) createIdentity({ contactId: id, platform: "gmail", platformUserId, platformHandle });
    return id;
  };
  const accounts = (id: string) => listIdentitiesByContact(id).map((one) => [one.platformUserId, one.platformHandle, one.headline]).sort();
  const send = (contactId: string, more: object) => call("upsert_contact_identity", { contactId, platform: "gmail", platformUserId: HOME, headline: "Baker", ...more });

  const both = start([HOME, HOME]);
  await send(both, {});
  expect(accounts(both)).toEqual([["c101", HOME, null], [HOME, HOME, "Baker"]]);

  const other = start();
  await send(other, { platformHandle: "hills" });
  expect(accounts(other)).toEqual([["c101", HOME, null], [HOME, "hills", "Baker"]]);

  const named = start(["hills", "hills"]);
  await send(named, { id: listIdentitiesByContact(named).find((one) => one.platformUserId === "hills")!.id });
  expect(accounts(named)).toEqual([["c101", HOME, null], [HOME, "hills", "Baker"]]);
});

it("previousScore is the score from before the name was written", async () => {
  const { id } = createContact({ name: HOME, email: HOME });
  const before = getContactById(id)!.enrichmentScore;
  const answer = await call("enrich_contact", { contactId: id, person: { name: "Alice Hill" } });
  expect(getContactById(id)!.enrichmentScore).toBeGreaterThan(before);
  expect(answer).toMatchObject({ fieldsUpdated: ["name"], previousScore: before });
});

it("an account whose stored ID starts with an @ is found by its handle", async () => {
  const id = createContact({ name: "Bob Hill" }).id;
  createIdentity({ contactId: id, platform: "gmail", platformUserId: "@bob", platformHandle: "bob" });
  await call("upsert_contact_identity", { contactId: id, platform: "gmail", platformUserId: "@bob", platformHandle: "bob" });
  expect(listIdentitiesByContact(id).map((one) => one.platformUserId)).toEqual(["@bob"]);
  expect(await call("create_contact", { name: "Bob Hill", platform: "gmail", platformHandle: "bob" })).toMatchObject({ id, isExisting: true });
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
