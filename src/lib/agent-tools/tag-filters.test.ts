import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it } from "vitest";
import { GET } from "@/app/api/orgs/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db, sqlite } from "@/lib/db/client";
import { archiveContact, createContact } from "@/lib/db/queries/contacts";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import { upsertNiche } from "@/lib/db/queries/niches";
import { createOrg, listOrgs } from "@/lib/db/queries/orgs";
import { contactEmployments, contacts, graphEdges, orgs } from "@/lib/db/schema";
import { mergeOrgs } from "@/lib/orgs/dedupe/merge";
import { resetCoreTables } from "@/test/db";

type Tool = "query_orgs" | "query_contacts";
type Input = Record<string, unknown>;
type Answer = { total: number; note?: string; orgs?: { id: string; name: string }[]; contacts?: { id: string; name: string }[] };

const ask = (tool: Tool, input: Input) => invokeAgentTool(tool, input) as Promise<Answer>;
const rowsOf = (answer: Answer) => (answer.orgs ?? answer.contacts)!;
const names = async (tool: Tool, input: Input) => {
  const answer = await ask(tool, input);
  expect(answer.total).toBe(rowsOf(answer).length);
  return rowsOf(answer).map(({ name }) => name).sort();
};
const join = (srcType: "contact" | "org", srcId: string, dstId: string, scope?: "local_only") =>
  upsertGraphEdge({ srcType, srcId, dstType: "niche", dstId, edgeType: "belongs_to_niche", scope });
const store = (table: "orgs" | "contacts", id: string, tags: string | null) =>
  sqlite.prepare(`update ${table} set tags = ? where id = ?`).run(tags, id);
const hide = (table: "orgs" | "niches", id: string) =>
  sqlite.prepare(`update ${table} set scope = 'local_only' where id = ?`).run(id);

/** One entry of each tool with these stored tags. */
function both(name: string, tags: string | null) {
  store("orgs", createOrg({ name }).id, tags);
  store("contacts", createContact({ name }).id, tags);
}

/** Stored forms of the tag tea that are no plain JSON list. */
const FORMS = [
  ["object", '{"a":"tea"}'], ["one string", '"tea"'], ["single quotes", "['tea']"], ["last comma", '["tea",]'],
  ["loose object", "{a:'tea'}"], ["comment", '["tea"]/*x*/'],
] as const;
const TOOLS = ["query_orgs", "query_contacts"] as const;

describe("filters by tags (#864)", () => {
  beforeEach(() => resetCoreTables());

  it("answers which checked companies of a niche don't have the tag contacted", async () => {
    const nicheId = upsertNiche({ name: "Tea fair" }).id;
    const company = (name: string, tags: string[], member = true) => {
      const { id } = createOrg({ name, tags });
      if (member) join("org", id, nicheId);
      return id;
    };
    company("Open", ["status:checked", "fit:tea"]);
    company("Written to", ["status:checked", "contacted"]);
    company("Unchecked", ["fit:tea"]);
    company("Elsewhere", ["status:checked"], false);
    const employer = company("Employer", ["status:checked"], false);
    const person = createContact({ name: "Ann" }).id;
    join("contact", person, nicheId);
    db.insert(contactEmployments).values({ id: "job", contactId: person, orgId: employer, isCurrent: true, source: "test" }).run();

    const call = { nicheId, tags: ["status:checked"], excludeTags: ["contacted"] };
    expect(await names("query_orgs", { ...call, nicheLink: "member" })).toEqual(["Open"]);
    expect(await names("query_orgs", call)).toEqual(["Employer", "Open"]);
  });

  it("GET /api/orgs finds a tag with outer spaces, sent or stored", async () => {
    both("tea", '["tea"]');
    both("spaced", '[" tea "]');
    both("capital", '["Tea"]');
    both("blank", '[" "]');
    const all = ["blank", "capital", "spaced", "tea"];
    for (const [tag, found] of [["tea", ["spaced", "tea"]], [" tea ", ["spaced", "tea"]], ["\ttea", ["spaced", "tea"]], ["", all], [" ", all]] as const) {
      const answer = await (await GET(new NextRequest(`http://localhost/api/orgs?tag=${encodeURIComponent(tag)}`))).json() as { data: { name: string }[]; total: number };
      expect([tag, answer.total, answer.data.map(({ name }) => name).sort()]).toEqual([tag, found.length, found]);
    }
    expect(listOrgs({ excludeTags: [" tea "] }).data.map(({ name }) => name).sort()).toEqual(["blank", "capital"]);
  });

  describe.each(TOOLS)("%s", (tool) => {
    it("tags needs every listed tag, excludeTags none of them", async () => {
      both("tea", '["tea"]');
      both("tea and milk", '["tea","milk"]');
      both("milk", '["milk"]');
      both("none", "[]");
      both("never set", null);
      expect(await names(tool, { tags: ["tea"] })).toEqual(["tea", "tea and milk"]);
      expect(await names(tool, { tags: ["tea", "milk", "tea"] })).toEqual(["tea and milk"]);
      expect(await names(tool, { excludeTags: ["tea"] })).toEqual(["milk", "never set", "none"]);
      expect(await names(tool, { excludeTags: ["tea", "milk"] })).toEqual(["never set", "none"]);
      expect(await names(tool, { tags: ["tea"], excludeTags: ["milk"] })).toEqual(["tea"]);
      expect(await names(tool, { tags: ["tea"], excludeTags: ["tea"] })).toEqual([]);
    });

    it("compares capital letters, and ignores outer spaces of a stored tag", async () => {
      both("exact", '["contacted"]');
      both("spaced", JSON.stringify([" contacted "]));
      both("other spaces", JSON.stringify(["\u00a0\t\u2003contacted\n\ufeff"]));
      both("capital", '["Contacted"]');
      both("inside", '["con tacted"]');
      both("number", "[5]");
      for (const sent of ["contacted", "  contacted\u2003"]) {
        expect(await names(tool, { tags: [sent] })).toEqual(["exact", "other spaces", "spaced"]);
        expect(await names(tool, { excludeTags: [sent] })).toEqual(["capital", "inside", "number"]);
      }
      expect(await names(tool, { tags: ["5"] })).toEqual([]);
      expect(await names(tool, { excludeTags: ["5"] })).toHaveLength(6);
      expect(await names(tool, { excludeTags: ["it's", '"', "%"] })).toHaveLength(6);
    });

    it("reads stored tags in any form of JSON, but tags of contacts needs a JSON list", async () => {
      both("list", '["tea"]');
      for (const [name, stored] of FORMS) both(name, stored);
      both("text", "tea, milk");
      both("empty text", "");
      const found = tool === "query_orgs" ? ["list", ...FORMS.map(([name]) => name)].sort() : ["list"];
      expect(await names(tool, { tags: ["tea"] })).toEqual(found);
      expect(await names(tool, { excludeTags: ["tea"] })).toEqual(["empty text", "text"]);
      expect(await names(tool, { excludeTags: ["milk"] })).toHaveLength(FORMS.length + 3);
    });

    it("refuses a list that is empty, too long or has an empty or too long tag", async () => {
      const many = Array.from({ length: 21 }, (_, index) => `t${index}`);
      for (const field of ["tags", "excludeTags"]) {
        for (const value of [[], [""], [" "], "tea", null, [5], many, ["x".repeat(201)]]) {
          await expect(ask(tool, { [field]: value }), `${field} ${JSON.stringify(value)}`).rejects.toMatchObject({
            code: "VALIDATION_ERROR", details: { fieldErrors: { [field]: expect.anything() } },
          });
        }
        await expect(ask(tool, { [field]: [...many.slice(0, 19), "x".repeat(200)] })).resolves.toMatchObject({ total: 0 });
      }
    });
  });

  it("tag of query_orgs works alone and with the other filters, and compares in the same way", async () => {
    both("tea", '["tea"]');
    both("tea and milk", '["tea","milk"]');
    both("spaced", '[" tea "]');
    for (const [name, stored] of FORMS) both(name, stored);
    both("text", "tea, milk");
    const forms = FORMS.map(([name]) => name);
    expect(await names("query_orgs", { tag: " tea " })).toEqual([...forms, "spaced", "tea", "tea and milk"].sort());
    expect(await names("query_orgs", { tag: "tea", tags: ["milk"] })).toEqual(["tea and milk"]);
    expect(await names("query_orgs", { tag: "tea", excludeTags: ["milk"] })).toEqual([...forms, "spaced", "tea"].sort());
  });

  it("leaves out archived contacts and merged companies, and finds an archived contact by its ID", async () => {
    both("kept", '["tea"]');
    both("gone", '["tea"]');
    const [kept, gone] = ["kept", "gone"].map((name) => ({
      org: (sqlite.prepare("select id from orgs where name = ?").get(name) as { id: string }).id,
      contact: (sqlite.prepare("select id from contacts where name = ?").get(name) as { id: string }).id,
    }));
    mergeOrgs({ primaryOrgId: kept!.org, secondaryOrgIds: [gone!.org] });
    archiveContact(gone!.contact, "test");
    for (const tool of TOOLS) {
      expect(await names(tool, { tags: ["tea"] })).toEqual(["kept"]);
      expect(await names(tool, { excludeTags: ["milk"] })).toEqual(["kept"]);
    }
    expect(await names("query_contacts", { contactId: gone!.contact, excludeTags: ["milk"] })).toEqual(["gone"]);
    expect(await names("query_contacts", { contactId: gone!.contact, excludeTags: ["tea"] })).toEqual([]);
  });

  it("answers the same with and without private entries, unless they are asked for", async () => {
    const nicheId = upsertNiche({ name: "Tea fair" }).id;
    const secret = upsertNiche({ name: "Quiet fair" }).id;
    hide("niches", secret);
    both("shown", '["tea"]');
    const shown = (table: string) => (sqlite.prepare(`select id from ${table} where name = 'shown'`).get() as { id: string }).id;
    join("org", shown("orgs"), nicheId);
    join("contact", shown("contacts"), nicheId);
    const calls: [Tool, Input][] = TOOLS.flatMap((tool) => [{}, { nicheId }].flatMap((more) =>
      [{ tags: ["tea"] }, { excludeTags: ["milk"] }, { excludeTags: ["tea"] }].map((input): [Tool, Input] => [tool, { ...more, ...input }])));
    const all = async () => JSON.stringify(await Promise.all(calls.map(([tool, input]) => ask(tool, input))));
    const before = await all();

    const hidden = createOrg({ name: "hidden", tags: ["tea"] }).id;
    hide("orgs", hidden);
    join("org", hidden, nicheId);
    expect(await all()).toBe(before);

    join("org", shown("orgs"), secret);
    join("contact", shown("contacts"), secret);
    for (const tool of TOOLS) {
      const input = { tags: ["tea"], excludeTags: ["milk"] };
      expect(await ask(tool, { ...input, nicheId: secret })).toEqual(await ask(tool, { ...input, nicheId: "no-such-id" }));
      expect(await names(tool, { ...input, nicheId: secret, includeLocalOnly: true })).toEqual(["shown"]);
    }
    expect(await names("query_orgs", { tags: ["tea"], includeLocalOnly: true })).toEqual(["hidden", "shown"]);
    expect(await names("query_orgs", { excludeTags: ["tea"], includeLocalOnly: true })).toEqual([]);
  });

  /** Every combination of the filters listed below against the same question in plain code, with all pages of each list. */
  describe("together with the other filters", () => {
    const TAGS = [[], ["tea"], ["tea", "milk"], [" milk "], ["Tea", "tea"], ["milk", "x"]];
    const COUNT = 120;
    const tagsOf = (n: number) => TAGS[Math.floor(n / 2) % TAGS.length]!;
    const carries = (n: number, tag: string) => tagsOf(n).some((stored) => stored.trim() === tag);
    const isPrivate = (n: number) => n % 7 === 0;
    const isArchived = (n: number) => n % 13 === 0;
    const inNiche = (n: number) => n % 4 > 0;
    const isPrivateMember = (n: number) => n % 9 === 0;
    type Filter = { input: Input; fits: (n: number, all: boolean) => boolean };
    let owner: string;
    let nicheId: string;

    beforeEach(() => {
      owner = createContact({ name: "Owner" }).id;
      nicheId = upsertNiche({ name: "Tea fair" }).id;
      db.transaction((tx) => {
        for (let n = 0; n < COUNT; n += 1) {
          const tags = JSON.stringify(tagsOf(n));
          const metadata = JSON.stringify(isArchived(n) ? { archived: 1 } : {});
          const edge = { edgeType: "belongs_to_niche" as const, dstType: "niche" as const, dstId: nicheId, scope: isPrivateMember(n) ? "local_only" as const : "shared" as const };
          tx.insert(orgs).values({
            id: `o${n}`, name: `Company ${n}`, tags, metadata, updatedAt: 1_700_000_000, domain: n % 3 ? `c${n}.example` : null,
            scope: isPrivate(n) ? "local_only" : "shared", accountStage: n % 2 ? "prospect" : null,
            ownerContactId: n % 5 ? owner : null, followedAt: n % 3 === 1 ? 1 : null,
          }).run();
          tx.insert(contacts).values({
            id: `p${n}`, name: `Person ${n}`, tags, metadata, createdAt: 1_700_000_000,
            funnelStage: n % 2 ? "qualified" : "prospect", fitScore: n % 5 ? n : null,
          }).run();
          if (inNiche(n)) {
            tx.insert(graphEdges).values({ id: `oe${n}`, srcType: "org", srcId: `o${n}`, ...edge }).run();
            tx.insert(graphEdges).values({ id: `pe${n}`, srcType: "contact", srcId: `p${n}`, ...edge }).run();
          }
        }
      });
    });

    async function everyCombination(tool: Tool, prefix: string, filters: Filter[], shown: (n: number, all: boolean) => boolean) {
      let withRows = 0;
      for (let mask = 0; mask < 2 ** filters.length; mask += 1) {
        const used = filters.filter((_, bit) => mask & (2 ** bit));
        // Without a tag filter the lists are as before; their order isn't part of this.
        if (!used.some(({ input }) => "tags" in input || "excludeTags" in input)) continue;
        for (const all of [false, true]) {
          const input = Object.assign({}, ...used.map((filter) => filter.input), all ? { includeLocalOnly: true } : {}) as Input;
          const expected = Array.from({ length: COUNT }, (_, n) => n)
            .filter((n) => !isArchived(n) && shown(n, all) && used.every(({ fits }) => fits(n, all))).map((n) => `${prefix}${n}`);
          const ids: string[] = [];
          for (let page = 1; page <= Math.floor(expected.length / 10) + 1; page += 1) {
            const answer = await ask(tool, { ...input, page, pageSize: 10 });
            expect(answer.total, JSON.stringify(input)).toBe(expected.length);
            ids.push(...rowsOf(answer).map(({ id }) => id));
          }
          expect([...ids].sort(), JSON.stringify(input)).toEqual([...expected].sort());
          // One order on every page: these entries share their time, so it is that of their IDs.
          if (!("sort" in input) && (tool === "query_orgs" || "excludeTags" in input)) {
            expect(ids, JSON.stringify(input)).toEqual([...expected].sort());
          }
          if (expected.length > 0) withRows += 1;
        }
      }
      return withRows;
    }

    const member = (n: number, all: boolean) => inNiche(n) && (all || !isPrivateMember(n));

    it("companies", async () => {
      const filters: Filter[] = [
        { input: { tag: "tea" }, fits: (n) => carries(n, "tea") },
        { input: { tags: ["tea"] }, fits: (n) => carries(n, "tea") },
        { input: { excludeTags: ["milk", "x"] }, fits: (n) => !carries(n, "milk") && !carries(n, "x") },
        { input: { stage: "prospect" }, fits: (n) => n % 2 === 1 },
        { input: { search: "y 1" }, fits: (n) => String(n).startsWith("1") },
        { input: { owner }, fits: (n) => n % 5 > 0 },
        { input: { followed: false }, fits: (n) => n % 3 !== 1 },
        { input: { nicheId }, fits: member },
        { input: { missing: ["domain"] }, fits: (n) => n % 3 === 0 },
      ];
      expect(await everyCombination("query_orgs", "o", filters, (n, all) => all || !isPrivate(n))).toBeGreaterThan(300);
    }, 60_000);

    it("contacts", async () => {
      const filters: Filter[] = [
        { input: { tags: ["tea"] }, fits: (n) => carries(n, "tea") },
        { input: { excludeTags: ["milk", "x"] }, fits: (n) => !carries(n, "milk") && !carries(n, "x") },
        { input: { funnelStage: "qualified" }, fits: (n) => n % 2 === 1 },
        { input: { search: "Person" }, fits: () => true },
        { input: { nicheId }, fits: member },
        { input: { missing: ["fit_score"] }, fits: (n) => n % 5 === 0 },
        { input: { sort: "fitScore" }, fits: () => true },
      ];
      // Only the numbered people are listed here.
      sqlite.prepare("update contacts set metadata = ? where id = ?").run('{"archived":1}', owner);
      expect(await everyCombination("query_contacts", "p", filters, () => true)).toBeGreaterThan(80);
    }, 60_000);
  });
});
