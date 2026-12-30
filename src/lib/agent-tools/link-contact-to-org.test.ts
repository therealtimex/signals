import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/orgs/[id]/contacts/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db } from "@/lib/db/client";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { createContact } from "@/lib/db/queries/contacts";
import { logInteraction } from "@/lib/db/queries/interactions";
import { listOrgPeople } from "@/lib/db/queries/org-people";
import { createOrg } from "@/lib/db/queries/orgs";
import { contactEmployments, contacts, graphEdges, orgActivities, orgs } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

/** Linking a contact to a company where the contact has that current job already (#628, gap 10). */

let orgId: string;
let contactId: string;

beforeEach(() => {
  resetCoreTables();
  orgId = createOrg({ name: "Alder" }).id;
  contactId = createContact({ name: "Ada Lovelace" }).id;
});

type JobInput = Partial<Parameters<typeof createContactEmployment>[0]>;
const addJob = (job: JobInput = {}) => createContactEmployment({ contactId, orgId, source: "test", ...job });
const link = (input: Record<string, unknown> = {}) =>
  invokeAgentTool("link_contact_to_org", { orgId, contactId, ...input }) as Promise<{
    changed: boolean;
    employment: Record<string, unknown>;
    message: string;
  }>;
const post = (body: Record<string, unknown> = {}) =>
  POST(
    new NextRequest(`http://localhost/api/orgs/${orgId}/contacts`, {
      method: "POST",
      body: JSON.stringify({ contactId, ...body }),
    }),
    { params: Promise.resolve({ id: orgId }) },
  );
const makeOrgPrivate = () => db.update(orgs).set({ scope: "local_only" }).where(eq(orgs.id, orgId)).run();
/** Everything that a link can write. */
const stored = () => ({
  jobs: db.select().from(contactEmployments).all(),
  edges: db.select().from(graphEdges).all(),
  activities: db.select().from(orgActivities).all(),
  contacts: db.select().from(contacts).all(),
  orgs: db.select().from(orgs).all(),
});

/** The whole answer: the same form whatever the job is, without its id, so that it doesn't tell of a private one. */
const unchanged = () => ({
  changed: false,
  employment: { contactId, orgId, isCurrent: true },
  message: "The contact already has a current job at this company. Nothing was changed.",
});
const CONFLICT = { code: "CONFLICT", message: "A current employment already exists" };

describe("link_contact_to_org when the job is there already", () => {
  it("succeeds after create_contact linked the contact to the company", async () => {
    const created = (await invokeAgentTool("create_contact", { name: "Grace Hopper", company: "Alder" })) as { id: string };
    contactId = created.id;
    const before = stored();

    const answer = await link();

    expect(answer).toEqual(unchanged());
    expect(stored()).toEqual(before);
  });

  it.each([
    ["no title and no start", {}],
    ["a null title and start", { title: null, startedAt: null }],
    ["a blank title", { title: "  " }],
    ["the same title", { title: " Founder " }],
    ["the same start", { startedAt: 1_700_000_000 }],
    ["both", { title: "Founder", startedAt: 1_700_000_000, isCurrent: true }],
  ])("writes nothing for %s", async (_name, sent) => {
    addJob({ title: "Founder", startedAt: 1_700_000_000 });
    const before = stored();

    await expect(link(sent)).resolves.toEqual(unchanged());
    expect(stored()).toEqual(before);
  });

  it.each([
    ["another title", { title: "Advisor" }],
    ["a title in other letters", { title: "founder" }],
    ["another start", { startedAt: 1_600_000_000 }],
    ["the same title and another start", { title: "Founder", startedAt: 1_600_000_000 }],
  ])("stays a conflict for %s", async (_name, sent) => {
    addJob({ title: "Founder", startedAt: 1_700_000_000 });
    const before = stored();

    await expect(link(sent)).rejects.toMatchObject(CONFLICT);
    expect(stored()).toEqual(before);
  });

  it("stays a conflict for a title when the stored job has none", async () => {
    addJob();
    await expect(link({ title: "Founder" })).rejects.toMatchObject(CONFLICT);
  });

  it("gives no id of the job; list_org_contacts has that of a shared one", async () => {
    const job = addJob({ title: "Founder" });
    expect(JSON.stringify(await link())).not.toContain(job.id);
    await expect(invokeAgentTool("list_org_contacts", { orgId })).resolves.toMatchObject({ people: [{ employment: { id: job.id } }] });
  });

  it("finds the job with the sent title among several", async () => {
    addJob({ title: "Founder", startedAt: 1_700_000_000 });
    addJob({ title: "Advisor", startedAt: 1_600_000_000 });
    await expect(link({ title: "Advisor" })).resolves.toEqual(unchanged());
  });

  it("still links a former employee, a past job, and somebody with a job at another company", async () => {
    addJob({ title: "Intern", isCurrent: false });
    await expect(link({ title: "Founder" })).resolves.toMatchObject({ changed: true, employment: { title: "Founder" } });
    for (let call = 0; call < 2; call += 1) {
      await expect(link({ title: "Trainee", isCurrent: false })).resolves.toMatchObject({ changed: true });
    }
    orgId = createOrg({ name: "Birch" }).id;
    await expect(link()).resolves.toMatchObject({ changed: true, employment: { orgId }, message: "Contact linked to company." });
    expect(db.select().from(contactEmployments).all().filter((job) => job.isCurrent)).toHaveLength(2);
  });
});

describe("link_contact_to_org and private jobs", () => {
  const hidden = { title: "Secret title", startedAt: 1_700_000_000 };
  const privateJobs: [string, () => { id: string }][] = [
    ["a private job", () => addJob({ ...hidden, scope: "local_only" })],
    ["a job at a private company", () => { makeOrgPrivate(); return addJob(hidden); }],
  ];

  it.each(privateJobs)("answers for %s as for any other", async (_name, prepare) => {
    const job = prepare();
    const before = stored();

    const answer = await link();

    expect(answer).toEqual(unchanged());
    expect(JSON.stringify(answer)).not.toContain(job.id);
    expect(stored()).toEqual(before);
  });

  it.each(privateJobs)("does not tell whether a title or start is that of %s", async (_name, prepare) => {
    prepare();
    const answers = [];
    for (const sent of [{ title: "Secret title" }, { title: "Guess" }, { startedAt: 1_700_000_000 }, { startedAt: 1 }]) {
      answers.push(await link(sent).catch((error) => ({ code: error.code, message: error.message, details: error.details })));
    }
    for (const answer of answers) expect(answer).toEqual({ ...CONFLICT, details: undefined });
  });

  it("does not tell of a private job beside a shared one", async () => {
    addJob({ title: "Founder" });
    addJob({ title: "Secret title", scope: "local_only", startedAt: 1_700_000_000 });
    await expect(link()).resolves.toEqual(unchanged());
    await expect(link({ title: "Secret title" })).rejects.toMatchObject(CONFLICT);
  });
});

describe("POST /api/orgs/:id/contacts when the job is there already", () => {
  afterEach(() => void vi.useRealTimers());

  it("answers 201 for a new link and 200 with the same person for the next one", async () => {
    vi.setSystemTime(new Date()); // The strength has the time of its calculation.
    const first = await post({ title: "Founder" });
    expect(first.status).toBe(201);
    const person = await first.json();
    const before = stored();

    const second = await post({ title: "Founder" });

    expect(second.status).toBe(200);
    expect(await second.json()).toEqual(person);
    expect(stored()).toEqual(before);
  });

  it("finds the person beyond the first page, for a new link and for one that is there", async () => {
    contactId = createContact({ name: "Zora Neale" }).id;
    for (let index = 0; index < 26; index += 1) {
      createContactEmployment({ contactId: createContact({ name: `Colleague ${index}` }).id, orgId, source: "test" });
    }
    for (const status of [201, 200]) {
      const response = await post({ title: "Zookeeper" });
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ contact: { id: contactId }, employment: { title: "Zookeeper" } });
    }
  });

  it("answers with the new job for somebody who has other jobs there", async () => {
    addJob({ title: "Intern", isCurrent: false });
    for (const [title, isCurrent] of [["Founder", true], ["Trainee", false]] as const) {
      const response = await post({ title, isCurrent });
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({ contact: { id: contactId }, employment: { title, isCurrent } });
    }
  });

  it.each([{}, { title: "Secret title" }, { title: "Guess" }, { startedAt: 1_700_000_000 }])("stays a conflict for a private job, sent %o", async (sent) => {
    addJob({ title: "Secret title", startedAt: 1_700_000_000, scope: "local_only" });
    const before = stored();
    const response = await post(sent);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "A current employment already exists", code: "CONFLICT" });
    expect(stored()).toEqual(before);
  });

  it("answers with the shared job beside a private one, as the page lists it", async () => {
    vi.setSystemTime(new Date()); // The strength has the time of its calculation.
    const shared = addJob({ title: "Founder", startedAt: 1 });
    addJob({ title: "Secret title", startedAt: 1_700_000_000, scope: "local_only" });
    logInteraction({ contactId, orgId, interactionType: "call", summary: "Private call", occurredAt: 1_750_000_000, scope: "local_only" });
    const response = await post();
    expect(response.status).toBe(200);
    const person = await response.json();
    expect(person).toMatchObject({ employment: { id: shared.id }, lastInteractionAt: null });
    expect(person).toEqual(listOrgPeople(orgId).data[0]);
    expect((await post({ title: "Secret title" })).status).toBe(409);
  });

  it("treats a private company like any other, as its page lists the job", async () => {
    makeOrgPrivate();
    const job = addJob({ title: "Founder" });
    const response = await post({ title: "Founder" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ employment: { id: job.id } });
    expect((await post({ title: "Advisor" })).status).toBe(409);
  });

  it("stays a conflict for another title", async () => {
    addJob({ title: "Founder" });
    const response = await post({ title: "Advisor" });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "A current employment already exists", code: "CONFLICT" });
  });
});
