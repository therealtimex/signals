import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { PUT } from "@/app/api/contacts/[id]/route";
import { DELETE } from "@/app/api/orgs/[id]/contacts/[contactId]/route";
import { POST } from "@/app/api/orgs/[id]/contacts/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { db } from "@/lib/db/client";
import { createContactEmployment, listContactEmployments } from "@/lib/db/queries/contact-employments";
import { createContact } from "@/lib/db/queries/contacts";
import { createOrg, getOrgById, listOrgLinkedContacts } from "@/lib/db/queries/orgs";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import { graphEdges, orgActivities, orgs } from "@/lib/db/schema";
import { mergeOrgs } from "@/lib/orgs/dedupe/merge";
import { resetCoreTables } from "@/test/db";

const EMAIL = "ida@acme.example";
const PAGE = "https://acme.example/team";
const NEW_PAGE = "https://news.example/ida-reed-joins-acme";
const REASON = "Another Ida Reed works there";

type Pair = { contactId: string; orgId: string };
type Answer = Record<string, unknown> & { warnings?: string[]; fields?: Record<string, unknown>[]; rejectedCompanies?: Record<string, unknown>[] };
const call = async (tool: string, input: Record<string, unknown>) => (await invokeAgentTool(tool, input)) as Answer;

function pairOf(scope: "shared" | "local_only" = "shared"): Pair {
  const org = createOrg({ name: "Acme", domain: "acme.example" });
  db.update(orgs).set({ scope }).where(eq(orgs.id, org.id)).run();
  const contact = createContact({ name: "Ida Reed", firstName: "Ida", lastName: "Reed", email: EMAIL });
  return { contactId: contact.id, orgId: org.id };
}
const observe = ({ contactId }: Pair, evidenceUrl: string, more: Record<string, unknown> = {}) =>
  call("enrich_contact", { contactId, employmentObservations: [{ orgName: "Acme", title: "CEO", isCurrent: true, evidenceUrl }], ...more });
const reject = (pair: Pair, more: Record<string, unknown> = {}) => call("unlink_contact_from_org", { ...pair, reason: REASON, ...more });
/** Research finds the job, then somebody takes it back with a reason. */
async function rejected(more: Record<string, unknown> = {}): Promise<Pair> {
  const pair = pairOf();
  await observe(pair, PAGE);
  expect(companies(pair)).toEqual(["Acme"]);
  await reject(pair, more);
  expect(companies(pair)).toEqual([]);
  return pair;
}
const companies = ({ contactId }: Pair) => listContactEmployments(contactId).map((job) => getOrgById(job.orgId)!.name);
const people = ({ orgId }: Pair) => listOrgLinkedContacts(orgId).map((contact) => contact.name);
const readRejected = async ({ contactId }: Pair, more = {}) => (await call("get_contact", { contactId, ...more })).rejectedCompanies;

const WRITERS: [string, (pair: Pair) => Promise<Answer>][] = [
  ["enrich_contact, company", ({ contactId }) => call("enrich_contact", { contactId, company: "Acme", title: "CEO" })],
  ["enrich_contact, observed job", (pair) => observe(pair, PAGE)],
  ["create_contact, known by the address", () => call("create_contact", { name: "Ida Reed", email: EMAIL, company: "Acme" })],
  ["update_contact, company", ({ contactId }) => call("update_contact", { contactId, company: "Acme", title: "CEO" })],
  ["update_contact, employments", ({ contactId }) => call("update_contact", { contactId, employments: [{ orgName: "Acme" }] })],
  ["link_contact_to_org", (pair) => call("link_contact_to_org", pair)],
  ["upsert_edge", ({ contactId, orgId }) => call("upsert_edge", { srcType: "contact", srcId: contactId, dstType: "org", dstId: orgId, edgeType: "works_at" })],
];

const put = (id: string, body: unknown) =>
  PUT(new NextRequest(`http://localhost/api/contacts/${id}`, { method: "PUT", body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
const post = ({ orgId, contactId }: Pair, body = {}) =>
  POST(new NextRequest(`http://localhost/api/orgs/${orgId}/contacts`, { method: "POST", body: JSON.stringify({ contactId, ...body }) }), { params: Promise.resolve({ id: orgId }) });

beforeEach(() => resetCoreTables());

describe("a company that was rejected for a person (#747)", () => {
  it.each(WRITERS)("isn't stored by %s, and the answer says why", async (_name, write) => {
    const pair = await rejected();
    const answer = await write(pair);
    expect({ jobs: companies(pair), people: people(pair) }).toEqual({ jobs: [], people: [] });
    expect(JSON.stringify(answer)).toContain(REASON);
  });

  it("names the reason and both ways back", async () => {
    const { message } = await call("link_contact_to_org", await rejected());
    expect(message).toMatch(/Reason: "Another Ida Reed works there"\. To bring it back, send enrich_contact .*, or ask the user to link it in Signals\.$/);
  });

  it("stays away when only tracking parameters are new, and comes back with another query", async () => {
    const pair = await rejected({ evidenceUrls: ["https://www.linkedin.com/in/ida-reed?trk=public_profile", "https://acme.example/people?b=2&a=1"] });
    for (const page of [`${PAGE}?utm_source=newsletter&fbclid=abc`, "https://vn.linkedin.com/in/ida-reed/?originalSubdomain=vn", "https://acme.example/people?a=1&UTM_Medium=x&b=2"]) {
      await observe(pair, page);
      expect(companies(pair)).toEqual([]);
    }
    await observe(pair, `${PAGE}?page=2`);
    expect(companies(pair)).toEqual(["Acme"]);
  });

  it("comes back with all parts of a call that has one new page, in any order", async () => {
    const LATER = "https://news.example/later";
    const observations = [PAGE, NEW_PAGE, LATER].map((evidenceUrl) => ({ orgName: "Acme", isCurrent: true, evidenceUrl }));
    for (const employmentObservations of [observations, observations.toReversed()]) {
      const send = async (pair: Pair) => {
        const { fields, warnings } = await call("enrich_contact", { contactId: pair.contactId, company: "Acme", title: "CEO", employmentObservations });
        const outcomes = fields!.map(({ field, outcome, reason }) => ({ field, outcome, reason }));
        return { outcomes, warnings, titles: listContactEmployments(pair.contactId).map(({ title }) => title).sort() };
      };
      resetCoreTables();
      const plain = await send(pairOf());
      expect(plain.titles).toContain("CEO");
      resetCoreTables();
      const pair = await rejected();
      expect(await send(pair)).toEqual(plain);
      await call("update_contact", { contactId: pair.contactId, employments: [] });
      await reject(pair);
      for (const page of [NEW_PAGE, LATER]) await observe(pair, page);
      expect(companies(pair)).toEqual([]);
    }
  });

  it("comes back with the page of the company field also when another job is current", async () => {
    const pair = await rejected();
    await call("link_contact_to_org", { contactId: pair.contactId, orgId: createOrg({ name: "Birch" }).id });
    const more = { company: "Acme", fieldSources: { company: { evidenceUrl: NEW_PAGE } } };
    await call("enrich_contact", { contactId: pair.contactId, ...more });
    expect(companies(pair)).toEqual(["Birch"]);
    await observe(pair, PAGE, more);
    expect(companies(pair).sort()).toEqual(["Acme", "Birch"]);
  });

  it("is refused in enrich_contact, also for the title, and the rest is stored", async () => {
    const pair = await rejected();
    const { fields } = await call("enrich_contact", { contactId: pair.contactId, company: "Acme", title: "CEO", phone: "+15550100", strict: true });
    const rejectedCompany = expect.objectContaining({ orgId: pair.orgId, orgName: "Acme", reason: REASON, evidenceUrls: [PAGE] });
    expect(fields).toEqual([
      { field: "company", outcome: "refused", reason: "rejected_company", rejectedCompany },
      { field: "title", outcome: "refused", reason: "rejected_company", rejectedCompany },
      expect.objectContaining({ field: "phone", outcome: "written" }),
    ]);
  });

  it("stays away when the research runs again, comes back with a new page, and can be rejected again", async () => {
    const pair = await rejected();
    for (const [page, title] of [[PAGE, "CEO"], ["http://www.acme.example/team/#ida", "Founder"]]) {
      await observe(pair, page, { employmentObservations: [{ orgName: "ACME", title, isCurrent: true, evidenceUrl: page }] });
      expect(companies(pair)).toEqual([]);
    }
    await observe(pair, "https://www.linkedin.com/login");
    await observe(pair, NEW_PAGE, { dryRun: true });
    expect(companies(pair)).toEqual([]);
    await observe(pair, NEW_PAGE);
    expect(companies(pair)).toEqual(["Acme"]);
    expect(await readRejected(pair)).toBeUndefined();
    await reject(pair, { reason: "Still another person" });
    for (const page of [PAGE, NEW_PAGE]) await observe(pair, page);
    expect(companies(pair)).toEqual([]);
    expect(await readRejected(pair)).toMatchObject([{ reason: "Still another person", evidenceUrls: [NEW_PAGE, PAGE] }]);
  });

  it("is over once it came back, also when the job goes without a removal here", async () => {
    const pair = await rejected();
    const clear = () => call("update_contact", { contactId: pair.contactId, employments: [] });
    for (const back of [() => observe(pair, NEW_PAGE), () => post(pair, { createdVia: "manual" })]) {
      await back();
      await clear();
      await call("link_contact_to_org", pair);
      expect(companies(pair)).toEqual(["Acme"]);
      await clear();
      await reject(pair);
      await observe(pair, NEW_PAGE);
      expect(companies(pair)).toEqual([]);
    }
  });

  it("comes back with a new page for the company field", async () => {
    const pair = await rejected();
    const send = (evidenceUrl: string) => call("enrich_contact", { contactId: pair.contactId, company: "Acme", fieldSources: { company: { evidenceUrl } } });
    await send(PAGE);
    expect(companies(pair)).toEqual([]);
    await send(NEW_PAGE);
    expect(companies(pair)).toEqual(["Acme"]);
  });

  it("leaves the other jobs of update_contact as they are", async () => {
    const pair = await rejected();
    const { contactId } = pair;
    await call("update_contact", { contactId, company: "Birch", title: "CTO" });
    const [birch] = listContactEmployments(contactId);
    const { warnings } = await call("update_contact", { contactId, company: "Acme", title: "CEO" });
    expect(warnings).toEqual([expect.stringContaining("company not stored: Acme was rejected"), "title not stored: the company sent with it wasn't stored"]);
    await call("update_contact", { contactId, employments: [{ orgName: "Acme" }] });
    await call("update_contact", { contactId, employments: [{ id: birch.id, orgName: "Acme", title: "CEO" }] });
    expect(listContactEmployments(contactId)).toEqual([{ ...birch, updatedAt: expect.any(Number) }]);
    const mixed = await call("update_contact", { contactId, employments: [{ title: "x" }, { orgName: "Acme" }] });
    expect(mixed.warnings).toEqual([
      expect.stringContaining("employments[1] not stored: Acme was rejected"),
      expect.stringMatching(/^employments\[0\] not stored: .* No job was deleted\.$/),
    ]);
    await call("update_contact", { contactId, employments: [{ id: birch.id, orgName: "Acme" }, { orgName: "Cedar" }] });
    expect(companies(pair).sort()).toEqual(["Birch", "Cedar"]);
    await call("update_contact", { contactId, employments: [{ orgName: "Acme" }, { orgName: "Cedar" }] });
    expect(companies(pair)).toEqual(["Cedar"]);
  });

  it("leaves out the title beside a list, unless another entry can be the current job", async () => {
    const pair = await rejected();
    const { contactId } = pair;
    await call("update_contact", { contactId, company: "Birch", title: "CTO" });
    const [birch] = listContactEmployments(contactId);
    const past = { orgName: "Cedar", isCurrent: false };
    const lists = [[{ orgName: "Acme", title: "CEO" }], [{ id: birch.id, orgName: "Acme" }], [{ orgName: "Acme" }, { title: "x" }], [{ orgName: "Acme" }, { ...past, id: birch.id, orgName: "Birch" }]];
    for (const employments of lists) {
      const { warnings } = await call("update_contact", { contactId, employments, title: "CEO" });
      expect(warnings).toContain("title not stored: the company sent with it wasn't stored");
      expect(listContactEmployments(contactId)).toMatchObject([{ id: birch.id, title: "CTO" }]);
    }
    const former = createContactEmployment({ contactId, orgId: createOrg({ name: "Elm" }).id, title: "Clerk", isCurrent: false, source: "agent" });
    const ended = await call("update_contact", { contactId, employments: [{ orgName: "Acme" }, { id: former.id }], title: "CEO" });
    expect(ended.warnings).toContain("title not stored: the company sent with it wasn't stored");
    expect(listContactEmployments(contactId)).toMatchObject([{ id: former.id, title: "Clerk" }]);
    const { warnings } = await call("update_contact", { contactId, employments: [{ orgName: "Acme" }, { orgName: "Dune" }, past], title: "Chair" });
    expect(warnings).toEqual([expect.stringContaining("employments[0] not stored")]);
    expect(listContactEmployments(contactId).filter(({ isCurrent }) => isCurrent)).toMatchObject([{ title: "Chair" }]);
  });

  it("leaves out the title beside a list whose other entry has an id that can't be stored, the same for an unknown and a private one", async () => {
    const answers: unknown[] = [];
    for (const kind of ["unknown", "foreign", "private"]) {
      resetCoreTables();
      const { contactId } = await rejected();
      await call("update_contact", { contactId, company: "Birch", title: "CTO" });
      const orgId = createOrg({ name: "Elm" }).id;
      const foreign = createContactEmployment({ contactId: createContact({ name: "Bo Lund" }).id, orgId, isCurrent: true, source: "agent" });
      const hidden = createContactEmployment({ contactId, orgId, title: "Adviser", isCurrent: true, scope: "local_only", source: "agent" });
      const id = { unknown: "unknown", foreign: foreign.id, private: hidden.id }[kind];
      const { warnings } = await call("update_contact", { contactId, employments: [{ orgName: "Acme" }, { id, isCurrent: true }], title: "CEO" });
      expect(listContactEmployments(contactId).filter(({ scope }) => scope === "shared")).toMatchObject([{ title: "CTO" }]);
      answers.push(warnings);
    }
    expect(answers[0]).toContain("title not stored: the company sent with it wasn't stored");
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
  });

  it("a person's hand ends it also while a private job is there, and a form that only sends that job along doesn't", async () => {
    const pair = await rejected();
    const privateJob = () => createContactEmployment({ ...pair, title: "Adviser", isCurrent: true, scope: "local_only", source: "agent" });
    const save = (employments: unknown[]) => put(pair.contactId, { employments, updatedVia: "manual" });
    const row = () => ({ id: privateJob().id, orgId: pair.orgId, orgName: "Acme", title: "Adviser" });
    const clear = () => call("update_contact", { contactId: pair.contactId, employments: [], includeLocalOnly: true });
    expect((await save([row(), { orgName: "Birch" }])).status).toBe(200);
    expect(companies(pair).sort()).toEqual(["Acme", "Birch"]);
    await clear();
    expect(await readRejected(pair)).toHaveLength(1);
    await save([row(), { orgName: "Acme", title: "CEO" }]);
    expect(companies(pair)).toEqual(["Acme", "Acme"]);
    await clear();
    expect(await readRejected(pair)).toBeUndefined();

    await reject(pair);
    privateJob();
    // The company's page, with another title than the job that is there.
    expect((await post(pair, { title: "CEO", createdVia: "manual" })).status).toBe(409);
    await clear();
    expect(await readRejected(pair)).toBeUndefined();
  });

  it("a form that only sends a job along doesn't end it either when the company was merged since", async () => {
    const pair = await rejected();
    const { id } = createContactEmployment({ ...pair, title: "Adviser", isCurrent: true, scope: "local_only", source: "agent" });
    const kept = createOrg({ name: "Zenith" }).id;
    mergeOrgs({ primaryOrgId: kept, secondaryOrgIds: [pair.orgId] });
    const employments = [{ id, orgId: pair.orgId, orgName: "Acme", title: "Adviser" }, { orgName: "Birch" }];
    expect((await put(pair.contactId, { employments, updatedVia: "manual" })).status).toBe(200);
    expect(companies(pair)).toContain("Birch");
    await call("update_contact", { contactId: pair.contactId, employments: [], includeLocalOnly: true });
    expect(await readRejected(pair)).toMatchObject([{ orgId: kept, reason: REASON }]);
  });

  it("a person can change a job at a company that was merged away, when the one that was kept is rejected", async () => {
    const pair = pairOf();
    const kept = createOrg({ name: "Zenith" }).id;
    mergeOrgs({ primaryOrgId: kept, secondaryOrgIds: [pair.orgId] });
    await call("link_contact_to_org", { ...pair, title: "Adviser" });
    await reject({ ...pair, orgId: kept });
    const [{ id }] = listContactEmployments(pair.contactId);
    const employments = [{ id, orgId: pair.orgId, orgName: "Acme", title: "Chair" }, { orgName: "Birch" }];
    expect(await (await put(pair.contactId, { employments, updatedVia: "manual" })).json()).not.toHaveProperty("notStored");
    expect(listContactEmployments(pair.contactId).find((job) => job.id === id)).toMatchObject({ title: "Chair" });
  });

  it("names the pages that mark_former doesn't keep", async () => {
    const pair = pairOf();
    await call("link_contact_to_org", pair);
    const { warnings } = await reject(pair, { mode: "mark_former", evidenceUrls: [PAGE, NEW_PAGE, PAGE] });
    expect(warnings).toEqual([`evidenceUrls not stored, because mark_former keeps only the first: ${NEW_PAGE}`]);
  });

  it("comes back by hand in both forms, and not by a script that uses their routes", async () => {
    const pair = await rejected();
    expect(await (await post(pair)).json()).toMatchObject({ changed: false, rejectedCompany: { reason: REASON } });
    expect(await (await put(pair.contactId, { company: "Acme" })).json()).toMatchObject({ notStored: [{ field: "company", reason: "rejected_company" }] });
    expect(companies(pair)).toEqual([]);
    expect((await post(pair, { createdVia: "manual" })).status).toBe(201);
    expect(companies(pair)).toEqual(["Acme"]);
    await reject(pair);
    await put(pair.contactId, { employments: [{ orgName: "Acme" }], updatedVia: "manual" });
    expect(companies(pair)).toEqual(["Acme"]);
  });

  it("isn't rejected by a removal without a reason, which also ends the rejection from before", async () => {
    const pair = await rejected();
    await post(pair, { createdVia: "manual" });
    await call("unlink_contact_from_org", pair);
    await call("link_contact_to_org", pair);
    await reject(pair);
    // A version that doesn't know the rule stored the job.
    createContactEmployment({ ...pair, isCurrent: true, source: "agent:link_contact_to_org" });
    expect(await readRejected(pair)).toBeUndefined();
    await DELETE(new NextRequest("http://localhost/"), { params: Promise.resolve({ id: pair.orgId, contactId: pair.contactId }) });
    await call("link_contact_to_org", pair);
    expect(companies(pair)).toEqual(["Acme"]);
    await call("unlink_contact_from_org", { ...pair, mode: "mark_former", reason: "Left in May" });
    await call("update_contact", { contactId: pair.contactId, employments: [] });
    await call("link_contact_to_org", pair);
    expect(companies(pair)).toEqual(["Acme"]);
  });

  it("can be rejected without a job and twice: one entry each, the newest reason, all pages", async () => {
    const pair = pairOf();
    await expect(call("unlink_contact_from_org", pair)).rejects.toThrow("Employment not found");
    await WRITERS.at(-1)![1](pair);
    expect(people(pair)).toEqual(["Ida Reed"]);
    await reject(pair, { evidenceUrls: [PAGE, "javascript:alert(1)"] });
    expect(people(pair)).toEqual([]);
    const { warnings } = await reject(pair, { reason: "She left before", evidenceUrls: [NEW_PAGE, "nowhere"] });
    expect(warnings).toEqual(["evidenceUrls not stored, because they can't be used as evidence: nowhere"]);
    for (const page of [PAGE, NEW_PAGE]) await observe(pair, page);
    expect(companies(pair)).toEqual([]);
    expect(await readRejected(pair)).toMatchObject([{ reason: "She left before", evidenceUrls: [NEW_PAGE, PAGE] }]);
    const { data } = await call("list_org_activity", { orgId: pair.orgId }) as unknown as { data: Record<string, unknown>[] };
    expect(Object.fromEntries(data.map(({ summary, url }) => [summary, url]))).toEqual({ [REASON]: PAGE, "She left before": NEW_PAGE });
  });

  it.each([null, 7, " "])("removes the job as before when the reason has no text (%j)", async (reason) => {
    const pair = pairOf();
    await call("link_contact_to_org", { ...pair, title: "CEO" });
    const answer = await call("unlink_contact_from_org", { ...pair, reason, evidenceUrls: "x", scope: null });
    expect(answer).toMatchObject({ mode: "remove", warnings: [expect.stringContaining("reason not stored"), expect.stringContaining("they need a reason")] });
    expect(answer).not.toHaveProperty("rejected");
    expect(await readRejected(pair)).toBeUndefined();
    await expect(call("unlink_contact_from_org", pair)).rejects.toThrow("Employment not found");
  });

  it("keeps the reason private when the scope can't be read, and names pages that can't be", async () => {
    const pair = pairOf();
    expect(await reject(pair, { scope: "private", evidenceUrls: [PAGE, 7] })).toMatchObject({ rejected: true, warnings: [expect.stringContaining("(no text)")] });
    expect(await readRejected(pair)).toMatchObject([{ redacted: true }]);
    expect(await readRejected(pair, { includeLocalOnly: true })).toMatchObject([{ reason: REASON, evidenceUrls: [PAGE], scope: "local_only" }]);
  });

  it("shows the newest of several reasons from the same second", async () => {
    const pair = pairOf();
    for (const reason of ["1", "2", "3", "4", "5", "6", "7", "8"]) {
      await reject(pair, { reason });
      expect(await readRejected(pair)).toMatchObject([{ reason }]);
    }
  });

  it("is known by its id: renamed, merged, and not a new company with its old name", async () => {
    const pair = await rejected();
    db.update(orgs).set({ name: "Acme Holding" }).where(eq(orgs.id, pair.orgId)).run();
    await call("enrich_contact", { contactId: pair.contactId, company: "Acme Holding" });
    expect(companies(pair)).toEqual([]);
    const kept = createOrg({ name: "Zenith" }).id;
    mergeOrgs({ primaryOrgId: kept, secondaryOrgIds: [pair.orgId] });
    const other = createContact({ name: "Ida Reed" }).id;
    mergeContacts({ primaryContactId: other, secondaryContactIds: [pair.contactId] });
    const merged = { contactId: other, orgId: kept };
    await call("link_contact_to_org", merged);
    // The id of the company that was merged away.
    const old = { contactId: other, orgId: pair.orgId };
    expect(await call("link_contact_to_org", old)).toMatchObject({ changed: false, rejectedCompany: { orgId: kept } });
    expect(await WRITERS.at(-1)![1](old)).toMatchObject({ stored: false });
    await call("update_contact", { contactId: other, employments: [{ orgId: pair.orgId }] });
    expect(await (await post(old)).json()).toMatchObject({ changed: false });
    expect(companies(merged)).toEqual([]);
    await call("enrich_contact", { contactId: other, company: "Acme" });
    expect(companies(merged)).toEqual(["Acme"]);
  });

  it("is rejected by the id of a company that was merged away, with the job at the one that was kept", async () => {
    const pair = pairOf();
    const kept = createOrg({ name: "Zenith" }).id;
    mergeOrgs({ primaryOrgId: kept, secondaryOrgIds: [pair.orgId] });
    await call("link_contact_to_org", { ...pair, orgId: kept });
    await call("link_contact_to_org", pair);
    await reject(pair);
    expect(companies(pair)).toEqual([]);
    expect(await readRejected(pair)).toMatchObject([{ orgId: kept, reason: REASON }]);
    await call("enrich_contact", { contactId: pair.contactId, company: "Zenith" });
    expect(companies(pair)).toEqual([]);
  });

  it("isn't rejected by the id of a contact that was merged away: the answer names the one that was kept", async () => {
    const pair = pairOf();
    await observe(pair, PAGE);
    // Twelve merges in a row.
    const row = [pair.contactId, ...Array.from({ length: 12 }, () => createContact({ name: "Ida Reed" }).id)];
    for (let i = 1; i < row.length; i++) mergeContacts({ primaryContactId: row[i]!, secondaryContactIds: [row[i - 1]!] });
    const kept = row.at(-1)!;
    const survivor = { ...pair, contactId: kept };
    for (const contactId of row.slice(0, -1)) {
      await expect(reject({ ...pair, contactId })).rejects.toMatchObject({ code: "NOT_FOUND", details: { mergedIntoContactId: kept } });
    }
    expect(companies(survivor)).toEqual(["Acme"]);
    await reject(survivor);
    expect(companies(survivor)).toEqual([]);
    expect(await readRejected(survivor)).toMatchObject([{ reason: REASON }]);
  });

  it("is stored for a new contact with the same name, and possibleDuplicates names the rejection", async () => {
    const pair = await rejected();
    const answer = await call("create_contact", { name: "Ida Reed", company: "Acme" });
    expect(answer.possibleDuplicates).toEqual([
      { id: pair.contactId, name: "Ida Reed", company: null, rejectedCompany: expect.objectContaining({ orgId: pair.orgId, reason: REASON }) },
    ]);
    expect(people(pair)).toEqual(["Ida Reed"]);
    expect(companies(pair)).toEqual([]);
  });

  it("isn't rejected by an entry that log_org_activity writes", async () => {
    const pair = pairOf();
    await call("log_org_activity", { ...pair, activityType: "contact_unlinked", title: "x", dedupeKey: `contact_rejected:${pair.orgId}`, metadata: { rejection: { pages: [], privatePages: [], jobs: [] } } });
    expect(db.select().from(orgActivities).all()).toHaveLength(1);
    await call("link_contact_to_org", pair);
    expect(companies(pair)).toEqual(["Acme"]);
  });
});

describe("private entries", () => {
  it("a private reason: the company stays away for everybody, and only callers with the flag read why", async () => {
    const pair = await rejected({ scope: "local_only" });
    const hidden = { orgId: pair.orgId, orgName: "Acme", redacted: true, redactionReason: "local_only", message: expect.stringContaining("includeLocalOnly: true") };
    for (const [, write] of WRITERS) {
      const answer = await write(pair);
      expect(companies(pair)).toEqual([]);
      expect(JSON.stringify(answer)).toContain("Acme was rejected for this contact");
      expect(JSON.stringify(answer)).not.toMatch(/Another Ida|acme\.example\/team/);
    }
    expect(await readRejected(pair)).toEqual([hidden]);
    expect(await readRejected(pair, { includeLocalOnly: true })).toMatchObject([{ reason: REASON, evidenceUrls: [PAGE], scope: "local_only" }]);
    expect(await call("list_org_activity", { orgId: pair.orgId })).toMatchObject({ total: 0 });
  });

  it("the page of a private job that went with a shared one is shown only with the flag", async () => {
    const pair = pairOf();
    await observe(pair, PAGE);
    createContactEmployment({ ...pair, title: "Adviser", scope: "local_only", source: "agent", metadata: { contactWebResearch: { observations: [{ evidenceUrl: NEW_PAGE, observedAt: 1 }] } } });
    await reject(pair);
    expect(await readRejected(pair)).toMatchObject([{ evidenceUrls: [PAGE], jobs: [{ title: "CEO" }] }]);
    expect((await readRejected(pair, { includeLocalOnly: true }))![0]).toMatchObject({ evidenceUrls: [PAGE, NEW_PAGE] });
    // It counts as named where the answer shows it.
    await observe(pair, NEW_PAGE, { includeLocalOnly: true });
    expect(companies(pair)).toEqual([]);
    await observe(pair, NEW_PAGE);
    expect(companies(pair)).toEqual(["Acme"]);
  });

  it("a private reason: the pages of the private jobs count as named for everybody", async () => {
    const pair = pairOf();
    await observe(pair, PAGE);
    createContactEmployment({ ...pair, title: "Adviser", scope: "local_only", source: "agent", metadata: { contactWebResearch: { observations: [{ evidenceUrl: NEW_PAGE, observedAt: 1 }] } } });
    await reject(pair, { scope: "local_only" });
    await observe(pair, NEW_PAGE);
    expect(companies(pair)).toEqual([]);
  });

  it("with the flag, a private job there suspends the rejection", async () => {
    const pair = await rejected();
    const answers = async () => [await readRejected(pair), await call("link_contact_to_org", pair)];
    const before = await answers();
    createContactEmployment({ ...pair, title: "Adviser", isCurrent: true, scope: "local_only", source: "agent" });
    expect(await answers()).toEqual(before);
    expect(await readRejected(pair, { includeLocalOnly: true })).toBeUndefined();
  });

  it("of several rejections only the newest decides: a removal without a reason, a new page or a hand ends them", async () => {
    for (const back of ["removal", "page", "hand"]) {
      resetCoreTables();
      const pair = await rejected();
      await reject(pair, { reason: "The newer reason" });
      if (back === "page") await observe(pair, NEW_PAGE);
      else if (back === "hand") await post(pair, { createdVia: "manual" });
      else createContactEmployment({ ...pair, isCurrent: true, source: "import:linkedin_csv" });
      if (back === "removal") await call("unlink_contact_from_org", pair);
      else await call("update_contact", { contactId: pair.contactId, employments: [] });
      expect(await readRejected(pair)).toBeUndefined();
    }
  });

  it("leaves a private link of a person without a job alone", async () => {
    const pair = pairOf();
    const answer = await reject(pair);
    upsertGraphEdge({ srcType: "contact", srcId: pair.contactId, dstType: "org", dstId: pair.orgId, edgeType: "works_at", scope: "local_only" });
    expect(await reject(pair)).toEqual(answer);
    expect(db.select().from(graphEdges).where(eq(graphEdges.edgeType, "works_at")).all()).toMatchObject([{ scope: "local_only" }]);
  });

  it("a script on the forms' routes reads no more than update_contact, and one that only private entries tell of doesn't stop it", async () => {
    const pair = await rejected({ scope: "local_only" });
    const answers = [await (await post(pair)).json(), await (await put(pair.contactId, { company: "Acme" })).json()];
    expect(answers).toMatchObject([{ rejectedCompany: { redacted: true } }, { notStored: [{ companies: [{ redacted: true }] }] }]);
    expect(JSON.stringify(answers)).not.toMatch(/Another Ida|acme\.example\/team/);
    for (const write of [() => post(pair), () => put(pair.contactId, { company: "Acme" })]) {
      resetCoreTables();
      Object.assign(pair, pairOf("local_only"));
      await reject(pair);
      await write();
      expect(companies(pair)).toEqual(["Acme"]);
    }
  });

  type World = { orgScope?: "shared" | "local_only"; hasJob?: boolean; reason?: string; act: (pair: Pair) => Promise<unknown> };
  /** A shared company has a private job here, and a private company a shared one. */
  const world = async ({ orgScope = "shared", hasJob = true, reason, act }: World) => {
    resetCoreTables();
    const pair = pairOf(orgScope);
    const metadata = { contactWebResearch: { observations: [{ evidenceUrl: NEW_PAGE, observedAt: 1 }] } };
    if (hasJob) createContactEmployment({ ...pair, title: "CEO", isCurrent: true, scope: orgScope === "shared" ? "local_only" : "shared", source: "agent", metadata });
    const ids: string[] = [];
    const print = (value: unknown) => JSON.stringify(value).replace(/[\w-]{21}(?=["\)])|\b1\d{9}\b/g, (id) => {
      if (/^\d+$/.test(id)) return "0";
      if (!ids.includes(id)) ids.push(id);
      return `id${ids.indexOf(id)}`;
    });
    const removal = print(await call("unlink_contact_from_org", { ...pair, reason, evidenceUrls: reason && [PAGE] }));
    return { removal, answer: print(await act(pair)), jobs: companies(pair) };
  };
  const READER: (typeof WRITERS)[number] = ["get_contact", ({ contactId }) => call("get_contact", { contactId })];

  it.each([...WRITERS, READER])("the rejection of a private company: the answer of %s", async (_name, act) => {
    const plain = await world({ orgScope: "local_only", act });
    expect(await world({ orgScope: "local_only", reason: REASON, act })).toEqual({ ...plain, removal: expect.any(String) });
  });

  const OBSERVER: (typeof WRITERS)[number] = ["enrich_contact, a page of the private job", (pair) => observe(pair, NEW_PAGE)];
  it.each([...WRITERS, READER, OBSERVER])("%s answers the same when only a private job was removed and when there was none", async (_name, act) => {
    const none = await world({ hasJob: false, reason: REASON, act });
    expect(await world({ reason: REASON, act })).toEqual(none);
    expect(none.answer).toContain(act === OBSERVER[1] ? "written" : REASON);
  });

  it.each(["shared", "local_only"] as const)("with the flag the rejection holds and is readable with the removed job (%s company)", async (scope) => {
    const flag = { includeLocalOnly: true };
    const { answer, jobs } = await world({ orgScope: scope, reason: REASON, act: async ({ contactId, orgId }) => {
      await call("enrich_contact", { contactId, company: "Acme", ...flag });
      await call("update_contact", { contactId, company: "Acme", ...flag });
      await call("upsert_edge", { srcType: "contact", srcId: contactId, dstType: "org", dstId: orgId, edgeType: "works_at", ...flag });
      return [people({ contactId, orgId }), await readRejected({ contactId, orgId }, flag)];
    } });
    expect(jobs).toEqual([]);
    expect(JSON.parse(answer)).toMatchObject([[], [{ reason: REASON, evidenceUrls: [PAGE, NEW_PAGE], jobs: [{ title: "CEO" }], scope }]]);
  });
});
