import { beforeEach, describe, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db, sqlite } from "@/lib/db/client";
import { createContactEmployment, updateContactEmployment } from "@/lib/db/queries/contact-employments";
import { archiveContact, createContact } from "@/lib/db/queries/contacts";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import { createIdentity } from "@/lib/db/queries/identities";
import { upsertNiche } from "@/lib/db/queries/niches";
import { createOrg } from "@/lib/db/queries/orgs";
import { contactEmployments, contactIdentities, contacts, graphEdges } from "@/lib/db/schema";
import { databaseRows, resetCoreTables } from "@/test/db";

type Row = Record<string, unknown>;
type Count = { total: number; withPage: number };
type Audit = { contacts?: number; counts?: Record<string, Record<string, Count>>; notFound?: string[]; statements: Row[]; nextCursor?: string; note?: string };

const PAGE = "https://acme.example/team";
const OTHER_PAGE = "https://acme.example/about";
const STATES = ["self_declared", "agent_verified", "inferred", "page", "not_recorded"];
const none = { total: 0, withPage: 0 };

const call = (tool: string, input: Row) => invokeAgentTool(tool, input) as Promise<Row>;
const audit = (input: Row = {}) => call("audit_contact_evidence", input) as unknown as Promise<Audit>;
const setScope = (table: string, id: string) => sqlite.prepare(`update ${table} set scope = 'local_only' where id = ?`).run(id);
const person = (name = "Ann One") => createContact({ name }).id;
const join = (contactId: string, nicheId: string, more: Partial<Parameters<typeof upsertGraphEdge>[0]> = {}) =>
  upsertGraphEdge({ srcType: "contact", srcId: contactId, dstType: "niche", dstId: nicheId, edgeType: "belongs_to_niche", ...more }).id;
const job = (contactId: string, orgId: string, title: string | null = null) =>
  createContactEmployment({ contactId, orgId, title, source: "test" }).id;
const observe = (contactId: string, orgName: string, title: string, more: Row = {}) => call("enrich_contact", {
  contactId, employmentObservations: [{ orgName, title, isCurrent: true, evidenceUrl: OTHER_PAGE, ...more }],
});
const only = async (kind: string, input: Row = {}) => (await audit({ kinds: [kind], states: STATES, ...input })).statements;

async function allPages(input: Row): Promise<{ first: Audit; pages: Row[][] }> {
  const first = await audit(input);
  const pages = [first.statements];
  for (let cursor = first.nextCursor; cursor !== undefined;) {
    const next = await audit({ ...input, cursor });
    expect(Object.keys(next).filter((key) => ["contacts", "counts", "notFound"].includes(key))).toEqual([]);
    pages.push(next.statements);
    cursor = next.nextCursor;
  }
  return { first, pages };
}

/** Many contacts at few companies, written directly. Every third has an own page for the account, every fifth no job. */
function manyContacts(count: number, orgIds: string[], nicheId?: string): string[] {
  const ids = Array.from({ length: count }, (_, index) => `c${String((index * 7919) % count).padStart(6, "0")}`);
  db.transaction((tx) => {
    ids.forEach((id, index) => {
      tx.insert(contacts).values({ id, name: `Person ${index}` }).run();
      tx.insert(contactIdentities).values({
        id: `i-${id}`, contactId: id, platform: "x", platformUserId: id,
        ...(index % 3 === 0 ? { provenanceKind: "agent_verified", provenanceSourceUrl: PAGE } : index % 3 === 1 ? { provenanceKind: "inferred" } : {}),
      }).run();
      if (index % 5 > 0 && orgIds.length > 0) tx.insert(contactEmployments).values({ id: `j-${id}`, contactId: id, orgId: orgIds[index % orgIds.length]!, title: "Cook", source: "test" }).run();
      if (nicheId && index % 2 === 0) tx.insert(graphEdges).values({ id: `e-${id}`, edgeType: "belongs_to_niche", srcType: "contact", srcId: id, dstType: "niche", dstId: nicheId }).run();
    });
  });
  return ids;
}

describe("audit_contact_evidence (#746)", () => {
  beforeEach(() => resetCoreTables());

  describe("identity", () => {
    it.each([
      ["self_declared", PAGE], ["self_declared", null], ["agent_verified", PAGE], ["agent_verified", null],
      ["inferred", PAGE], ["inferred", null], [null, null],
    ] as const)("%s with the page %s", async (kind, sourceUrl) => {
      const contactId = person();
      const { id, createdAt } = createIdentity({
        contactId, platform: "x", platformUserId: "ann", platformHandle: "ann_one", provenanceKind: kind, provenanceSourceUrl: sourceUrl,
      });
      const state = kind ?? "not_recorded";
      const statement = { kind: "identity", state, contactId, identityId: id, platform: "x", handle: "ann_one", ...(sourceUrl ? { evidenceUrl: sourceUrl } : {}), createdAt };

      const answer = await audit({ kinds: ["identity"] });

      expect(answer.statements).toEqual(sourceUrl ? [] : [statement]);
      expect(answer.counts).toEqual({ identity: {
        self_declared: none, agent_verified: none, inferred: none, not_recorded: none, [state]: { total: 1, withPage: sourceUrl ? 1 : 0 },
      } });
      expect((await audit({ kinds: ["identity"], states: [state] })).statements).toEqual([statement]);
      expect((await audit({ kinds: ["identity"], states: STATES.filter((other) => other !== state) })).statements).toEqual([]);
    });

    it("doesn't take an address with login data for a page, nor return it", async () => {
      createIdentity({ contactId: person(), platform: "x", platformUserId: "ann", provenanceKind: "agent_verified", provenanceSourceUrl: "https://ann:secret@example.com/" });
      const answer = await audit();
      expect(answer.statements).toMatchObject([{ state: "agent_verified" }]);
      expect(JSON.stringify(answer)).not.toContain("secret");
    });
  });

  describe("company and title of the current job", () => {
    it("have a page when enrich_contact stored one with the value", async () => {
      const contactId = person();
      await call("enrich_contact", { contactId, company: "Acme", title: "CTO", fieldSources: { title: { evidenceUrl: PAGE } } });

      expect(await only("title")).toMatchObject([{ state: "page", evidenceUrl: PAGE, title: "CTO" }]);
      expect((await only("title"))[0]).not.toHaveProperty("basis");
      const [company] = await only("company");
      expect(company).toMatchObject({ kind: "company", state: "not_recorded", contactId, employmentId: expect.any(String), orgId: expect.any(String), source: expect.any(String), createdAt: expect.any(Number) });
      expect(company).not.toHaveProperty("evidenceUrl");
    });

    it("have the page of an observed job, and say so", async () => {
      const contactId = person();
      const orgId = createOrg({ name: "Acme" }).id;
      job(contactId, orgId, "CTO");
      expect((await audit({ kinds: ["company", "title"] })).statements).toHaveLength(2);

      await observe(contactId, "Acme", "CTO");

      const page = { state: "page", evidenceUrl: OTHER_PAGE, basis: "observed_job" };
      expect(await only("company")).toMatchObject([page]);
      expect(await only("title")).toMatchObject([page]);
    });

    it("don't keep the page of another value", async () => {
      const contactId = person();
      await call("enrich_contact", { contactId, company: "Acme", title: "CTO", fieldSources: { company: { evidenceUrl: PAGE }, title: { evidenceUrl: PAGE } } });
      const [{ employmentId }] = await only("title") as { employmentId: string }[];

      updateContactEmployment(employmentId, { title: "CEO" });
      expect(await only("title")).toMatchObject([{ state: "not_recorded", title: "CEO" }]);
      expect(await only("company")).toMatchObject([{ state: "page" }]);

      updateContactEmployment(employmentId, { orgId: createOrg({ name: "Globex" }).id });
      expect(await only("company")).toMatchObject([{ state: "not_recorded" }]);
    });

    it.each([
      ["before", -10, "not_recorded"], ["at the same time as", 0, "not_recorded"], ["after", 10, "page"],
    ])("an observation %s the page of a title that has changed since: %s seconds", async (_when, seconds, state) => {
      const contactId = person();
      const observedAt = Math.floor(Date.now() / 1000) - seconds;
      await call("enrich_contact", { contactId, company: "Acme", title: "CTO", fieldSources: { title: { evidenceUrl: PAGE, observedAt } } });
      await observe(contactId, "Acme", "CTO");
      sqlite.prepare("update contact_employments set metadata = json_set(metadata, '$.contactWebResearch.observations[0].observedAt', ?)").run(observedAt + seconds);
      const [{ employmentId }] = await only("title") as { employmentId: string }[];

      updateContactEmployment(employmentId, { title: "CEO" });

      expect(await only("title")).toMatchObject([{ state, title: "CEO" }]);
    });

    it("get the page they had before a change of the title only with a new evidenceText", async () => {
      const contactId = person();
      const observedAt = Math.floor(Date.now() / 1000) - 100;
      await call("enrich_contact", { contactId, company: "Acme", title: "CTO", fieldSources: { title: { evidenceUrl: OTHER_PAGE, observedAt } } });
      await observe(contactId, "Acme", "CTO");
      sqlite.prepare("update contact_employments set metadata = json_set(metadata, '$.contactWebResearch.observations[0].observedAt', ?)").run(observedAt);
      const [{ employmentId }] = await only("title") as { employmentId: string }[];
      updateContactEmployment(employmentId, { title: "CEO" });

      expect((await observe(contactId, "Acme", "CEO")).fields).toMatchObject([{ outcome: "already_present" }]);
      expect(await only("title")).toMatchObject([{ state: "not_recorded", title: "CEO" }]);

      expect((await observe(contactId, "Acme", "CEO", { evidenceText: "Ann One, CEO" })).fields).toMatchObject([{ outcome: "written" }]);
      expect(await only("title")).toMatchObject([{ state: "page", title: "CEO", evidenceUrl: OTHER_PAGE, basis: "observed_job", employmentId }]);
    });

    it("get a page by the job that get_contact shows, and an earlier job like it stays as it is", async () => {
      const contactId = person();
      const orgId = createOrg({ name: "Acme" }).id;
      const past = createContactEmployment({ contactId, orgId, title: "CTO", isCurrent: false, endedAt: 100, source: "test" });
      const now = createContactEmployment({ contactId, orgId, title: "CTO", startedAt: 200, source: "test" });
      const { employments } = await call("get_contact", { contactId }) as { employments: { orgName: string; title: string; startedAt: number; isCurrent: boolean }[] };
      const { orgName, title, startedAt } = employments.find(({ isCurrent }) => isCurrent)!;
      const jobs = () => db.select().from(contactEmployments).all();
      const before = jobs().find(({ id }) => id === past.id);

      await observe(contactId, orgName, title, { startedAt, evidenceText: "Ann One, CTO" });

      expect(await only("title")).toMatchObject([{ state: "page", employmentId: now.id }]);
      expect(jobs()).toHaveLength(2);
      expect(jobs().find(({ id }) => id === past.id)).toEqual(before);
    });

    it("are those of the job that get_contact shows; a job without a title has no title statement", async () => {
      const contactId = person();
      const old = createOrg({ name: "Old" }).id;
      createContactEmployment({ contactId, orgId: old, title: "Clerk", startedAt: 100, source: "test" });
      const shown = createContactEmployment({ contactId, orgId: createOrg({ name: "New" }).id, startedAt: 200, source: "test" });
      createContactEmployment({ contactId, orgId: old, title: "Second", startedAt: 150, source: "test" });
      const past = createOrg({ name: "Past", industry: "Tea" }).id;
      createContactEmployment({ contactId, orgId: past, title: "Past", isCurrent: false, startedAt: 300, endedAt: 400, source: "test" });

      expect((await call("get_contact", { contactId })).currentEmployment).toMatchObject({ orgId: shown.orgId });
      expect(await only("company")).toMatchObject([{ employmentId: shown.id }]);
      expect(await only("title")).toEqual([]);
      expect(await only("org_profile")).toEqual([]);
    });
  });

  it("niche: a page in properties.evidenceUrl, inferred from a persona, or nothing", async () => {
    const [ann, bob, cy, di] = ["Ann", "Bob", "Cy", "Di"].map(person);
    const niche = upsertNiche({ name: "Tea" }).id;
    const edges = {
      [ann]: join(ann, niche, { properties: JSON.stringify({ evidenceUrl: PAGE, reason: "Host" }) }),
      [bob]: join(bob, niche, { source: "persona:p1" }),
      [cy]: join(cy, niche, { source: "agent", properties: JSON.stringify({ evidenceUrl: "a talk", reason: "Host" }) }),
      [di]: join(di, niche, { source: "backfill:persona-interests" }),
    };

    const statements = await only("niche");

    expect(Object.fromEntries(statements.map(({ contactId, state, edgeId, nicheId, evidenceUrl }) => [contactId, { state, edgeId, nicheId, evidenceUrl }]))).toEqual({
      [ann]: { state: "page", edgeId: edges[ann], nicheId: niche, evidenceUrl: PAGE },
      [bob]: { state: "inferred", edgeId: edges[bob], nicheId: niche },
      [cy]: { state: "not_recorded", edgeId: edges[cy], nicheId: niche },
      [di]: { state: "inferred", edgeId: edges[di], nicheId: niche },
    });
    expect((await audit({ kinds: ["niche"] })).counts).toEqual({ niche: {
      page: { total: 1, withPage: 1 }, inferred: { total: 2, withPage: 0 }, not_recorded: { total: 1, withPage: 0 },
    } });
  });

  it("org_profile: names the filled fields without a page, once per company", async () => {
    const acme = createOrg({ name: "Acme", domain: "acme.example", industry: "Tea" }).id;
    const nameOnly = createOrg({ name: "Name only" }).id;
    const people = [person("Ann"), person("Bob")];
    for (const contactId of people) { job(contactId, acme); job(contactId, acme, "Second"); }
    job(people[0]!, nameOnly);

    expect(await only("org_profile")).toMatchObject([{ state: "not_recorded", orgId: acme, contactId: [...people].sort()[0], fields: ["domain", "industry"] }]);
    await call("update_org", { orgId: acme, industry: "Tea", fieldSources: { industry: { evidenceUrl: PAGE } } });
    expect(await only("org_profile")).toMatchObject([{ state: "not_recorded", fields: ["domain"] }]);
    await call("update_org", { orgId: acme, domain: "acme.example", fieldSources: { domain: { evidenceUrl: PAGE } } });
    const [statement] = await only("org_profile");
    expect(statement).toMatchObject({ state: "page", orgId: acme });
    expect(statement).not.toHaveProperty("fields");
    expect((await audit({ kinds: ["org_profile"] })).counts).toEqual({ org_profile: { page: { total: 1, withPage: 1 }, not_recorded: none } });
  });

  it("org_profile: at a contact who works there now, not at one who did", async () => {
    const orgId = createOrg({ name: "Acme", industry: "Tea" }).id;
    const [former, now] = [person(), person()].sort();
    createContactEmployment({ contactId: former, orgId, title: "Cook", isCurrent: false, endedAt: 300, source: "test" });
    expect(await only("org_profile")).toEqual([]);
    job(now, orgId);
    expect(await only("org_profile")).toMatchObject([{ orgId, contactId: now }]);
  });

  it("gives the IDs that a correction needs", async () => {
    const contactId = person();
    createIdentity({ contactId, platform: "x", platformUserId: "ann" });
    job(contactId, createOrg({ name: "Acme", industry: "Tea" }).id, "CTO");
    join(contactId, upsertNiche({ name: "Tea" }).id, { source: "persona:p1" });
    const { statements } = await audit();
    const by = Object.fromEntries(statements.map((statement) => [statement.kind, statement]));
    expect(Object.keys(by)).toEqual(["identity", "company", "title", "niche", "org_profile"]);

    await call("upsert_contact_identity", { contactId, id: by.identity.identityId, provenance: { kind: "agent_verified", sourceUrl: PAGE }, requireIdentityEvidence: true });
    await observe(contactId, "Acme", by.title.title as string);
    await call("upsert_edge", { srcType: "contact", srcId: contactId, dstType: "niche", dstId: by.niche.nicheId, edgeType: "belongs_to_niche", properties: { evidenceUrl: PAGE }, source: by.niche.source });
    await call("update_org", { orgId: by.org_profile.orgId, industry: "Tea", fieldSources: { industry: { evidenceUrl: PAGE } } });

    expect((await audit()).statements).toEqual([]);
    expect(await only("niche")).toMatchObject([{ state: "page", source: "persona:p1" }]);
  });

  describe("the set", () => {
    it("is the one of query_contacts, or every contact named that get_contact finds", async () => {
      const [ann, gone, merged, actor] = ["Ann", "Gone", "Merged", "Actor"].map((name) => {
        const id = person(name);
        createIdentity({ contactId: id, platform: "x", platformUserId: name });
        return id;
      });
      archiveContact(gone, "Test");
      sqlite.prepare("update contacts set metadata = json_object('archived', 1, 'mergedIntoContactId', ?) where id = ?").run(ann, merged);
      sqlite.prepare("update contacts set metadata = json_object('platformActor', 1) where id = ?").run(actor);

      expect(await audit()).toMatchObject({ contacts: 1, statements: [{ contactId: ann }] });
      const named = await audit({ contactIds: [ann, gone, merged, actor, "nobody", "nobody"] });
      expect(named).toMatchObject({ contacts: 4, notFound: ["nobody"] });
      // As get_contact: the entry with this ID, not the contact it was merged into.
      expect(named.statements.map(({ contactId }) => contactId)).toEqual([ann, gone, merged, actor].sort());
    });

    it("has only the memberships of the niche named", async () => {
      const [ann, bob] = [person("Ann"), person("Bob")];
      const [tea, rice] = ["Tea", "Rice"].map((name) => upsertNiche({ name }).id);
      join(ann, tea); join(ann, rice); join(bob, rice);
      expect(await audit({ nicheId: tea })).toMatchObject({ contacts: 1, statements: [{ contactId: ann, nicheId: tea }] });
      expect((await audit({ contactIds: [ann] })).statements).toHaveLength(2);
      expect(await audit({ nicheId: "nothing" })).toMatchObject({ contacts: 0, statements: [] });
    });

    it("leaves archived contacts and platform actors out of a niche", async () => {
      const [ann, gone, actor] = ["Ann", "Gone", "Actor"].map((name) => person(name));
      const tea = upsertNiche({ name: "Tea" }).id;
      // Archiving takes a contact out of its niches, but it can be put into one afterwards.
      archiveContact(gone, "Test");
      for (const contactId of [ann, gone, actor]) join(contactId, tea);
      sqlite.prepare("update contacts set metadata = json_object('platformActor', 1) where id = ?").run(actor);
      expect(await audit({ nicheId: tea })).toMatchObject({
        contacts: 1, counts: { niche: { not_recorded: { total: 1 } } }, statements: [{ contactId: ann }],
      });
    });

    it.each([
      { nicheId: "n", contactIds: ["c"] }, { contactIds: [] }, { kinds: ["bio"] }, { states: ["missing"] }, { limit: 501 }, { niche: "n" },
    ])("refuses %j", async (input) => {
      await expect(audit(input)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    });
  });

  describe("private records", () => {
    it("change no byte of an answer without includeLocalOnly", async () => {
      // Bob comes first, and has only a private job at Ann's company.
      const [bob, ann] = [person(), person()].sort();
      const acme = createOrg({ name: "Acme", industry: "Tea" }).id;
      const tea = upsertNiche({ name: "Tea" }).id;
      createIdentity({ contactId: ann, platform: "x", platformUserId: "ann" });
      job(ann, acme, "CTO"); join(ann, tea);
      const hidden = upsertNiche({ name: "Hidden" }).id;
      setScope("niches", hidden);
      const inputs: Row[] = [{}, { nicheId: tea }, { nicheId: hidden }, { contactIds: [ann, bob] }].flatMap((input) =>
        [input, { ...input, states: STATES }, { ...input, limit: 1 }, { ...input, cursor: "!" }]);
      const answers = () => Promise.all(inputs.map(async (input) => JSON.stringify(await audit(input))));
      const before = await answers();
      const withFlag = await audit({ includeLocalOnly: true });

      const secret = createOrg({ name: "Secret Org", industry: "Spying" }).id;
      setScope("orgs", secret);
      for (const contactId of [ann, bob]) {
        createContactEmployment({ contactId, orgId: secret, title: "Spy", startedAt: 2_000_000_000, source: "test" });
        createContactEmployment({ contactId, orgId: acme, title: "Adviser", startedAt: 2_000_000_000, scope: "local_only", source: "test" });
        join(contactId, hidden);
      }
      join(bob, tea, { scope: "local_only" });
      sqlite.prepare("update graph_edges set properties_private = ? where src_id = ? and dst_id = ?").run(JSON.stringify({ evidenceUrl: PAGE }), ann, tea);

      expect(await answers()).toEqual(before);
      expect(JSON.parse(before[0]!).note).toContain("Private jobs, companies, niches and memberships are left out");
      const all = await audit({ includeLocalOnly: true, states: STATES });
      expect(all.statements.length).toBeGreaterThan(withFlag.statements.length);
      expect(all).not.toHaveProperty("note");
      expect(all.statements).toContainEqual(expect.objectContaining({ kind: "org_profile", orgId: secret }));
      expect(all.statements).toContainEqual(expect.objectContaining({ kind: "niche", contactId: ann, nicheId: tea, state: "page", evidenceUrl: PAGE }));
      expect(await audit({ includeLocalOnly: true, nicheId: hidden })).toMatchObject({ contacts: 2 });
      expect(await audit({ includeLocalOnly: true, nicheId: tea })).toMatchObject({ contacts: 2 });
    });
  });

  describe("pages", () => {
    it.each([1, 7, 100, 500])("list exactly the statements that the counts name, %s at a time", async (limit) => {
      const orgIds = ["Acme", "Globex", "Initech"].map((name) => createOrg({ name, industry: "Tea" }).id);
      const niche = upsertNiche({ name: "Tea" }).id;
      const ids = manyContacts(410, orgIds, niche);

      for (const set of [{}, { nicheId: niche }, { contactIds: ids.slice(0, 401) }]) {
        for (const states of [undefined, STATES]) {
          const { first, pages } = await allPages({ ...set, limit, states });
          const listed: Record<string, number> = {};
          for (const { kind, state } of pages.flat()) listed[`${kind} ${state}`] = (listed[`${kind} ${state}`] ?? 0) + 1;
          const counted = Object.fromEntries(Object.entries(first.counts!).flatMap(([kind, byState]) =>
            Object.entries(byState).map(([state, { total, withPage }]) => [`${kind} ${state}`, states ? total : total - withPage])
              .filter(([, count]) => count !== 0)));
          expect(listed).toEqual(counted);
          expect(listed["org_profile not_recorded"]).toBe(3);
          const rowIds = pages.flat().map(({ kind, identityId, employmentId, edgeId, orgId }) => [kind, identityId ?? employmentId ?? edgeId ?? orgId].join());
          expect(new Set(rowIds).size).toBe(rowIds.length);
          // A contact's statements stay together, so a page goes over the limit by one contact at most.
          for (const page of pages.slice(0, -1)) expect(page.length).toBeLessThan(limit + 5);
        }
      }
    }, 60_000);

    it("shift nothing when a statement is corrected or a contact is deleted, and miss a contact added before the cursor", async () => {
      const ids = manyContacts(9, []).sort();
      const input = { kinds: ["identity"], states: STATES, limit: 3 };
      const first = await audit(input);
      expect(first.statements.map(({ contactId }) => contactId)).toEqual(ids.slice(0, 3));
      expect(first.nextCursor).toBe(ids[2]);

      await call("upsert_contact_identity", { contactId: ids[0], id: `i-${ids[0]}`, provenance: { kind: "self_declared", sourceUrl: PAGE } });
      sqlite.prepare("delete from contacts where id in (?, ?)").run(ids[2], ids[3]);
      createIdentity({ contactId: createContact({ name: "New" }).id, platform: "x", platformUserId: "new" });
      sqlite.pragma("foreign_keys = OFF");
      sqlite.prepare("update contact_identities set contact_id = 'a' where platform_user_id = 'new'").run();
      sqlite.prepare("update contacts set id = 'a' where name = 'New'").run();
      sqlite.pragma("foreign_keys = ON");

      const second = await audit({ ...input, cursor: first.nextCursor });
      expect(second.statements.map(({ contactId }) => contactId)).toEqual(ids.slice(4, 7));
      expect((await audit(input)).statements[0]).toMatchObject({ contactId: "a" });
    });

    it("go on over contacts without a statement, and end without a cursor", async () => {
      manyContacts(4_100, []);
      sqlite.prepare("update contact_identities set provenance_kind = 'agent_verified', provenance_source_url = ?").run(PAGE);
      const { first, pages } = await allPages({ cursor: "!" });
      expect(first.statements).toEqual([]);
      expect(pages).toEqual([[], [], []]);
      expect((await audit({ states: STATES, limit: 500, cursor: "c003599" })).nextCursor).toBeUndefined();
      expect(await audit()).toMatchObject({ contacts: 4_100, statements: [] });
      expect(await audit()).not.toHaveProperty("nextCursor");
    });
  });

  it("writes nothing, and gives way to other work between two groups", async () => {
    manyContacts(1_000, [createOrg({ name: "Acme" }).id]);
    const before = databaseRows();
    let turns = 0;
    let isOver = false;
    const count = () => { if (!isOver) { turns += 1; setImmediate(count); } };
    setImmediate(count);
    await audit();
    isOver = true;
    expect(turns).toBeGreaterThanOrEqual(5);
    expect(databaseRows()).toEqual(before);
  });

  it("finds every row by an index", async () => {
    const orgIds = [createOrg({ name: "Acme" }).id, createOrg({ name: "Globex" }).id];
    const niche = upsertNiche({ name: "Tea" }).id;
    const ids = manyContacts(300, orgIds, niche);
    for (const set of [{}, { nicheId: niche }, { contactIds: ids }]) {
      const prepare = vi.spyOn(sqlite, "prepare");
      await audit(set);
      await audit({ ...set, cursor: ids[0] });
      const queries = [...new Set(prepare.mock.calls.map(([query]) => query))];
      prepare.mockRestore();
      expect(queries.length).toBeGreaterThan(5);
      for (const query of queries) {
        const parameters = Array.from({ length: query.match(/\?/g)?.length ?? 0 }, () => "[]");
        const plan = (sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...parameters) as { detail: string }[]).map(({ detail }) => detail);
        expect(plan.filter((step) => /^SCAN (?!json_each)/.test(step)), query).toEqual([]);
        // The memberships of other niches are never gone through.
        const edges = plan.filter((step) => /graph_edges/.test(step));
        for (const step of edges) expect(step, query).toMatch(/dst_id=\?|src_id=\?/);
      }
    }
  });
});
