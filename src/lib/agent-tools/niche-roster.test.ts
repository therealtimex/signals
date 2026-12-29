import { beforeEach, describe, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { db, sqlite } from "@/lib/db/client";
import { createContactChannel } from "@/lib/db/queries/contact-channels";
import { archiveContact, createContact } from "@/lib/db/queries/contacts";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import { createIdentity } from "@/lib/db/queries/identities";
import { upsertNiche } from "@/lib/db/queries/niches";
import { createOrg } from "@/lib/db/queries/orgs";
import { contactEmployments, orgIdentities } from "@/lib/db/schema";
import { mergeOrgs } from "@/lib/orgs/dedupe/merge";
import { resetCoreTables } from "@/test/db";

type Input = Record<string, unknown>;
type Answer = { niche: { id: string } | null; counts: Record<string, number>; rows: (Input & { row: number; outcome: string })[]; note?: string };
type Scope = "shared" | "local_only";

let nicheId: string;
let jobs = 0;
const compare = (rows: Input[], more: Input = {}) => invokeAgentTool("query_cohort_reconciliation", { nicheId, rows, ...more }) as Promise<Answer>;
const one = async (row: Input, more?: Input) => (await compare([{ kind: "contact", ...row }], more)).rows[0]!;
const org = async (row: Input, more?: Input) => (await compare([{ kind: "org", ...row }], more)).rows[0]!;
const join = (srcType: "contact" | "org", srcId: string, scope?: Scope) =>
  upsertGraphEdge({ srcType, srcId, dstType: "niche", dstId: nicheId, edgeType: "belongs_to_niche", scope });
const mail = (contactId: string, value: string, scope: Scope = "shared") =>
  createContactChannel({ contactId, channelType: "email", value, scope, source: "test" });
const job = (contactId: string, orgId: string, more: { scope?: Scope; isCurrent?: boolean } = {}) =>
  db.insert(contactEmployments).values({ id: `job${jobs += 1}`, contactId, orgId, isCurrent: true, source: "test", ...more }).run();
const person = (name: string) => createContact({ name }).id;
/** `createOrg` gives the stored company back when the name is known: this stores another one with it. */
const namesake = (id: string, name: string, domain: string | null = null) => {
  sqlite.prepare("insert into orgs (id, name, domain) values (?, ?, ?)").run(id, name, domain);
  return id;
};
const hide = (table: "orgs" | "niches", id: string) => sqlite.prepare(`update ${table} set scope = 'local_only' where id = ?`).run(id);

describe("query_cohort_reconciliation (#748)", () => {
  beforeEach(() => {
    resetCoreTables();
    nicheId = upsertNiche({ name: "Tea fair" }).id;
  });

  describe("people", () => {
    it("finds a member by account, by address and name, and by name and company, and says what is missing", async () => {
      const ann = person("Ann Hill");
      createIdentity({ contactId: ann, platform: "x", platformUserId: "annhill" });
      mail(ann, "ann@example.com");
      job(ann, createOrg({ name: "Acme Ltd" }).id);
      join("contact", ann);
      const found = { outcome: "member", contactId: ann, name: "Ann Hill", missing: ["profile", "fit_score", "tags"] };
      const rows = [
        [{ platform: "x", platformHandle: "@annhill", name: "Somebody" }, ["account"]], [{ email: "ANN@example.com", name: "Ann Hill" }, ["address"]],
        [{ name: "Ann Hill", company: "acme" }, ["company"]], [{ contactId: ann }, ["id"]],
        [{ contactId: ann, platform: "x", platformUserId: "annhill", email: "ann@example.com", name: "Ann Hill" }, ["id", "account", "address"]],
      ] as const;
      for (const [row, foundBy] of rows) {
        expect(await one({ key: "17", ...row }), JSON.stringify(row)).toEqual({ row: 0, key: "17", ...found, foundBy });
      }
    });

    it("finds each row by the address that stands as the handle of a \"gmail\" account", async () => {
      const [ann, bob, cara] = [person("Ann Hill"), person("Bob Reed"), person("Cara Poe")];
      createIdentity({ contactId: cara, platform: "gmail", platformUserId: "c3", platformHandle: "cara@example.com" });
      createIdentity({ contactId: ann, platform: "gmail", platformUserId: "c1", platformHandle: "both@example.com" });
      createIdentity({ contactId: bob, platform: "gmail", platformUserId: "c2", platformHandle: "both@example.com" });
      const rows = [{ name: "Bob Reed", email: "both@example.com" }, { name: "Ann Hill", email: "both@example.com" }, { name: "Cara Poe", platform: "gmail", platformHandle: "cara@example.com" }, { name: "Ann Hill", email: "other@example.com" }];
      expect((await compare(rows.map((row) => ({ kind: "contact", ...row })))).rows.map(({ contactId, foundBy }) => [contactId, foundBy]))
        .toEqual([[bob, ["address"]], [ann, ["address"]], [cara, ["address"]], [undefined, undefined]]);
    });

    it("finds nobody by an address or a name alone", async () => {
      const ann = person("Ann Hill");
      mail(ann, "ann@example.com");
      expect(await one({ email: "ann@example.com", name: "Bob Reed" })).toEqual({ row: 0, outcome: "not_found" });
      expect(await one({ email: "other@example.com", name: "ann hill" })).toEqual({ row: 0, outcome: "not_found", possibleDuplicates: [ann] });
      expect(await one({ email: "ann@example.com" })).toMatchObject({ outcome: "invalid", problem: expect.stringContaining("or a name") });
    });

    it("names everybody who fits when nobody is clearly the one", async () => {
      const [first, second, other] = [person("Ann Hill"), person("Ann Hill"), person("Bob Reed")];
      const acme = createOrg({ name: "Acme" }).id;
      for (const id of [first, second]) job(id, acme);
      expect((await one({ name: "Ann Hill", company: "Acme" }))).toEqual({ row: 0, outcome: "several", contactIds: expect.arrayContaining([first, second]) });
      createIdentity({ contactId: first, platform: "x", platformUserId: "ann" });
      mail(other, "bob@example.com");
      expect(await one({ platform: "x", platformUserId: "ann", name: "Bob Reed", email: "bob@example.com" })).toEqual({ row: 0, outcome: "several", contactIds: [first, other] });
    });

    it("names everybody whose name fits at an address, and at a company only who works there now", async () => {
      const [ann, alice] = [person("Ann Hill"), person("Alice Hill")];
      for (const id of [ann, alice]) mail(id, "hill@example.com");
      expect(await one({ name: "A. Hill", email: "hill@example.com" })).toEqual({ row: 0, outcome: "several", contactIds: expect.arrayContaining([ann, alice]) });
      const [acme, other] = [createOrg({ name: "Acme" }).id, createOrg({ name: "Other" }).id];
      job(ann, acme, { isCurrent: false });
      job(ann, other);
      expect(await one({ name: "Ann Hill", company: "Acme" })).toEqual({ row: 0, outcome: "not_found", possibleDuplicates: [ann] });
      createIdentity({ contactId: ann, platform: "gmail", platformUserId: "ann@example.com" });
      expect(await one({ name: "Bob Reed", platform: "gmail", platformUserId: "ann@example.com" })).toEqual({ row: 0, outcome: "not_found" });
    });

    it("compares each row with the stored names, and create_contact completes a short one", async () => {
      const hill = person("Hill");
      mail(hill, "hill@example.com");
      const [alice, bob] = [{ kind: "contact", name: "Alice Hill", email: "hill@example.com" }, { kind: "contact", name: "Bob Hill", email: "hill@example.com" }];
      const found = { outcome: "not_member", contactId: hill, foundBy: ["address"] };
      expect((await compare([alice, bob])).rows).toMatchObject([{ ...found, name: "Hill" }, { ...found, name: "Hill" }]);
      expect(await invokeAgentTool("create_contact", { name: alice.name, email: alice.email })).toMatchObject({ id: hill });
      expect((await compare([alice, bob])).rows).toMatchObject([{ ...found, name: "Alice Hill" }, { outcome: "not_found" }]);
    });

    it("names at most 25 people with the same name", async () => {
      const ids = Array.from({ length: 26 }, () => person("Ann Hill"));
      const { possibleDuplicates } = await one({ name: "Ann Hill" });
      expect(possibleDuplicates).toHaveLength(25);
      expect(ids).toEqual(expect.arrayContaining(possibleDuplicates as string[]));
    });

    it("answers for an archived and a merged contact, and prefers one in use", async () => {
      const [ann, left, gone] = [person("Ann Hill"), person("Bob Reed"), person("Rob Reed")];
      createIdentity({ contactId: ann, platform: "x", platformUserId: "ann" });
      join("contact", ann);
      archiveContact(ann, "test");
      expect(await one({ platform: "x", platformUserId: "ann" })).toMatchObject({ outcome: "not_member", contactId: ann, archived: true });
      mergeContacts({ primaryContactId: left, secondaryContactIds: [gone] });
      expect(await one({ contactId: gone })).toMatchObject({ outcome: "not_member", contactId: gone, archived: true, mergedIntoContactId: left });
      const again = person("Ann Hill");
      mail(again, "ann@example.com");
      expect(await one({ platform: "x", platformUserId: "ann", email: "ann@example.com", name: "Ann Hill" })).toMatchObject({ outcome: "not_member", contactId: again, foundBy: ["address"] });
      expect(await one({ contactId: ann, email: "ann@example.com", name: "Ann Hill" })).toMatchObject({ outcome: "not_member", contactId: again, foundBy: ["address"] });
    });

    it("compares names only by the rules there are", async () => {
      const [ha, duc] = [person("Nguyễn Anh Hà"), person("Đinh Văn An")];
      const acme = createOrg({ name: "Đông Á" }).id;
      job(ha, acme);
      job(duc, acme);
      for (const name of ["Nguyễn Hà Anh", "Hà Nguyễn Anh", "Nguyen Anh Ha", "Anh Hà Nguyễn", "Dinh Van An", "DinhVanAn", "An Đinh Văn"]) {
        const row = { name, company: "Dong A" };
        const seen = await one(row);
        const made = await invokeAgentTool("create_contact", row) as { id?: string; contactId?: string; created?: boolean };
        const id = made.contactId ?? made.id;
        expect([name, seen.outcome === "not_found"]).toEqual([name, id !== ha && id !== duc]);
        if (seen.outcome !== "not_found") expect(seen.contactId).toBe(id);
        else archiveContact(id!, "test");
      }
    });
  });

  it("finds companies by domain and name, and what is left of a merged one", async () => {
    const [acme, other, gone] = [createOrg({ name: "Acme", domain: "acme.example" }).id, createOrg({ name: "Other" }).id, createOrg({ name: "Old Acme" }).id];
    join("org", acme);
    mergeOrgs({ primaryOrgId: acme, secondaryOrgIds: [gone] });
    expect(await org({ domain: "https://www.acme.example/about", name: "ACME" })).toEqual({ row: 0, outcome: "member", orgId: acme, foundBy: ["domain", "name"], name: "Acme", missing: [] });
    for (const row of [{ orgId: gone }, { name: "old  acme" }]) expect(await org(row)).toMatchObject({ outcome: "member", orgId: acme });
    expect(await org({ name: "Other" })).toMatchObject({ outcome: "not_member", orgId: other, missing: ["domain"] });
    expect(await org({ domain: "acme.example", name: "Other" })).toEqual({ row: 0, outcome: "several", orgIds: [acme, other] });
    expect(await org({ domain: "no domain", name: "Other" })).toMatchObject({ outcome: "not_member", problem: expect.stringContaining("domain") });
    expect(await org({ name: "Nobody" })).toEqual({ row: 0, outcome: "not_found" });
  });

  it("names what is left of a company after many merges in a row", async () => {
    const ids = Array.from({ length: 13 }, (_, n) => namesake(`merged-${n}`, `Merged ${n}`));
    for (let n = 0; n < 12; n += 1) mergeOrgs({ primaryOrgId: ids[n + 1]!, secondaryOrgIds: [ids[n]!] });
    for (const row of [{ orgId: ids[0] }, { name: "Merged 0" }]) expect(await org(row)).toMatchObject({ outcome: "not_member", orgId: ids[12] });
  });

  it("names every company with the name, unless the ID or the domain finds one of them", async () => {
    const [other, first] = [createOrg({ name: "Other" }).id, createOrg({ name: "Tea House" }).id];
    const [second, third] = [namesake("tea-2", " tea  house", "two.example"), namesake("tea-3", "TEA HOUSE")];
    join("org", second);
    expect((await compare([{ kind: "org", name: "Tea House" }])).counts).toMatchObject({ several: 1, not_member: 0 });
    expect(await org({ name: "Tea House" })).toEqual({ row: 0, outcome: "several", orgIds: [first, second, third] });
    expect(await org({ orgId: second, name: "Tea House" })).toMatchObject({ outcome: "member", orgId: second, foundBy: ["id", "name"] });
    expect(await org({ domain: "two.example", name: "Tea House" })).toMatchObject({ outcome: "member", orgId: second, foundBy: ["domain", "name"] });
    // The ID and the name, or the ID and the domain, lead to different companies.
    expect(await org({ orgId: other, name: "Tea House" })).toEqual({ row: 0, outcome: "several", orgIds: [other, first, second, third] });
    expect(await org({ orgId: first, domain: "two.example", name: "Tea House" })).toEqual({ row: 0, outcome: "several", orgIds: [first, second] });
    // What is left of merged companies counts once.
    mergeOrgs({ primaryOrgId: second, secondaryOrgIds: [third] });
    expect(await org({ name: "Tea House" })).toEqual({ row: 0, outcome: "several", orgIds: [first, second] });
    mergeOrgs({ primaryOrgId: second, secondaryOrgIds: [first] });
    expect(await org({ name: "Tea House" })).toMatchObject({ outcome: "member", orgId: second, foundBy: ["name"] });
  });

  it("looks at the companies of one name once, however many rows have it", async () => {
    createOrg({ name: "Tea House" });
    namesake("tea-2", "Tea House");
    const reads = async (count: number) => {
      const prepare = vi.spyOn(sqlite, "prepare");
      const { counts } = await compare(Array.from({ length: count }, () => ({ kind: "org", name: "Tea House" })));
      const all = prepare.mock.calls.length;
      prepare.mockRestore();
      expect(counts.several).toBe(count);
      return all;
    };
    expect(await reads(20)).toBe(await reads(1));
  });

  it("keeps the companies of two names in one call apart", async () => {
    const [acme, other] = [createOrg({ name: "Acme" }).id, createOrg({ name: "Other" }).id];
    const { rows } = await compare([{ kind: "org", name: "Acme" }, { kind: "org", name: "Other" }, { kind: "org", name: "ACME" }]);
    expect(rows.map(({ orgId }) => orgId)).toEqual([acme, other, acme]);
  });

  it("answers each row for itself and counts rows", async () => {
    const ann = person("Ann Hill");
    join("contact", ann);
    const { rows, counts } = await compare([
      { kind: "contact", contactId: ann }, { kind: "contact", contactId: ann }, { kind: "robot", name: "Ann Hill" }, { kind: "contact" }, { kind: "org", name: " " },
      { kind: "contact", platform: "myspace", platformUserId: "ann" }, { kind: "contact", platform: "myspace", name: "Bob Reed" }, { kind: "contact", contactId: "none", name: null },
    ]);
    expect(rows.map(({ row, outcome, problem }) => [row, outcome, typeof problem])).toEqual([
      [0, "member", "undefined"], [1, "member", "undefined"], [2, "invalid", "string"], [3, "invalid", "string"], [4, "invalid", "string"],
      [5, "invalid", "string"], [6, "not_found", "string"], [7, "not_found", "undefined"],
    ]);
    expect(counts).toEqual({ member: 2, not_member: 0, several: 0, not_found: 2, invalid: 4 });
  });

  it.each([[{ rows: [] }], [{ rows: Array.from({ length: 501 }, () => ({ kind: "org", name: "A" })) }], [{ rows: [{ kind: "contact", mail: "a@example.com" }] }]])("refuses a call with %o", async (more) => {
    await expect(compare([], more)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("repeats the key of a row, an empty one, too", async () => {
    const { rows } = await compare([
      { kind: "contact", name: "Ada", key: "" }, { kind: "contact", name: "Ada", key: "17" }, { kind: "contact", name: "Ada", key: " " },
      { kind: "contact", name: "Ada", key: null }, { kind: "contact", name: "Ada" }, { kind: "org", name: "Hill Ltd", key: "" }, { kind: "robot", key: "" },
    ]);
    expect(rows.map((row) => ("key" in row ? row.key : "none"))).toEqual(["", "17", " ", "none", "none", "", ""]);
  });

  it("answers invalid when what was sent can't be looked up", async () => {
    const invalid = { row: 0, outcome: "invalid", problem: expect.any(String) };
    expect(await org({ domain: "no domain" })).toEqual({ ...invalid, problem: expect.stringContaining("domain") });
    expect(await org({ domain: "no domain", name: "Nobody" })).toEqual({ row: 0, outcome: "not_found", problem: expect.stringContaining("domain") });
    expect(await org({ domain: "unknown.example" })).toEqual({ row: 0, outcome: "not_found" });
    expect(await one({ platform: "gmail", platformHandle: "ann@example.com" })).toEqual(invalid);
    expect(await one({ platform: "gmail", platformHandle: "ann@example.com", name: "Ann Hill" })).toEqual({ row: 0, outcome: "not_found" });
    expect(await one({ platform: "x", platformHandle: "ann" })).toEqual({ row: 0, outcome: "not_found" });
  });

  it("a member of another niche is none of this one", async () => {
    const ann = person("Ann Hill");
    upsertGraphEdge({ srcType: "contact", srcId: ann, dstType: "niche", dstId: upsertNiche({ name: "Coffee fair" }).id, edgeType: "belongs_to_niche" });
    expect(await one({ contactId: ann })).toMatchObject({ outcome: "not_member", contactId: ann });
  });

  it("counts the members that the report counts", async () => {
    const ids = Array.from({ length: 12 }, (_, n) => person(`Person ${n}`));
    ids.forEach((id, n) => { if (n % 3) join("contact", id, n % 4 ? "shared" : "local_only"); });
    archiveContact(ids[1]!, "test");
    sqlite.prepare("update contacts set metadata = ? where id = ?").run('{"platformActor":1}', ids[2]);
    for (const flag of [{}, { includeLocalOnly: true }]) {
      const report = await invokeAgentTool("query_niche_report", { nicheId, ...flag }) as { contacts: { total: number } };
      expect((await compare(ids.map((contactId) => ({ kind: "contact", contactId })), flag)).counts.member).toBe(report.contacts.total);
    }
  });

  describe("private entries", () => {
    /** The answers without the flag before and after a private entry is stored, and one with the flag. */
    async function unchanged(rows: Input[], store: () => void) {
      const before = JSON.stringify(await compare(rows));
      store();
      expect(JSON.stringify(await compare(rows))).toBe(before);
      return (await compare(rows, { includeLocalOnly: true })).rows;
    }

    it("a private address finds nobody, and decides nothing between two people", async () => {
      const [ann, bob] = [person("Ann Hill"), person("Ann B. Hill")];
      const row = { kind: "contact", email: "ann@example.com", name: "Ann Hill" };
      expect(await unchanged([row, { ...row, name: "Zed" }], () => mail(ann, "ann@example.com", "local_only"))).toMatchObject([{ outcome: "not_member", contactId: ann }, { outcome: "not_found" }]);
      mail(bob, "both@example.com");
      await unchanged([{ ...row, email: "both@example.com", name: "Ann B. Hill" }, { ...row, email: "both@example.com", name: "A. Hill" }], () => mail(ann, "both@example.com", "local_only"));
    });

    it("a private job, or a job at a private company, finds nobody", async () => {
      const [ann, bob] = [person("Ann Hill"), person("Bob Reed")];
      const [acme, quiet] = [createOrg({ name: "Acme" }).id, createOrg({ name: "Quiet" }).id];
      hide("orgs", quiet);
      const rows = [{ kind: "contact", name: "Hill Ann", company: "Acme" }, { kind: "contact", name: "Ann Hill", company: "Acme" }, { kind: "contact", name: "Bob Reed", company: "Quiet" }];
      expect((await unchanged(rows, () => { job(ann, acme, { scope: "local_only" }); job(bob, quiet); }))[1]).toMatchObject({ contactId: ann, foundBy: ["company"] });
    });

    it("a private company is unknown by ID, domain, name and account, and hides no shared one", async () => {
      const [first, left] = [createOrg({ name: "Acme", domain: "acme.example" }).id, createOrg({ name: "Left" }).id];
      hide("orgs", first);
      const rows = [{ kind: "org", orgId: first }, { kind: "org", domain: "acme.example" }, { kind: "org", name: "Acme" }];
      const nobody = { outcome: "not_found" };
      expect((await compare(rows)).rows.map(({ row: _row, ...rest }) => rest)).toEqual([nobody, nobody, nobody]);
      expect((await compare(rows, { includeLocalOnly: true })).rows.map(({ orgId }) => orgId)).toEqual([first, first, first]);
      sqlite.prepare("insert into orgs (id, name) values ('shared-acme', 'Acme')").run();
      expect(await org({ name: "Acme" })).toMatchObject({ outcome: "not_member", orgId: "shared-acme" });
      const gone = createOrg({ name: "Gone" }).id;
      mergeOrgs({ primaryOrgId: left, secondaryOrgIds: [gone] });
      hide("orgs", left);
      for (const row of [{ orgId: gone }, { name: "Gone" }]) expect(await org(row)).toEqual({ row: 0, ...nobody });
      // Beside a shared company, the row answers as if the other one weren't there.
      expect(await org({ orgId: gone, name: "Acme" })).toEqual(await org({ orgId: "no-such-id", name: "Acme" }));
      sqlite.prepare("insert into orgs (id, name) values ('shared-gone', 'Gone')").run();
      expect(await org({ name: "Gone" })).toMatchObject({ outcome: "not_member", orgId: "shared-gone", foundBy: ["name"] });
      // The ID leads to a private company of this name: it doesn't decide which one is meant.
      expect(await org({ orgId: gone, name: "Gone" })).toEqual(await org({ orgId: "no-such-id", name: "Gone" }));
      const row = { kind: "contact", platform: "x", platformUserId: "quiet" };
      await unchanged([row], () => { db.insert(orgIdentities).values({ id: "oi", orgId: first, platform: "x", platformUserId: "quiet" }).run(); });
    });

    it("a private company leads to no shared one, neither beside it nor after a merge", async () => {
      const [left, gone, quiet] = [createOrg({ name: "Left" }).id, createOrg({ name: "Gone" }).id, createOrg({ name: "Quiet", domain: "quiet.example" }).id];
      hide("orgs", quiet);
      expect(await org({ domain: "quiet.example", name: "Left" })).toEqual(await org({ domain: "unknown.example", name: "Left" }));
      hide("orgs", gone);
      mergeOrgs({ primaryOrgId: left, secondaryOrgIds: [gone] });
      for (const row of [{ orgId: gone }, { name: "Gone" }]) {
        expect(await org(row)).toEqual({ row: 0, outcome: "not_found" });
        expect(await org(row, { includeLocalOnly: true })).toMatchObject({ outcome: "not_member", orgId: left });
      }
    });

    it("a private company with the same name changes nothing, wherever it is stored", async () => {
      const early = createOrg({ name: "Early" }).id;
      const first = createOrg({ name: "Tea House" }).id;
      join("org", first);
      const rows = [{ kind: "org", name: "Tea House" }, { kind: "org", orgId: first, name: "Tea House" }, { kind: "org", domain: "quiet.example", name: "Tea House" }];
      const quiet = (id: string) => {
        namesake(id, "Tea House", `${id}.example`);
        hide("orgs", id);
      };
      const seen = await unchanged(rows, () => {
        hide("orgs", early);
        sqlite.prepare("update orgs set name = 'Tea House' where id = ?").run(early);
        quiet("quiet");
      });
      expect(seen.map(({ outcome, orgId, orgIds }) => [outcome, orgId ?? orgIds])).toEqual([["several", [early, first, "quiet"]], ["member", first], ["not_member", "quiet"]]);
      namesake("tea-2", "Tea House");
      expect(await org({ name: "Tea House" })).toEqual({ row: 0, outcome: "several", orgIds: [first, "tea-2"] });
      await unchanged(rows, () => quiet("quiet-2"));
    });

    it("a company that becomes private while the rows are read is unknown", async () => {
      const acme = createOrg({ name: "Acme" }).id;
      const prepare = sqlite.prepare.bind(sqlite);
      const change = vi.fn(() => hide("orgs", acme));
      const spy = vi.spyOn(sqlite, "prepare").mockImplementation((text: string) => {
        if (/^select "metadata" from "orgs"/.test(text) && change.mock.calls.length === 0) setImmediate(change);
        return prepare(text);
      });
      const other = namesake("acme-2", "Acme");
      const { rows: [row, named] } = await compare([{ kind: "org", orgId: acme }, { kind: "org", name: "Acme" }]);
      spy.mockRestore();
      expect(change).toHaveBeenCalled();
      expect(row).toEqual({ row: 0, outcome: "not_found" });
      expect(named).toEqual({ ...(await org({ name: "Acme" })), row: 1 });
      expect(named).toMatchObject({ orgId: other, foundBy: ["name"] });
    });

    it.each([[{ orgId: "gone", name: "Acme" }], [{ domain: "gone.example", name: "Acme" }], [{ orgId: "gone", name: "Other" }]])("answers %o like an unknown one when the company becomes private meanwhile", async (row) => {
      const [gone, acme, other] = [namesake("gone", "Acme", "gone.example"), namesake("acme", "Acme"), namesake("other", "Other")];
      const prepare = sqlite.prepare.bind(sqlite);
      const change = vi.fn(() => hide("orgs", gone));
      const spy = vi.spyOn(sqlite, "prepare").mockImplementation((text: string) => {
        if (/^select "metadata" from "orgs"/.test(text) && change.mock.calls.length === 0) setImmediate(change);
        return prepare(text);
      });
      const seen = await org(row);
      spy.mockRestore();
      expect(change).toHaveBeenCalled();
      expect(seen).toMatchObject({ outcome: "not_member", orgId: row.name === "Acme" ? acme : other, foundBy: ["name"] });
      expect(seen).toEqual(await org(row));
    });

    it("a private membership is none, and a private niche is an unknown one", async () => {
      const [ann, acme] = [person("Ann Hill"), createOrg({ name: "Acme" }).id];
      const rows = [{ kind: "contact", contactId: ann }, { kind: "org", orgId: acme }];
      const seen = await unchanged(rows, () => { join("contact", ann, "local_only"); join("org", acme, "local_only"); });
      expect(seen.map(({ outcome }) => outcome)).toEqual(["member", "member"]);
      hide("niches", nicheId);
      sqlite.prepare("update graph_edges set scope = 'shared'").run();
      expect(await compare(rows)).toEqual(await compare(rows, { nicheId: "no-such-id" }));
      expect((await compare(rows)).niche).toBeNull();
      expect(await compare(rows, { includeLocalOnly: true })).toMatchObject({ niche: { id: nicheId, scope: "local_only" }, counts: { member: 2 } });
    });

    it("a private address or job is missing", async () => {
      const ann = person("Ann Hill");
      await unchanged([{ kind: "contact", contactId: ann }], () => { mail(ann, "ann@example.com", "local_only"); job(ann, createOrg({ name: "Acme" }).id, { scope: "local_only" }); });
      expect((await one({ contactId: ann })).missing).toEqual(expect.arrayContaining(["email", "current_job"]));
      expect((await one({ contactId: ann }, { includeLocalOnly: true })).missing).not.toEqual(expect.arrayContaining(["email"]));
    });
  });

  it("finds people and companies beyond the first thousand", async () => {
    sqlite.transaction(() => {
      const [contact, company] = [sqlite.prepare("insert into contacts (id, name) values (?, ?)"), sqlite.prepare("insert into orgs (id, name) values (?, ?)")];
      for (let n = 1000; n < 3001; n += 1) { contact.run(`p${n}`, `Person ${n}`); company.run(`c${n}`, `Company ${n}`); }
    })();
    for (const n of [1000, 1999, 2000, 3000]) {
      expect(await one({ name: `Person ${n}` })).toEqual({ row: 0, outcome: "not_found", possibleDuplicates: [`p${n}`] });
      expect(await org({ name: `Company ${n}` })).toMatchObject({ outcome: "not_member", orgId: `c${n}` });
    }
  });

  it("lets other requests in while it compares many rows", async () => {
    const team = Array.from({ length: 40 }, (_, n) => person(`Ann Hill ${n}`));
    for (const id of team) mail(id, "team@example.com");
    const turns = async (count: number) => {
      let seen = 0; let over = false;
      const tick = () => { seen += 1; if (!over) setImmediate(tick); };
      setImmediate(tick);
      await compare(Array.from({ length: count }, (_, n) => ({ kind: "contact", name: `Bob Reed ${n}`, email: "team@example.com" })));
      over = true;
      return seen;
    };
    const few = await turns(1);
    expect(await turns(60)).toBeGreaterThan(few + 2);
  });

  it("takes the account before the company, the company before several at an address, and names companies in the order in which they were stored", async () => {
    const [ann, bob, other, gone] = [person("Ann Hill"), person("Bob Reed"), person("Bob Reed"), person("Bob Reed")];
    const acme = createOrg({ name: "Acme" }).id;
    job(bob, acme);
    createIdentity({ contactId: ann, platform: "x", platformUserId: "ann" });
    expect(await one({ platform: "x", platformUserId: "ann", name: "Bob Reed", company: "Acme" })).toMatchObject({ contactId: ann, foundBy: ["account"] });
    for (const id of [bob, other]) mail(id, "team@example.com");
    expect(await one({ name: "bob reed", email: "team@example.com" })).toMatchObject({ outcome: "several" });
    expect(await one({ name: "bob reed", email: "team@example.com", company: "Acme" })).toMatchObject({ contactId: bob, foundBy: ["company"] });
    archiveContact(gone, "test");
    expect((await one({ name: "Bob Reed" })).possibleDuplicates).not.toContain(gone);
    expect(await org({ name: "Acme" })).toMatchObject({ orgId: acme, foundBy: ["name"] });
    expect(await org({ name: "Acme" })).toEqual(await org({ orgId: "no-such-id", name: "Acme" }));
    namesake("0", "Acme");
    expect(await org({ name: "Acme" })).toEqual({ row: 0, outcome: "several", orgIds: [acme, "0"] });
  });

  it("names one person as several when somebody at the address isn't listed and the name doesn't say who it is", async () => {
    const [bob, actor] = [person("Bob Reed"), person("Reed Bot")];
    sqlite.prepare("update contacts set metadata = json_object('platformActor', 1) where id = ?").run(actor);
    for (const id of [bob, actor]) mail(id, "bob@example.com");
    join("contact", bob);
    const { rows, counts } = await compare([{ kind: "contact", name: "bob@example.com", email: "bob@example.com" }, { kind: "contact", name: "Bob Reed", email: "bob@example.com" }]);
    expect(rows[0]).toEqual({ row: 0, outcome: "several", contactIds: [bob] });
    expect(rows[1]).toMatchObject({ outcome: "member", contactId: bob, foundBy: ["address"] });
    expect(counts).toMatchObject({ member: 1, several: 1 });
  });

  it("names possible duplicates with the same words at the company first, and then the newest with the same name", async () => {
    const [mixed, older, newer] = [person("Nguyễn Anh Hà"), person("Nguyễn Hà Anh"), person("Nguyễn Hà Anh")];
    job(mixed, createOrg({ name: "Acme" }).id);
    sqlite.prepare("update contacts set created_at = created_at + 60 where id = ?").run(newer);
    expect(await one({ name: "Nguyễn Hà Anh", company: "Acme" })).toEqual({ row: 0, outcome: "not_found", possibleDuplicates: [mixed, newer, older] });
  });

  it("follows create_contact with a name that names nobody, and with two people of one name at an address", async () => {
    const [bob, nobody] = [person("Bob Reed"), person("Unknown")];
    mail(bob, "bob@example.com");
    mail(nobody, "info@example.com");
    expect(await one({ name: "bob@example.com", email: "bob@example.com" })).toMatchObject({ contactId: bob, foundBy: ["address"] });
    expect(await one({ name: "Zed King", email: "info@example.com" })).toMatchObject({ contactId: nobody, foundBy: ["address"] });
    const newer = person("Bob Reed");
    sqlite.prepare("update contacts set created_at = created_at + 60 where id = ?").run(newer);
    mail(newer, "bob@example.com");
    join("contact", bob);
    expect(await one({ name: "Bob Reed", email: "bob@example.com" })).toMatchObject({ outcome: "not_member", contactId: newer, foundBy: ["address"] });
  });

  it("goes through all people, accounts and companies once, however many rows there are", async () => {
    const rows = (count: number) => Array.from({ length: count }, (_, n) => (n % 2
      ? { kind: "org", name: `Company ${n}`, domain: `c${n}.example` }
      : { kind: "contact", name: `Person ${n}`, email: "all@example.com", company: "Acme", platform: "x", platformUserId: `p${n}` }));
    const ann = person("Person 2");
    mail(ann, "all@example.com");
    const scans = async (count: number) => {
      const prepare = vi.spyOn(sqlite, "prepare");
      await compare(rows(count));
      const texts = prepare.mock.calls.map(([text]) => text);
      prepare.mockRestore();
      return texts.filter((text) => /^\s*(select|with)/i.test(text)).filter((text) => {
        const args = Array.from({ length: text.match(/\?/g)?.length ?? 0 }, () => "[]");
        return (sqlite.prepare(`EXPLAIN QUERY PLAN ${text}`).all(...args) as { detail: string }[]).some(({ detail }) => /^SCAN (?!json_each|CONSTANT)|^SEARCH .*\(platform=\?\)$/.test(detail));
      }).length;
    };
    const few = await scans(4);
    expect(await scans(40)).toBe(few);
    expect(few).toBeLessThan(5);
  });
});
