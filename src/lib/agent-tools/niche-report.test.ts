import { beforeEach, describe, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db, sqlite } from "@/lib/db/client";
import { createContactChannel } from "@/lib/db/queries/contact-channels";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { archiveContact, createContact } from "@/lib/db/queries/contacts";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import { createIdentity } from "@/lib/db/queries/identities";
import { upsertNiche } from "@/lib/db/queries/niches";
import { createOrg } from "@/lib/db/queries/orgs";
import { contactChannels, contactEmployments, contactIdentities, contacts, graphEdges, orgs } from "@/lib/db/schema";
import { mergeOrgs } from "@/lib/orgs/dedupe/merge";
import { resetCoreTables } from "@/test/db";

type Row = Record<string, unknown> & { id: string };
type List = { total: number; contacts: Row[]; orgs: Row[]; note?: string };
type Members = { contacts: number; companies: number };
type Report = {
  niche: Row | null;
  contacts: { total: number; accounts: Record<string, number>; fit: Record<string, number>; missing: Record<string, number> };
  companies: { total: number; member: number; employer: number; missing: { domain: number } };
  tags: { tag: string; contacts: number }[]; tagCount: number;
  memberships: { contacts: number; companies: number; sourceCount: number; withoutSource: Members; sources: ({ source: string } & Members)[] };
  evidence: Record<string, Record<string, { total: number; withPage: number }>>; evidenceNote: string; note?: string;
};

const CONTACT_GAPS = ["account", "current_job", "email", "profile", "fit_score", "tags"];

const ask = <T>(tool: string, input: object) => invokeAgentTool(tool, input) as Promise<T>;
const report = (input: object) => ask<Report>("query_niche_report", input);
const people = (input: object) => ask<List>("query_contacts", input);
const companies = (input: object) => ask<List>("query_orgs", input);
const names = async (input: object) => (await companies(input)).orgs.map(({ name, inNiche }) => [name, inNiche]).sort();
const hide = (table: string, id: string) => sqlite.prepare(`update ${table} set scope = 'local_only' where id = ?`).run(id);
const join = (srcType: "contact" | "org", srcId: string, nicheId: string, scope?: "local_only") =>
  upsertGraphEdge({ srcType, srcId, dstType: "niche", dstId: nicheId, edgeType: "belongs_to_niche", scope }).id;
const job = (contactId: string, orgId: string, more: object = {}) => createContactEmployment({ contactId, orgId, source: "test", ...more }).id;
const email = (contactId: string, scope: "shared" | "local_only" = "shared") =>
  createContactChannel({ contactId, channelType: "email", value: `${contactId}@example.com`, scope, source: "test" });

let nicheId: string;
const member = (name = "Ann One", data: object = {}) => {
  const { id } = createContact({ name, ...data });
  join("contact", id, nicheId);
  return id;
};

/** Every page of a list, companies with 5 on a page; no row may come twice. */
async function allIds(tool: "query_contacts" | "query_orgs", input: object): Promise<string[]> {
  const ids: string[] = [];
  const pageSize = tool === "query_orgs" ? 5 : 100;
  for (let page = 1; ; page += 1) {
    const answer = await ask<List>(tool, { ...input, page, pageSize });
    const rows = answer.contacts ?? answer.orgs;
    ids.push(...rows.map(({ id }) => id));
    for (const { inNiche } of answer.orgs ?? []) expect([["member"], ["employer"], ["member", "employer"]]).toContainEqual(inNiche);
    if (rows.length < pageSize) {
      expect(new Set(ids).size).toBe(answer.total);
      expect(ids).toHaveLength(answer.total);
      return ids;
    }
  }
}

/** 450 invented people, 30 companies and every form of private entry, written directly and in one second. */
function fillNiche() {
  const pick = (index: number, every: number) => index % every === 0;
  const scope = (index: number, every: number) => (pick(index, every) ? "local_only" as const : "shared" as const);
  db.transaction((tx) => {
    for (let n = 0; n < 30; n += 1) {
      tx.insert(orgs).values({ id: `o${n}`, name: `Company ${n}`, domain: pick(n, 3) ? null : `c${n}.example`, scope: scope(n, 7) }).run();
      if (pick(n, 4)) tx.insert(graphEdges).values({ id: `oe${n}`, edgeType: "belongs_to_niche", srcType: "org", srcId: `o${n}`, dstType: "niche", dstId: nicheId, scope: scope(n, 8) }).run();
    }
    for (let n = 0; n < 450; n += 1) {
      const id = `p${(n * 7919) % 450}`;
      tx.insert(contacts).values({
        id, name: `Person ${n}`, createdAt: 1_700_000_000, tags: pick(n, 6) ? "[]" : JSON.stringify(["all", `t${n % 60}`]),
        ...(pick(n, 4) ? {} : { fitScore: n % 100, fitTier: (["A", "B", "C", "unknown"] as const)[n % 4] }),
        metadata: JSON.stringify(pick(n, 45) ? { archived: 1 } : pick(n, 5) ? { contactProfile: { headline: "Cook" } } : {}),
      }).run();
      tx.insert(graphEdges).values({ id: `e${n}`, edgeType: "belongs_to_niche", srcType: "contact", srcId: id, dstType: "niche", dstId: nicheId, scope: scope(n, 11) }).run();
      if (n % 3 > 0) tx.insert(contactIdentities).values({ id: `i${n}`, contactId: id, platform: n % 2 ? "x" : "linkedin", platformUserId: id, bio: pick(n, 7) ? "Likes tea" : " \n" }).run();
      if (n % 5 > 0) tx.insert(contactEmployments).values({ id: `j${n}`, contactId: id, orgId: `o${n % 30}`, isCurrent: n % 9 > 0, scope: scope(n, 13), source: "test" }).run();
      if (n % 4 > 1) tx.insert(contactChannels).values({ id: `h${n}`, contactId: id, channelType: "email", value: `${id}@example.com`, valueNormalized: `${id}@example.com`, scope: scope(n, 2), source: "test" }).run();
    }
  });
}

describe("the companies, gaps and counts of a niche (#748)", () => {
  beforeEach(() => {
    resetCoreTables();
    nicheId = upsertNiche({ name: "Tea fair" }).id;
  });

  describe("query_orgs with nicheId", () => {
    it("lists each company once and says how it belongs to the niche", async () => {
      const [own, both, employer, past, elsewhere] = ["Own", "Both", "Employer", "Past", "Elsewhere"].map((name) => createOrg({ name }).id);
      const [ann, bob] = [member("Ann"), member("Bob")];
      for (const id of [own!, both!]) join("org", id, nicheId);
      for (const id of [ann, bob]) job(id, employer!);
      job(ann, both!);
      job(ann, past!, { isCurrent: false });
      job(createContact({ name: "Not a member" }).id, elsewhere!);
      join("org", elsewhere!, upsertNiche({ name: "Coffee fair" }).id);

      expect(await names({ nicheId })).toEqual([["Both", ["member", "employer"]], ["Employer", ["employer"]], ["Own", ["member"]]]);
      expect(await names({ nicheId, nicheLink: "member" })).toEqual([["Both", ["member", "employer"]], ["Own", ["member"]]]);
      expect(await names({ nicheId, nicheLink: "employer" })).toEqual([["Both", ["member", "employer"]], ["Employer", ["employer"]]]);
      expect(await names({ nicheId, search: "ow" })).toEqual([["Own", ["member"]]]);
      expect((await report({ nicheId })).companies).toMatchObject({ total: 3, member: 2, employer: 2 });
    });

    it("lists those without a domain, and no company that was merged into another", async () => {
      const [kept, merged, named] = [createOrg({ name: "Kept" }), createOrg({ name: "Kept too" }), createOrg({ name: "Named", domain: "named.example" })];
      for (const { id } of [kept, merged, named]) join("org", id, nicheId);
      expect(await names({ nicheId, missing: ["domain"] })).toHaveLength(2);
      mergeOrgs({ primaryOrgId: kept.id, secondaryOrgIds: [merged.id] });
      // A merge moves what belongs to the company. These come in later.
      join("org", merged.id, nicheId);
      job(member(), merged.id);
      expect(await names({ nicheId, missing: ["domain"] })).toEqual([["Kept", ["member"]]]);
      expect((await report({ nicheId })).companies).toEqual({ total: 2, member: 2, employer: 0, missing: { domain: 1 } });
    });

    it("has no inNiche and no note without it", async () => {
      createOrg({ name: "Acme" });
      const answer = await companies({});
      expect(Object.keys(answer)).toEqual(["total", "orgs"]);
      expect(answer.orgs[0]).not.toHaveProperty("inNiche");
    });
  });

  it("finds each value where it can be stored", async () => {
    const orgId = createOrg({ name: "Acme" }).id;
    const bare = member("Bare");
    const cases: Record<string, (id: string) => unknown> = {
      account: (contactId) => createIdentity({ contactId, platform: "x", platformUserId: "a" }),
      current_job: (id) => job(id, orgId),
      email: (id) => email(id),
      profile: (contactId) => createIdentity({ contactId, platform: "linkedin", platformUserId: "b", bio: "Likes tea" }),
      fit_score: (id) => sqlite.prepare("update contacts set fit_score = 0, fit_tier = 'C' where id = ?").run(id),
      tags: (id) => sqlite.prepare("update contacts set tags = '[\"tea\"]' where id = ?").run(id),
    };
    expect(Object.keys(cases)).toEqual([...CONTACT_GAPS]);
    for (const [gap, give] of Object.entries(cases)) {
      const id = member(`Has ${gap}`);
      expect((await people({ nicheId, missing: [gap] })).contacts.map((row) => row.id)).toContain(id);
      give(id);
      const lacking = (await people({ nicheId, missing: [gap] })).contacts.map((row) => row.id);
      expect(lacking).toContain(bare);
      expect(lacking).not.toContain(id);
    }
    const onlyHeadline = member("Headline", { metadata: JSON.stringify({ contactProfile: { headline: "Cook" } }) });
    const pastJob = member("Past");
    job(pastJob, orgId, { isCurrent: false });
    const spaces = member("Spaces");
    createIdentity({ contactId: spaces, platform: "x", platformUserId: "c" });
    sqlite.prepare("update contact_identities set headline = '', bio = ' ' || char(10, 9) where contact_id = ?").run(spaces);
    createContactChannel({ contactId: spaces, channelType: "phone", value: "+4930123456", source: "test" });
    const text = member("Text for tags");
    sqlite.prepare("update contacts set tags = 'tea, cake' where id = ?").run(text);
    const ids = async (missing: string[]) => (await people({ nicheId, missing })).contacts.map((row) => row.id);
    expect(await ids(["profile"])).not.toContain(onlyHeadline);
    expect(await ids(["profile", "email"])).toContain(spaces);
    expect(await ids(["current_job"])).toContain(pastJob);
    expect(await ids(["tags"])).toContain(text);
    // Each of these alone is a profile.
    const accountHeadline = member("Headline of an account");
    createIdentity({ contactId: accountHeadline, platform: "x", platformUserId: "d", headline: "Cook" });
    const onlyBio = member("Bio", { metadata: JSON.stringify({ contactProfile: { bio: "Likes tea" } }) });
    // Values that are no text count neither as a profile nor as a tag.
    const numbers = member("Numbers", { tags: "[7]", metadata: JSON.stringify({ contactProfile: { headline: 7, bio: 7 } }) });
    expect(await ids(["profile"])).not.toContain(accountHeadline);
    expect(await ids(["profile"])).not.toContain(onlyBio);
    expect(await ids(["profile", "tags"])).toContain(numbers);
    // All listed values must be missing.
    expect(await ids(["current_job", "profile"])).toContain(pastJob);
    expect(await ids(["current_job", "profile"])).not.toContain(onlyHeadline);
    const noX = (await people({ nicheId, missingPlatform: "x" })).contacts.map((row) => row.name);
    expect(noX).toContain("Has profile");
    expect(noX).not.toContain("Has account");
  });

  it.each([{}, { includeLocalOnly: true }])("the counts are the rows of the lists, with %o", async (flag) => {
    fillNiche();
    const input = { nicheId, ...flag };
    const answer = await report(input);
    const { contacts: { total, accounts, fit, missing }, companies: orgCounts } = answer;

    expect(await allIds("query_contacts", input)).toHaveLength(total);
    for (const [gap, count] of Object.entries(missing)) {
      expect(count, gap).toBeGreaterThan(0);
      expect(await allIds("query_contacts", { ...input, missing: [gap] }), gap).toHaveLength(count);
    }
    for (const [platform, count] of Object.entries(accounts)) {
      expect(await allIds("query_contacts", { ...input, platform })).toHaveLength(count);
      expect(await allIds("query_contacts", { ...input, missingPlatform: platform })).toHaveLength(total - count);
    }
    expect(Object.keys(accounts)).toEqual(["linkedin", "x"]);
    for (const [fitTier, count] of Object.entries(fit)) expect(await allIds("query_contacts", { ...input, fitTier })).toHaveLength(count);
    expect(Object.values(fit).reduce((sum, count) => sum + count, missing.fit_score!)).toBe(total);
    expect(await allIds("query_orgs", input)).toHaveLength(orgCounts.total);
    expect(orgCounts.missing.domain).toBeGreaterThan(0);
    expect(await allIds("query_orgs", { ...input, missing: ["domain"] })).toHaveLength(orgCounts.missing.domain);
    for (const nicheLink of ["member", "employer"] as const) {
      expect(await allIds("query_orgs", { ...input, nicheLink })).toHaveLength(orgCounts[nicheLink]);
    }

    expect(answer.tags).toHaveLength(50);
    const frequencies = answer.tags.map(({ contacts: count }) => count);
    expect(frequencies).toEqual([...frequencies].sort((a, b) => b - a));
    expect(new Set(frequencies).size).toBeGreaterThan(2);
    expect(answer.tagCount).toBeGreaterThan(50);
    for (const { tag, contacts: count } of answer.tags.slice(0, 5)) {
      expect(await allIds("query_contacts", { ...input, tags: [tag] })).toHaveLength(count);
    }
    const audit = await ask<{ contacts: number; counts: unknown }>("audit_contact_evidence", input);
    expect(answer.evidence).toEqual(audit.counts);
    expect(audit.contacts).toBe(total);
  });

  it("leaves out archived people and platform actors, and counts one person of two accounts once", async () => {
    const ann = member("Ann");
    for (const platformUserId of ["one", "two"]) createIdentity({ contactId: ann, platform: "x", platformUserId });
    const archived = createContact({ name: "Archived" }).id;
    archiveContact(archived, "test");
    join("contact", archived, nicheId);
    member("Actor", { metadata: JSON.stringify({ platformActor: 1 }) });
    expect((await report({ nicheId })).contacts).toMatchObject({ total: 1, accounts: { x: 1 } });
  });

  it("counts a person once for a tag that is stored twice, and a domain of spaces as none", async () => {
    member("Ann", { tags: JSON.stringify(["tea", "tea"]) });
    const { id } = createOrg({ name: "Acme" });
    join("org", id, nicheId);
    sqlite.prepare("update orgs set domain = ' ' || char(9) where id = ?").run(id);
    const answer = await report({ nicheId });
    expect(answer).toMatchObject({ tags: [{ tag: "tea", contacts: 1 }], tagCount: 1, companies: { missing: { domain: 1 } } });
    expect(await names({ nicheId, missing: ["domain"] })).toEqual([["Acme", ["member"]]]);
  });

  it("counts a tag with spaces around it as the same tag, and one of only spaces as none", async () => {
    for (const tags of [["tea"], [" tea "], ["\u00a0tea\n", "tea"], [" ", ""], []]) member("Ann", { tags: JSON.stringify(tags) });
    expect(await report({ nicheId })).toMatchObject({ tags: [{ tag: "tea", contacts: 3 }], tagCount: 1, contacts: { missing: { tags: 2 } } });
    expect(await allIds("query_contacts", { nicheId, tags: ["tea"] })).toHaveLength(3);
    expect(await allIds("query_contacts", { nicheId, missing: ["tags"] })).toHaveLength(2);
  });

  it("memberCount of query_niches is the people and the member companies of the report", async () => {
    fillNiche();
    const elsewhere = upsertNiche({ name: "Coffee fair" }).id;
    join("contact", createContact({ name: "Elsewhere" }).id, elsewhere);
    join("org", createOrg({ name: "Elsewhere" }).id, elsewhere);
    const archived = member("Archived");
    archiveContact(archived, "test");
    member("Actor", { metadata: JSON.stringify({ platformActor: 1 }) });
    const [kept, merged] = ["Kept", "Kept too"].map((name) => createOrg({ name }).id);
    mergeOrgs({ primaryOrgId: kept!, secondaryOrgIds: [merged!] });
    join("org", merged!, nicheId);
    const counts = [];
    for (const flag of [{}, { includeLocalOnly: true }]) {
      const { contacts, companies } = await report({ nicheId, ...flag });
      const { niches: [niche] } = await ask<{ niches: { memberCount: number }[] }>("query_niches", { id: nicheId, ...flag });
      expect(niche!.memberCount).toBe(contacts.total + companies.member);
      counts.push(niche!.memberCount);
    }
    expect(counts[0]).toBeGreaterThan(0);
    expect(counts[1]).toBeGreaterThan(counts[0]!);
  });

  it("query_niches lets other requests in after each niche", async () => {
    for (const name of ["Coffee fair", "Milk fair", "Water fair"]) upsertNiche({ name });
    let turns = 0;
    let isDone = false;
    const others = () => { turns += 1; if (!isDone) setImmediate(others); };
    setImmediate(others);
    const { niches } = await ask<{ niches: object[] }>("query_niches", {});
    isDone = true;
    expect(niches.length).toBeGreaterThanOrEqual(4);
    expect(turns).toBeGreaterThanOrEqual(niches.length);
  });

  describe("where memberships come from", () => {
    const from = (source: string | undefined, srcType: "contact" | "org", srcId: string, dstId = nicheId) =>
      upsertGraphEdge({ srcType, srcId, dstType: "niche", dstId, edgeType: "belongs_to_niche", source });
    const person = (source?: string) => from(source, "contact", createContact({ name: "Ann One" }).id).srcId;
    const company = (source?: string) => from(source, "org", createOrg({ name: `Company ${source}` }).id).srcId;
    const sources = async (flag: object = {}) => (await report({ nicheId, ...flag })).memberships;

    it("counts people and companies for each stored source, and those without one", async () => {
      for (const source of ["import", "import", "import", "agent", "persona:run-1", undefined, "", " \n"]) person(source);
      company("agent");
      company();
      const answer = await report({ nicheId });
      expect(answer.memberships).toEqual({
        contacts: 8, companies: 2, sourceCount: 3, withoutSource: { contacts: 3, companies: 1 },
        sources: [
          { source: "import", contacts: 3, companies: 0 }, { source: "agent", contacts: 1, companies: 1 },
          { source: "persona:run-1", contacts: 1, companies: 0 },
        ],
      });
      expect(answer).toMatchObject({ contacts: { total: 8 }, companies: { member: 2 } });
    });

    it("counts only the membership of this niche, and no employer without one", async () => {
      const ann = person("import");
      from("other", "contact", ann, upsertNiche({ name: "Coffee fair" }).id);
      const orgId = createOrg({ name: "Acme" }).id;
      job(ann, orgId);
      expect(await sources()).toMatchObject({ contacts: 1, companies: 0, sources: [{ source: "import", contacts: 1, companies: 0 }] });
    });

    it("counts the people and companies that the report counts", async () => {
      const [archived, kept, merged] = [person("old"), createOrg({ name: "Kept" }).id, createOrg({ name: "Kept too" }).id];
      archiveContact(archived, "test");
      from("old", "contact", archived);
      from("old", "contact", createContact({ name: "Actor", metadata: JSON.stringify({ platformActor: 1 }) }).id);
      mergeOrgs({ primaryOrgId: kept, secondaryOrgIds: [merged] });
      from("old", "org", merged);
      expect(await sources()).toEqual({ contacts: 0, companies: 0, sourceCount: 0, withoutSource: { contacts: 0, companies: 0 }, sources: [] });
    });

    it("names the source that a later upsert_edge gave", async () => {
      const id = person("import");
      await ask("upsert_edge", { srcType: "contact", srcId: id, dstType: "niche", dstId: nicheId, edgeType: "belongs_to_niche" });
      expect(await sources()).toMatchObject({ sources: [{ source: "agent", contacts: 1, companies: 0 }] });
    });

    it("lists the 50 most frequent, those with equal counts by name, and counts all", async () => {
      for (let n = 0; n < 60; n += 1) person(`run-${String(n).padStart(2, "0")}`);
      person("run-59");
      const answer = await sources();
      expect(answer).toMatchObject({ contacts: 61, sourceCount: 60 });
      expect(answer.sources.map(({ source }) => source)).toEqual(["run-59", ...Array.from({ length: 49 }, (_, n) => `run-${String(n).padStart(2, "0")}`)]);
    });

    it.each([{}, { includeLocalOnly: true }])("adds up to the members of the export, with %o", async (flag) => {
      fillNiche();
      sqlite.prepare("update graph_edges set source = case rowid % 4 when 0 then null when 1 then 'import' when 2 then 'agent' else 'persona:r' || (rowid % 5) end").run();
      const answer = await report({ nicheId, ...flag });
      const { contacts, companies: orgCount, withoutSource, sources: listed } = answer.memberships;
      expect([contacts, orgCount]).toEqual([answer.contacts.total, answer.companies.member]);
      const counts: Record<string, { contacts: number; companies: number }> = {};
      for (let cursor: string | undefined; ;) {
        const page = await ask<{ members: { kind: string; membership: { source: string | null } | null }[]; nextCursor?: string }>("export_niche_members", { nicheId, ...flag, cursor });
        for (const { kind, membership } of page.members) {
          if (!membership) continue;
          const count = counts[membership.source ?? ""] ??= { contacts: 0, companies: 0 };
          count[kind === "contact" ? "contacts" : "companies"] += 1;
        }
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      const { "": none, ...named } = counts;
      expect(withoutSource).toEqual(none);
      expect(Object.fromEntries(listed.map(({ source, ...count }) => [source, count]))).toEqual(named);
      expect(listed.length).toBeGreaterThan(3);
    });
  });

  describe("private entries", () => {
    const answers = async (id: string, flag: object = {}) => JSON.stringify([
      await report({ nicheId: id, ...flag }), await companies({ nicheId: id, ...flag }),
      ...await Promise.all(CONTACT_GAPS.map((gap) => people({ nicheId: id, missing: [gap], ...flag }).then(
        // The score of a profile is a value of its own, that these counts and filters don't use.
        ({ contacts: rows, ...rest }) => ({ ...rest, ids: rows.map((row) => row.id) })))),
      await companies({ nicheId: id, missing: ["domain"], ...flag }),
    ]);

    it("change no answer without the flag, and count with it", async () => {
      const [ann, orgId, hidden] = [member("Ann"), createOrg({ name: "Acme", domain: "acme.example" }).id, createOrg({ name: "Hidden" }).id];
      job(ann, orgId);
      const bob = member("Bob");
      const outsider = createContact({ name: "Outsider" }).id;
      hide("orgs", hidden);
      const entries: [string, () => unknown][] = [
        ["an email address", () => email(bob, "local_only")],
        ["a job", () => job(bob, orgId, { scope: "local_only" })],
        ["a job at a company of its own", () => job(bob, createOrg({ name: "Other" }).id, { scope: "local_only" })],
        ["a shared job at a private company", () => job(bob, hidden)],
        ["a membership of a person", () => join("contact", outsider, nicheId, "local_only")],
        ["a membership of a company", () => join("org", createOrg({ name: "Third" }).id, nicheId, "local_only")],
        ["a shared membership of a private company", () => join("org", hidden, nicheId)],
      ];
      for (const [name, add] of entries) {
        const [without, withFlag] = [await answers(nicheId), await answers(nicheId, { includeLocalOnly: true })];
        add();
        expect(await answers(nicheId), name).toBe(without);
        expect(await answers(nicheId, { includeLocalOnly: true }), name).not.toBe(withFlag);
      }
      const all = await report({ nicheId, includeLocalOnly: true });
      expect(all).toMatchObject({ contacts: { total: 3, missing: { email: 2, current_job: 1 } }, companies: { total: 4, member: 2, employer: 3 } });
      expect(all).not.toHaveProperty("note");
    });

    it("a private niche answers as one that isn't there", async () => {
      const orgId = createOrg({ name: "Acme" }).id;
      job(member(), orgId);
      join("org", orgId, nicheId);
      hide("niches", nicheId);
      expect(await answers(nicheId)).toBe(await answers("no-such-niche"));
      expect(await report({ nicheId })).toMatchObject({ niche: null, contacts: { total: 0 }, companies: { total: 0 } });
      expect(await report({ nicheId, includeLocalOnly: true })).toMatchObject({ niche: { id: nicheId, scope: "local_only" }, contacts: { total: 1 }, companies: { total: 1 } });
    });

    it.each(["query_niche_report", "query_orgs"])("%s leaves out a company that becomes private while it is read", async (tool) => {
      const [first, second] = ["First", "Second"].map((name) => createOrg({ name }).id);
      for (const id of [first!, second!]) join("org", id, nicheId);
      job(member(), first!);
      const prepare = sqlite.prepare.bind(sqlite);
      const change = vi.fn(() => hide("orgs", first!));
      // After the last of the companies' IDs are read, and before their rows are.
      const spy = vi.spyOn(sqlite, "prepare").mockImplementation((text: string) => {
        if (/SELECT DISTINCT "orgs"/.test(text)) setImmediate(change);
        return prepare(text);
      });
      const answer = await ask<Report & List>(tool, { nicheId, ...(tool === "query_orgs" ? { missing: ["domain"] } : {}) });
      spy.mockRestore();
      expect(change).toHaveBeenCalledOnce();
      if (tool === "query_orgs") expect(answer).toMatchObject({ total: 1, orgs: [{ id: second }] });
      else expect(answer.companies).toEqual({ total: 1, member: 1, employer: 0, missing: { domain: 1 } });
    });

    it("the note says what missing means, whether or not something is left out", async () => {
      member();
      const meaning = "not that the person has none";
      expect((await report({ nicheId })).note).toContain(meaning);
      expect((await people({ missing: ["email"] })).note).toContain(meaning);
      expect((await people({ nicheId, missing: ["email"] })).note).toContain(meaning);
      expect((await companies({ nicheId })).note).toContain("left out");
      expect(await people({ missing: ["email"], includeLocalOnly: true })).not.toHaveProperty("note");
      expect((await report({ nicheId })).evidenceNote).toContain("not that the value is wrong");
    });
  });

  it("an archived niche answers with its status", async () => {
    member();
    upsertNiche({ id: nicheId, name: "Tea fair", status: "archived" });
    expect(await report({ nicheId })).toMatchObject({ niche: { id: nicheId, status: "archived" }, contacts: { total: 1 } });
    expect((await report({ nicheId })).niche).not.toHaveProperty("scope");
  });

  it.each([
    ["query_contacts", { missing: ["mail"] }], ["query_contacts", { missing: "email" }], ["query_contacts", { missing: [] }],
    ["query_contacts", { missingPlatform: "nowhere" }], ["query_orgs", { missing: ["website"] }],
    ["query_orgs", { nicheLink: "member" }], ["query_orgs", { nicheId: "n", nicheLink: "owner" }],
    ["query_niche_report", {}], ["query_niche_report", { nicheId: "n", missing: ["email"] }],
  ])("%s refuses %o", async (tool, input) => {
    await expect(ask(tool, input)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("query_contacts and query_orgs look for no gap and keep their order when none is asked for", async () => {
    member();
    createOrg({ name: "Acme" });
    const prepare = vi.spyOn(sqlite, "prepare");
    await people({ nicheId, tags: ["tea"] });
    await companies({ followed: false });
    const lists = prepare.mock.calls.map(([text]) => text).filter((text) => / limit \?/.test(text));
    prepare.mockRestore();
    expect(lists.filter((text) => /not exists|trim\(coalesce/i.test(text))).toEqual([]);
    expect(lists.map((text) => text.match(/order by .*/)![0])).toEqual([
      'order by "contacts"."is_self" desc, "contacts"."created_at" desc, "contacts"."id" asc limit ?',
      'order by "orgs"."updated_at" desc, "orgs"."id" asc limit ?',
    ]);
  });

  it("gives other requests a turn between two groups", async () => {
    fillNiche();
    const turnsOf = async (work: Promise<unknown>) => {
      let turns = 0;
      const next = () => { turns += 1; waiting = setImmediate(next); };
      let waiting = setImmediate(next);
      await work;
      clearImmediate(waiting);
      return turns;
    };
    // Three groups of people, once for the counts and once for the companies, next to those of the audit.
    const audit = await turnsOf(ask("audit_contact_evidence", { nicheId }));
    expect(await turnsOf(report({ nicheId })) - audit).toBeGreaterThanOrEqual(4);
  });

  it("reads people, companies and memberships by an index", async () => {
    fillNiche();
    const prepare = vi.spyOn(sqlite, "prepare");
    await report({ nicheId });
    await companies({ nicheId });
    const texts = [...new Set(prepare.mock.calls.map(([text]) => text))];
    prepare.mockRestore();
    expect(texts.length).toBeGreaterThan(5);
    for (const text of texts) {
      const args = Array.from({ length: text.match(/\?/g)?.length ?? 0 }, () => "[]");
      const plan = (sqlite.prepare(`EXPLAIN QUERY PLAN ${text}`).all(...args) as { detail: string }[]).map(({ detail }) => detail);
      expect(plan.filter((step) => /^SCAN (?!json_each|CONSTANT)/.test(step)), text).toEqual([]);
    }
  });
});
