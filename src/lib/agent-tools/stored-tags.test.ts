import { beforeEach, describe, expect, it } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { getContactById, updateContact } from "@/lib/db/queries/contacts";
import { resetCoreTables } from "@/test/db";

type Row = Record<string, unknown>;

const call = (tool: string, input: Row) => invokeAgentTool(tool, input) as Promise<Row>;
const enrich = async (contactId: string, tags: string[], more: Row = {}) => {
  const answer = await call("enrich_contact", { contactId, tags, ...more });
  return { fieldsUpdated: answer.fieldsUpdated, tags: (answer.fields as Row[]).find(({ field }) => field === "tags") };
};
const person = async (stored?: string) => {
  const id = (await call("create_contact", { name: "Ada Example" })).id as string;
  if (stored !== undefined) updateContact(id, { tags: stored });
  return id;
};
const stored = (id: string) => getContactById(id)!.tags;
const storedTags = (id: string) => JSON.parse(stored(id)!) as unknown;

describe("the tags that an agent sends (#864)", () => {
  beforeEach(resetCoreTables);

  it("enrich_contact stores them without outer spaces, once each and without empty ones", async () => {
    const id = await person();
    expect(await enrich(id, [" gtm ", "gtm", "", "\t\n", "cohort 4", "GTM"])).toEqual({
      fieldsUpdated: ["tags"], tags: { field: "tags", outcome: "written", added: ["gtm", "cohort 4", "GTM"] },
    });
    expect(storedTags(id)).toEqual(["gtm", "cohort 4", "GTM"]);
  });

  it.each([[["gtm"]], [[" gtm"]], [["gtm ", "gtm"]]])("a tag that is there with or without outer spaces isn't added again: %j", async (sent) => {
    for (const before of ['["gtm"]', '[" gtm "]']) {
      const id = await person(before);
      expect(await enrich(id, sent)).toEqual({ fieldsUpdated: [], tags: { field: "tags", outcome: "already_present", alreadyPresent: ["gtm"] } });
      expect(stored(id)).toBe(before);
    }
  });

  it("the stored tags stay as they are, and a new one comes after them", async () => {
    const id = await person('[" gtm ","gtm","","ops","ops"]');
    expect((await enrich(id, ["new ", "ops"])).tags).toEqual({ field: "tags", outcome: "written", added: ["new"], alreadyPresent: ["ops"] });
    expect(storedTags(id)).toEqual([" gtm ", "gtm", "", "ops", "ops", "new"]);
  });

  it.each([[["", "  "]], [["\n"]]])("a call with only empty ones is accepted and stores none: %j", async (sent) => {
    for (const before of [undefined, '["gtm"]', "vip, judge"]) {
      for (const mode of [{}, { strict: true }]) {
        const id = await person(before);
        const unchanged = stored(id);
        expect(await enrich(id, sent, mode)).toEqual({ fieldsUpdated: [], tags: { field: "tags", outcome: "refused", reason: "blank" } });
        expect(stored(id)).toBe(unchanged);
      }
    }
  });

  it("a text of tags becomes a list, also when each sent tag is in it", async () => {
    const id = await person("vip, judge");
    expect(await enrich(id, [" vip"])).toEqual({ fieldsUpdated: ["tags"], tags: { field: "tags", outcome: "already_present", alreadyPresent: ["vip"] } });
    expect(storedTags(id)).toEqual(["vip", "judge"]);
  });

  it("a tag is one with its comma, and another one than a longer tag that has it inside", async () => {
    const id = await person('["gtm-2026"]');
    expect((await enrich(id, ["a, b", "gtm"])).tags).toEqual({ field: "tags", outcome: "written", added: ["a, b", "gtm"] });
    expect(storedTags(id)).toEqual(["gtm-2026", "a, b", "gtm"]);
  });

  it("a filter by the tag finds the contact", async () => {
    const id = await person();
    await enrich(id, ["  gtm"]);
    expect(await call("query_contacts", { tags: ["gtm"] })).toMatchObject({ total: 1, contacts: [{ id }] });
  });

  it.each([
    ["an array", [" gtm ", "gtm", "ops"]],
    ["an array as a string", '[" gtm ", "gtm", "", "ops"]'],
    ["a string", " gtm , gtm,, ops"],
  ])("update_contact stores %s without outer spaces, once each and without empty ones", async (_form, tags) => {
    const id = await person();
    await call("update_contact", { contactId: id, tags });
    expect(storedTags(id)).toEqual(["gtm", "ops"]);
  });
});
