import { beforeEach, describe, expect, it } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { listAgentToolsManifest } from "@/lib/agent-tools/registry";
import { AgentToolError } from "@/lib/agent-tools/types";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { archiveContact, createContact, updateContact } from "@/lib/db/queries/contacts";
import { resetCoreTables } from "@/test/db";

type QueryResult = {
  total: number;
  nameKey?: string;
  contacts: Array<{ id: string; name: string; tags: string | null; archived: boolean }>;
};

async function query(input: Record<string, unknown>): Promise<QueryResult> {
  return (await invokeAgentTool("query_contacts", input)) as QueryResult;
}

describe("query_contacts name and contactId filters (#582)", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  it("matches a name exactly after normalization and returns the key it compared", async () => {
    const jay = createContact({ name: "Jay Phạm" });
    createContact({ name: "Jay Phamm" });
    createContact({ name: "Pham Jay" });

    for (const name of ["jay pham", "  JAY   PHAM ", "Jay Phạm", "Dr. Jay Pham"]) {
      const result = await query({ name });
      expect(result.nameKey, name).toBe("jay pham");
      expect(result.contacts.map((c) => c.id), name).toEqual([jay.id]);
    }
  });

  it("matches a Vietnamese name with Đ when the row spells it without diacritics", async () => {
    const dinh = createContact({ name: "Đinh Văn An" });
    const dang = createContact({ name: "Đặng Thu Hà" });
    createContact({ name: "Dinh Van Anh" });

    for (const name of ["Dinh Van An", "Đinh Văn An", "DINH VAN AN"]) {
      const result = await query({ name });
      expect(result.nameKey, name).toBe("dinh van an");
      expect(result.contacts.map((c) => c.id), name).toEqual([dinh.id]);
    }
    expect((await query({ name: "Dang Thu Ha" })).contacts.map((c) => c.id)).toEqual([dang.id]);
  });

  it("matches names in a non-Latin script", async () => {
    const li = createContact({ name: "李明" });
    createContact({ name: "李华" });

    const result = await query({ name: " 李明 " });
    expect(result.nameKey).toBe("李明");
    expect(result.contacts.map((c) => c.id)).toEqual([li.id]);
  });

  it("leaves archived contacts out of a name match, as other filters do", async () => {
    const archived = createContact({ name: "Sam Archived" });
    archiveContact(archived.id, "test");

    expect((await query({ name: "Sam Archived" })).total).toBe(0);
  });

  it("returns one contact by contactId, archived or not, and nothing for an unknown id", async () => {
    const live = createContact({ name: "Live One" });
    const archived = createContact({ name: "Gone One" });
    archiveContact(archived.id, "test");

    expect((await query({ contactId: live.id })).contacts).toEqual([
      expect.objectContaining({ id: live.id, archived: false }),
    ]);
    expect((await query({ contactId: archived.id })).contacts).toEqual([
      expect.objectContaining({ id: archived.id, archived: true }),
    ]);
    expect(await query({ contactId: "missing-contact" })).toMatchObject({ total: 0, contacts: [] });
  });

  it("says which contact a merged-away contactId was merged into", async () => {
    const survivor = createContact({ name: "Kept Guest" });
    const merged = createContact({ name: "Kept Guest" });
    mergeContacts({ primaryContactId: survivor.id, secondaryContactIds: [merged.id] });

    expect((await query({ contactId: merged.id })).contacts).toEqual([
      expect.objectContaining({ id: merged.id, archived: true, mergedIntoContactId: survivor.id }),
    ]);
    expect((await query({ contactId: survivor.id })).contacts[0]).not.toHaveProperty("mergedIntoContactId");
  });

  it("leaves platform-actor rows out of a name match and follows a rename", async () => {
    const actor = createContact({ name: "Signals Bot", metadata: JSON.stringify({ platformActor: 1 }) });
    const person = createContact({ name: "Old Guest Name" });
    expect((await query({ name: "Signals Bot" })).contacts.map((c) => c.id)).not.toContain(actor.id);

    // The name keys are memoized by name, so a renamed contact must still be found by its new
    // name and no longer by its old one.
    expect((await query({ name: "Old Guest Name" })).contacts.map((c) => c.id)).toEqual([person.id]);
    updateContact(person.id, { name: "New Guest Name" });
    expect((await query({ name: "New Guest Name" })).contacts.map((c) => c.id)).toEqual([person.id]);
    expect((await query({ name: "Old Guest Name" })).total).toBe(0);
  });

  it("omits nameKey when no name filter is sent", async () => {
    createContact({ name: "Anyone" });
    expect(await query({})).not.toHaveProperty("nameKey");
  });
});

describe("query_contacts returns tags (#583)", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  it("returns each row's tags as get_contact does, including when filtering by tags", async () => {
    const tagged = createContact({ name: "Tagged", tags: JSON.stringify(["hackwithbay-4", "gtm"]) });
    createContact({ name: "Untagged" });

    const got = (await invokeAgentTool("get_contact", { contactId: tagged.id })) as { tags: string };
    const byTag = await query({ tags: ["hackwithbay-4"] });
    expect(byTag.contacts).toEqual([expect.objectContaining({ id: tagged.id, tags: got.tags })]);
    expect(JSON.parse(byTag.contacts[0]!.tags!)).toEqual(["hackwithbay-4", "gtm"]);

    const all = await query({});
    expect(all.contacts.find((c) => c.name === "Untagged")).toHaveProperty("tags");
  });
});

describe("update_contact tags shape (#583)", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  async function tagsOf(contactId: string): Promise<unknown> {
    const got = (await invokeAgentTool("get_contact", { contactId })) as { tags: string | null };
    return got.tags === null ? null : JSON.parse(got.tags);
  }

  it("accepts an array and stores it as the JSON string array", async () => {
    const contact = createContact({ name: "Array Tags" });

    await invokeAgentTool("update_contact", {
      contactId: contact.id,
      tags: ["gtm", " cohort-4 ", "gtm"],
    });

    expect(await tagsOf(contact.id)).toEqual(["gtm", "cohort-4"]);
    const listed = await query({ tags: ["cohort-4"] });
    expect(listed.contacts.map((c) => c.id)).toEqual([contact.id]);
  });

  it("still accepts the JSON-encoded string", async () => {
    const contact = createContact({ name: "String Tags" });

    await invokeAgentTool("update_contact", { contactId: contact.id, tags: JSON.stringify(["a", "b"]) });

    expect(await tagsOf(contact.id)).toEqual(["a", "b"]);
  });

  it("stores a JSON-encoded string as the array form stores it, and [] clears", async () => {
    const contact = createContact({ name: "String Tags Normalized", tags: JSON.stringify(["old"]) });

    await invokeAgentTool("update_contact", { contactId: contact.id, tags: '[" gtm ", "cohort-4", "gtm"]' });
    expect(await tagsOf(contact.id)).toEqual(["gtm", "cohort-4"]);
    expect((await query({ tags: ["cohort-4"] })).contacts.map((c) => c.id)).toEqual([contact.id]);

    await invokeAgentTool("update_contact", { contactId: contact.id, tags: "[]" });
    expect(await tagsOf(contact.id)).toEqual([]);
  });

  it("declares tags' type in the manifest: an array of non-empty strings, or a string", () => {
    const tool = listAgentToolsManifest().tools.find((t) => t.name === "update_contact")!;
    const { tags } = (tool.parameters as { properties: Record<string, Record<string, unknown>> }).properties;
    expect(tags!.anyOf).toEqual([{ type: "array", items: { type: "string", minLength: 1 } }, { type: "string" }]);
    expect(tags!.description).toContain("read as comma-separated tags");
    expect(tags!.description).toContain("at most 200 characters");
  });

  // Main accepted any string for tags, so no string may be rejected now (L7); each one is stored
  // readably instead (#588 review).
  type UpdateResult = { warnings?: string[] };
  async function updateTags(contactId: string, tags: string): Promise<UpdateResult> {
    return (await invokeAgentTool("update_contact", { contactId, tags })) as UpdateResult;
  }

  it("stores a plain string as one tag that query_contacts finds, with a warning", async () => {
    const contact = createContact({ name: "Plain Tag", tags: JSON.stringify(["old"]) });

    const result = await updateTags(contact.id, " gtm ");

    expect(await tagsOf(contact.id)).toEqual(["gtm"]);
    expect((await query({ tags: ["gtm"] })).contacts.map((c) => c.id)).toEqual([contact.id]);
    expect(result.warnings).toEqual([
      "tags was a plain string, read as one tag; send an array to set tags exactly.",
    ]);
  });

  it.each([
    ["not json", ["not json"]],
    ['{"a":1}', ['{"a":1}']],
    ["42", ["42"]],
    ["[not json", ["[not json"]],
  ])("stores the string %j that isn't a JSON array as one tag", async (tags, stored) => {
    const contact = createContact({ name: "One Tag" });

    const result = await updateTags(contact.id, tags);

    expect(await tagsOf(contact.id)).toEqual(stored);
    expect(result.warnings).toEqual([
      "tags was a plain string, read as one tag; send an array to set tags exactly.",
    ]);
  });

  it.each([
    ["gtm, cohort-4", ["gtm", "cohort-4"], "cohort-4", "read as 2 comma-separated tags"],
    ['"gtm"', ["gtm"], "gtm", "read as one tag"],
    ['"gtm, ops"', ["gtm", "ops"], "ops", "read as 2 comma-separated tags"],
    ["a,,b, a", ["a", "b"], "b", "read as 2 comma-separated tags"],
  ])("reads the plain string %j as main's legacy tag reader does", async (tags, stored, filter, said) => {
    // enrich_contact's parseStoredContactTags: a JSON-encoded string is unwrapped, and a plain
    // string is comma-separated.
    const contact = createContact({ name: "Legacy Tags" });

    const result = await updateTags(contact.id, tags);

    expect(await tagsOf(contact.id)).toEqual(stored);
    expect((await query({ tags: [filter] })).contacts.map((c) => c.id)).toEqual([contact.id]);
    expect(result.warnings).toEqual([`tags was a plain string, ${said}; send an array to set tags exactly.`]);
  });

  it.each(["", "   "])("clears the tags for the empty string %j", async (tags) => {
    const contact = createContact({ name: "Clear Tags", tags: JSON.stringify(["old"]) });

    const result = await updateTags(contact.id, tags);

    expect(await tagsOf(contact.id)).toEqual([]);
    expect((await query({ tags: ["old"] })).total).toBe(0);
    expect(result.warnings).toEqual(["tags was an empty string, so the contact's tags were cleared; send [] to clear."]);
  });

  it("drops empty and non-string entries of a JSON array string, with a warning for the non-strings", async () => {
    const contact = createContact({ name: "Mixed Array" });

    const result = await updateTags(contact.id, '["ok", " ", 3, null, "ok", "x"]');

    expect(await tagsOf(contact.id)).toEqual(["ok", "x"]);
    expect(result.warnings).toEqual(["tags dropped 2 entries that weren't strings."]);
  });

  it("adds no length or count limit on the string path", async () => {
    const contact = createContact({ name: "Long Tags" });
    const long = "t".repeat(300);
    const many = Array.from({ length: 120 }, (_, i) => `tag-${i}`);

    expect((await updateTags(contact.id, long)).warnings).toHaveLength(1);
    expect(await tagsOf(contact.id)).toEqual([long]);
    expect(await updateTags(contact.id, JSON.stringify([long, ...many]))).not.toHaveProperty("warnings");
    expect(await tagsOf(contact.id)).toEqual([long, ...many]);
  });

  it("sends no warnings for a JSON array string or an array", async () => {
    const contact = createContact({ name: "No Warnings" });
    expect(await updateTags(contact.id, '["a"]')).not.toHaveProperty("warnings");
    expect(await invokeAgentTool("update_contact", { contactId: contact.id, tags: ["a"] })).not.toHaveProperty(
      "warnings",
    );
  });

  it.each([
    [42, "got number"],
    [{ a: 1 }, "got object"],
    [["ok", 3], "got an array with a non-string or empty entry"],
    [["ok", "  "], "got an array with a non-string or empty entry"],
    [null, "got null"],
  ])("names the accepted shapes for tags %j", async (tags, got) => {
    const contact = createContact({ name: "Bad Tags" });

    const error = await invokeAgentTool("update_contact", { contactId: contact.id, tags }).catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(AgentToolError);
    expect((error as AgentToolError).code).toBe("VALIDATION_ERROR");
    expect((error as AgentToolError).message).toContain("tags must be an array of non-empty strings");
    expect((error as AgentToolError).message).toContain(got);
  });
});
