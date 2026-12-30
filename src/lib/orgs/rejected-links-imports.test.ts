import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { PUT } from "@/app/api/contacts/[id]/route";
import { POST } from "@/app/api/orgs/[id]/contacts/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { runDedupeMerge } from "@/lib/contacts/dedupe/run-merge";
import { db } from "@/lib/db/client";
import { createContactEmployment, deleteContactEmployment, listContactEmployments, updateContactEmployment } from "@/lib/db/queries/contact-employments";
import { createContact, getContactById } from "@/lib/db/queries/contacts";
import { createOrg, getOrgByDomain, getOrgById, listOrgLinkedContacts, updateOrg } from "@/lib/db/queries/orgs";
import { createTemplate } from "@/lib/db/queries/workflow-templates";
import { orgActivities, orgs, platformAccounts } from "@/lib/db/schema";
import { mergeOrgs } from "@/lib/orgs/dedupe/merge";
import type { SyncResult } from "@/lib/platforms/adapter";
import { syncHimalayaMailScan } from "@/lib/platforms/gmail/himalaya-mail-scan";
import { importLinkedInCsv } from "@/lib/platforms/linkedin/csv-import";
import * as provisioning from "@/lib/rtx/cli-provisioning";
import * as sessions from "@/lib/rtx/runtime-sessions";
import * as threads from "@/lib/rtx/template-thread";
import { googleWays, resetGoogleTables } from "@/test/google-cards";

const box = vi.hoisted(() => ({ mail: [] as unknown[], people: [] as unknown[] }));
vi.mock("@/lib/mail/himalaya", async (original) => ({
  ...(await original<typeof import("@/lib/mail/himalaya")>()),
  listHimalayaEnvelopes: vi.fn(async (_alias: string, folder: string) => ({ envelopes: folder === "INBOX" ? box.mail : [], page: 1, pageSize: 50, hasMore: false })),
}));
vi.mock("@/lib/platforms/gmail/client", () => ({ getGoogleContacts: vi.fn(async () => ({ connections: box.people })) }));

const EMAIL = "ida@acme.example";
const PAGE = "https://acme.example/team";
const NEW_PAGE = "https://news.example/ida-reed-joins-acme";
const REASON = "Another Ida Reed works there";

type Answer = Record<string, unknown> & { rejectedCompanies?: Record<string, unknown>[] };
const call = async (tool: string, input: Record<string, unknown>) => (await invokeAgentTool(tool, input)) as Answer;
const ida = (email?: string) => createContact({ name: "Ida Reed", firstName: "Ida", lastName: "Reed", ...(email ? { email } : {}) }).id;
const acme = () => createOrg({ name: "Acme", domain: "acme.example" }).id;
const reject = (contactId: string, orgId: string, more = {}) => call("unlink_contact_from_org", { contactId, orgId, reason: REASON, evidenceUrls: [PAGE], ...more });
const jobs = (contactId: string) => listContactEmployments(contactId).map((job) => `${getOrgById(job.orgId)!.name}, ${job.title}${job.isCurrent ? " *" : ""}`).sort();
/** Another company "Acme". */
const namesake = (domain?: string) => {
  const { id } = createOrg({ name: `Namesake ${domain}`, ...(domain ? { domain } : {}) });
  db.update(orgs).set({ name: "Acme" }).where(eq(orgs.id, id)).run();
  return id;
};
const people = (orgId: string) => listOrgLinkedContacts(orgId).map(({ id }) => id);
const readRejected = async (contactId: string, more = {}) => (await call("get_contact", { contactId, ...more })).rejectedCompanies;

type Card = { company: string; title: string };
const CARDS: [string, (...cards: Card[]) => Promise<SyncResult>][] = [
  ["a LinkedIn file", async (...cards) => importLinkedInCsv(cards.map(({ company, title }) => (
    { firstName: "Ida", lastName: "Reed", email: EMAIL, company, position: title, connectedOn: "", url: "" })))],
  ...googleWays(box).map(({ way, bring }): (typeof CARDS)[number] => [`Google, ${way}`, (...cards) =>
    bring(...cards.map((card, at) => ({ given: "Ida", family: "Reed", emails: [EMAIL], phone: "+15550100", id: `ida${at}`, ...card })))]),
];
const scan = (email = EMAIL) => {
  box.mail = [{ from: { name: "Ida Reed", addr: email }, date: new Date().toISOString() }];
  return syncHimalayaMailScan("mail-account", { mode: "full" });
};
const ACME = { company: "Acme", title: "CEO" };

beforeEach(() => {
  resetGoogleTables();
  Object.assign(box, { mail: [], people: [] });
  db.insert(platformAccounts)
    .values({ id: "mail-account", platform: "gmail", displayName: "me@example.com", authType: "himalaya", metadata: JSON.stringify({ himalayaAlias: "me" }) })
    .onConflictDoNothing().run();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe.each(CARDS)("a rejected company on a card: %s", (_name, bring) => {
  it("isn't stored, also not the second time, and the result counts it", async () => {
    const [contactId, orgId] = [ida(EMAIL), acme()];
    await reject(contactId, orgId);
    for (const _ of [1, 2]) {
      expect(await bring(ACME)).toMatchObject({ errors: [], rejectedCompanies: 1 });
      expect({ jobs: jobs(contactId), people: people(orgId) }).toEqual({ jobs: [], people: [] });
    }
    expect(await readRejected(contactId)).toMatchObject([{ orgId, reason: REASON }]);
  });

  it("leaves the other jobs to the cards", async () => {
    const [contactId, orgId] = [ida(EMAIL), acme()];
    await reject(contactId, orgId);
    expect(await bring({ company: "Birch", title: "Chair" }, ACME, { ...ACME, title: "Founder" })).toMatchObject({ rejectedCompanies: 1 });
    expect(jobs(contactId)).toEqual(["Birch, Chair *"]);
  });

  it("gives a title without a company to no other job when a company was left out", async () => {
    const [contactId, orgId] = [ida(EMAIL), acme()];
    createContactEmployment({ contactId, orgId: createOrg({ name: "Birch" }).id, isCurrent: true, source: "agent" });
    await reject(contactId, orgId);
    const cards = [{ company: "Acme", title: "" }, { company: "", title: "Chief Clerk" }];
    expect(await bring(...cards)).toMatchObject({ rejectedCompanies: 1 });
    expect(jobs(contactId)).toEqual(["Birch, null *"]);
  });

  it("isn't stored under the name of a company that was merged into it either", async () => {
    const [contactId, old, kept] = [ida(EMAIL), acme(), createOrg({ name: "Zenith" }).id];
    mergeOrgs({ primaryOrgId: kept, secondaryOrgIds: [old] });
    await reject(contactId, kept);
    expect(await bring(ACME)).toMatchObject({ errors: [], rejectedCompanies: 1 });
    expect(jobs(contactId)).toEqual([]);
  });

  it("isn't stored at another company of the same name either, unless the person has a job there", async () => {
    const [contactId, first, second] = [ida(EMAIL), createOrg({ name: "Acme" }).id, namesake()];
    await reject(contactId, second);
    expect(await bring({ company: "ACME", title: "CEO" })).toMatchObject({ errors: [], rejectedCompanies: 1 });
    expect(jobs(contactId)).toEqual([]);
    createContactEmployment({ contactId, orgId: first, isCurrent: true, source: "agent" });
    expect((await bring(ACME)).rejectedCompanies).toBeUndefined();
    expect(listContactEmployments(contactId)).toMatchObject([{ orgId: first, title: "CEO" }]);
  });

  it("is stored for a contact for whom nobody rejected it", async () => {
    const contactId = ida(EMAIL);
    await reject(ida(), acme());
    expect(await bring(ACME)).not.toHaveProperty("rejectedCompanies");
    expect(jobs(contactId)).toEqual(["Acme, CEO *"]);
  });

  it("isn't stored either beside a job there that is shown with `includeLocalOnly`", async () => {
    const [contactId, orgId] = [ida(EMAIL), acme()];
    await reject(contactId, orgId);
    createContactEmployment({ contactId, orgId, title: "Adviser", scope: "local_only", source: "agent" });
    expect(await bring(ACME)).toMatchObject({ rejectedCompanies: 1 });
    expect(jobs(contactId)).toEqual(["Acme, Adviser *"]);
  });

  it("isn't stored when its rejection is followed with `includeLocalOnly`", async () => {
    const [contactId, orgId] = [ida(EMAIL), acme()];
    db.update(orgs).set({ scope: "local_only" }).where(eq(orgs.id, orgId)).run();
    await reject(contactId, orgId);
    expect(await bring(ACME)).not.toHaveProperty("rejectedCompanies");
    expect(jobs(contactId)).toEqual([]);
  });
});

describe("a rejected company in a mail scan", () => {
  it("isn't guessed again either when it was stored without a domain, and no second one is made", async () => {
    const [contactId, orgId] = [ida(EMAIL), createOrg({ name: "Acme" }).id];
    await reject(contactId, orgId);
    await scan();
    expect(jobs(contactId)).toEqual([]);
    expect(getOrgByDomain("acme.example")).toBeUndefined();
  });

  it.each([
    { what: "the other one has the domain", domain: "acme.example", at: 0 },
    { what: "it has the domain", domain: "acme.example", at: 1 },
    { what: "neither has it", domain: undefined, at: 1 },
  ])("isn't guessed again beside another one of the same name: $what", async ({ domain, at }) => {
    const [contactId, first, second] = [ida(EMAIL), createOrg({ name: "Acme" }).id, namesake(domain)];
    await reject(contactId, [first, second][at]);
    const count = db.select().from(orgs).all().length;
    await scan();
    expect({ jobs: jobs(contactId), count: db.select().from(orgs).all().length }).toEqual({ jobs: [], count });
  });

  it("isn't guessed again when it has the domain and another name", async () => {
    const [contactId, orgId] = [ida(EMAIL), createOrg({ name: "Birch Holding", domain: "acme.example" }).id];
    await reject(contactId, orgId);
    await scan();
    expect(jobs(contactId)).toEqual([]);
  });

  it("isn't guessed again from an address with www. when it was stored without a domain", async () => {
    const email = "ida@www.acme.example";
    const [contactId, orgId] = [ida(email), createOrg({ name: "Acme" }).id];
    await reject(contactId, orgId);
    await scan(email);
    expect(jobs(contactId)).toEqual([]);
    expect(getOrgByDomain("acme.example")).toBeUndefined();
  });

  it("isn't guessed from the address again", async () => {
    const [contactId, orgId] = [ida(EMAIL), acme()];
    await reject(contactId, orgId);
    await scan();
    expect({ jobs: jobs(contactId), people: people(orgId) }).toEqual({ jobs: [], people: [] });
  });

  it.each(["job there", "company"])("isn't guessed again with a %s that is shown with `includeLocalOnly`", async (what) => {
    const [contactId, orgId] = [ida(EMAIL), acme()];
    if (what === "company") db.update(orgs).set({ scope: "local_only" }).where(eq(orgs.id, orgId)).run();
    await reject(contactId, orgId);
    if (what !== "company") createContactEmployment({ contactId, orgId, title: "Adviser", scope: "local_only", source: "agent" });
    const before = jobs(contactId);
    await scan();
    expect(jobs(contactId)).toEqual(before);
  });

  it("is guessed when nobody rejected it", async () => {
    const contactId = ida(EMAIL);
    acme();
    await scan();
    expect(jobs(contactId)).toEqual(["Acme, null *"]);
  });
});

const rename = (orgId: string, name: string) => updateOrg(orgId, { name }, { source: "manual", tag: "test" });
const ORDERS = ["rejected, then renamed", "renamed, then rejected"] as const;
/** Rejects the company and calls it Elm, in this order. */
async function rejectAndRename(order: (typeof ORDERS)[number], contactId: string, orgId: string) {
  if (order === ORDERS[0]) await reject(contactId, orgId);
  rename(orgId, "Elm");
  if (order === ORDERS[1]) await reject(contactId, orgId);
}
const KEPT = [["it is kept", true], ["the other one is kept", false]] as const;

describe.each(CARDS)("a rejected company with another name now: %s", (_way, bring) => {
  const ELM = { ...ACME, company: "Elm" };
  const BIRCH = { company: "Birch", title: "Chair" };
  const names = () => db.select().from(orgs).all().map(({ name }) => name).sort();
  /** Ida with the job from a card, and its company. */
  async function brought(...cards: Card[]) {
    const contactId = ida(EMAIL);
    await bring(...cards, ACME);
    return { contactId, orgId: listContactEmployments(contactId).find((job) => getOrgById(job.orgId)!.name === "Acme")!.orgId };
  }
  async function expectLeftOut(contactId: string, ...cards: Card[]) {
    const before = [jobs(contactId), names()];
    for (const card of cards) expect(await bring(card)).toMatchObject({ errors: [], rejectedCompanies: 1 });
    expect([jobs(contactId), names()]).toEqual(before);
  }

  it.each(ORDERS)("isn't stored under its earlier or its new name: %s", async (order) => {
    const { contactId, orgId } = await brought();
    await rejectAndRename(order, contactId, orgId);
    await expectLeftOut(contactId, ACME, ACME, ELM);
    expect(jobs(contactId)).toEqual([]);
  });

  it("isn't stored under any name that it had when it was rejected, or that a card had for it", async () => {
    const { contactId, orgId } = await brought();
    await rejectAndRename("renamed, then rejected", contactId, orgId);
    rename(orgId, "Oak");
    await expectLeftOut(contactId, ACME, ELM, { ...ACME, company: "Oak" });
  });

  it("leaves another company on the cards alone", async () => {
    const { contactId, orgId } = await brought(BIRCH);
    await rejectAndRename("renamed, then rejected", contactId, orgId);
    expect(await bring(BIRCH, ACME)).toMatchObject({ errors: [], rejectedCompanies: 1 });
    expect(jobs(contactId)).toHaveLength(1);
    expect(jobs(contactId)[0]).toMatch(/^Birch, Chair/);
    expect(names()).toEqual(["Birch", "Elm"]);
    for (const { id } of listContactEmployments(contactId)) deleteContactEmployment(id);
    expect((await bring(BIRCH)).rejectedCompanies).toBeUndefined();
    expect(jobs(contactId)).toEqual(["Birch, Chair *"]);
  });

  it("isn't stored when a job that was corrected to another company had the name from a card", async () => {
    const { contactId, orgId } = await brought();
    const [job] = listContactEmployments(contactId);
    updateContactEmployment(job!.id, { orgId: createOrg({ name: "Fir" }).id });
    await rejectAndRename("renamed, then rejected", contactId, orgId);
    await expectLeftOut(contactId, ACME);
    deleteContactEmployment(job!.id);
    await expectLeftOut(contactId, ACME);
  });

  it.each(ORDERS.flatMap((order) => KEPT.map(([way, isKept]) => ({ order, way, isKept }))))("stays away when the contact is merged before or after the card: $order, $way", async ({ order, isKept }) => {
    for (const isCardFirst of [false, true]) {
      resetGoogleTables();
      const { contactId, orgId } = await brought();
      await rejectAndRename(order, contactId, orgId);
      if (isCardFirst) await expectLeftOut(contactId, ACME);
      const other = ida();
      createContactEmployment({ contactId: other, orgId, title: "CTO", isCurrent: true, source: "agent" });
      const [kept, gone] = isKept ? [contactId, other] : [other, contactId];
      expect(mergeContacts({ primaryContactId: kept, secondaryContactIds: [gone] }).leftOutJobs).toHaveLength(1);
      await expectLeftOut(kept, ACME, ELM);
      expect(jobs(kept)).toEqual([]);
    }
  });

  it.each(KEPT)("isn't stored under the name on a card of a contact whose job a merge left out: %s", async (_name, isKept) => {
    const { contactId, orgId } = await brought();
    const rejectedFor = ida();
    await rejectAndRename("renamed, then rejected", rejectedFor, orgId);
    const [kept, gone] = isKept ? [contactId, rejectedFor] : [rejectedFor, contactId];
    expect(mergeContacts({ primaryContactId: kept, secondaryContactIds: [gone] }).leftOutJobs).toHaveLength(1);
    await expectLeftOut(kept, ACME);
    expect(jobs(kept)).toEqual([]);
  });

  it.each(ORDERS)("isn't stored under an earlier name after it became part of another company: %s", async (order) => {
    const { contactId, orgId } = await brought();
    await rejectAndRename(order, contactId, orgId);
    mergeOrgs({ primaryOrgId: createOrg({ name: "Zenith" }).id, secondaryOrgIds: [orgId] });
    await expectLeftOut(contactId, ACME, ELM, { ...ACME, company: "Zenith" });
  });

  it("isn't stored at another company with its earlier name either, unless the person has a job there", async () => {
    const { contactId, orgId } = await brought();
    await rejectAndRename("rejected, then renamed", contactId, orgId);
    const second = createOrg({ name: "Acme" }).id;
    await expectLeftOut(contactId, ACME);
    createContactEmployment({ contactId, orgId: second, isCurrent: true, source: "agent" });
    expect((await bring(ACME)).rejectedCompanies).toBeUndefined();
    expect(listContactEmployments(contactId)).toMatchObject([{ orgId: second, title: "CEO" }]);
  });

  it("doesn't stop a card that means another company, which was renamed and where the person has a job", async () => {
    const { contactId, orgId } = await brought();
    rename(orgId, "Elm");
    await reject(contactId, createOrg({ name: "Acme" }).id);
    expect((await bring({ ...ACME, title: "President" })).rejectedCompanies).toBeUndefined();
    expect(jobs(contactId)).toEqual(["Elm, President *"]);
  });

  it("is known by its name now alone when the rejection has no names, or no card of the person had the earlier one", async () => {
    const { contactId, orgId } = await brought();
    await rejectAndRename("rejected, then renamed", contactId, orgId);
    const [entry] = db.select().from(orgActivities).where(eq(orgActivities.contactId, contactId)).all();
    const { rejection: { names: kept, ...rejection } } = JSON.parse(entry!.metadata!);
    expect(kept).toEqual(["acme"]);
    db.update(orgActivities).set({ metadata: JSON.stringify({ rejection }) }).where(eq(orgActivities.id, entry!.id)).run();
    await expectLeftOut(contactId, ELM);
    await bring(ACME);
    expect(jobs(contactId)).toEqual(["Acme, CEO *"]);

    resetGoogleTables();
    const [other, company] = [ida(EMAIL), createOrg({ name: "Acme" }).id];
    createContactEmployment({ contactId: other, orgId: company, title: "CEO", isCurrent: true, source: "agent" });
    await rejectAndRename("renamed, then rejected", other, company);
    await expectLeftOut(other, ELM);
    await bring(ACME);
    expect(jobs(other)).toEqual(["Acme, CEO *"]);
  });
});

describe("a rejected company with another name now, in a mail scan", () => {
  it.each(ORDERS.flatMap((order) => ["acme.example", undefined].flatMap((domain) => ["a card", "an agent"].map((from) => ({ order, domain, from })))))(
    "is guessed only without its domain and an earlier name: $order, domain $domain, job from $from", async ({ order, domain, from }) => {
      const [contactId, orgId] = [ida(EMAIL), createOrg({ name: "Acme", ...(domain ? { domain } : {}) }).id];
      if (from === "a card") await CARDS[0]![1](ACME);
      else createContactEmployment({ contactId, orgId, title: "CEO", isCurrent: true, source: "agent" });
      await rejectAndRename(order, contactId, orgId);
      await scan();
      const isKnown = domain !== undefined || from === "a card" || order === "rejected, then renamed";
      expect(jobs(contactId)).toEqual(isKnown ? [] : ["Acme, null *"]);
      if (!isKnown) return;
      const other = ida();
      createContactEmployment({ contactId: other, orgId, title: "CTO", isCurrent: true, source: "agent" });
      mergeContacts({ primaryContactId: other, secondaryContactIds: [contactId] });
      await scan();
      expect(jobs(other)).toEqual([]);
    });
});

describe("a job at a company that was merged into the rejected one", () => {
  it.each<[string, (contactId: string, old: string, kept: string) => Promise<unknown>]>([
    ["a person changes it to the company that was kept", async (contactId, _old, kept) => {
      const employments = [{ id: listContactEmployments(contactId)[0].id, orgId: kept, orgName: "Zenith", title: "CEO" }];
      const body = JSON.stringify({ employments, updatedVia: "manual" });
      expect((await PUT(new NextRequest(`http://localhost/api/contacts/${contactId}`, { method: "PUT", body }), { params: Promise.resolve({ id: contactId }) })).status).toBe(200);
      expect(jobs(contactId)).toEqual(["Zenith, CEO *"]);
      await call("update_contact", { contactId, employments: [] });
    }],
    ["it is removed without a reason", (contactId, old) => call("unlink_contact_from_org", { contactId, orgId: old })],
  ])("ends the rejection when %s", async (_name, act) => {
    const [contactId, old, kept] = [ida(EMAIL), acme(), createOrg({ name: "Zenith" }).id];
    mergeOrgs({ primaryOrgId: kept, secondaryOrgIds: [old] });
    await call("link_contact_to_org", { contactId, orgId: old, title: "CEO" });
    await reject(contactId, kept);
    expect(await readRejected(contactId)).toMatchObject([{ orgId: kept }]);
    await act(contactId, old, kept);
    expect(jobs(contactId)).toEqual([]);
    expect(await readRejected(contactId)).toBeUndefined();
  });
});

describe("a merge with a contact that has a job at the rejected company", () => {
  /** Ida, for whom Acme was rejected, and another contact with a job there. */
  async function pair(job: Partial<Parameters<typeof createContactEmployment>[0]> = {}, more = {}) {
    const [rejectedFor, other, orgId] = [ida(EMAIL), ida(), acme()];
    await reject(rejectedFor, orgId, more);
    createContactEmployment({ contactId: other, orgId, title: "CEO", startedAt: 1000, isCurrent: true, source: "agent", ...job });
    createContactEmployment({ contactId: other, orgId: createOrg({ name: "Birch" }).id, title: "Chair", isCurrent: false, source: "agent" });
    return { rejectedFor, other, orgId };
  }
  const page = (evidenceUrl: string) => ({ metadata: { contactWebResearch: { observations: [{ evidenceUrl, observedAt: 1 }] } } });
  const merge = (kept: string, gone: string) => mergeContacts({ primaryContactId: kept, secondaryContactIds: [gone] });
  const WAYS = [["the rejected one is kept", false], ["the other one is kept", true]] as const;

  it.each(WAYS)("leaves the job out and keeps its values: %s", async (_name, isOtherKept) => {
    const { rejectedFor, other, orgId } = await pair(page(PAGE));
    const [kept, gone] = isOtherKept ? [other, rejectedFor] : [rejectedFor, other];
    const { leftOutJobs, dropped } = merge(kept, gone);
    expect(leftOutJobs).toMatchObject([{ contactId: other, title: "CEO", startedAt: 1000, endedAt: null, isCurrent: true, rejectedCompany: { orgId, orgName: "Acme", reason: REASON } }]);
    expect(dropped).toMatchObject({ contactEmployments: 1 });
    expect({ jobs: jobs(kept), people: people(orgId) }).toEqual({ jobs: ["Birch, Chair"], people: [] });
    expect(await readRejected(kept)).toMatchObject([{ orgId, reason: REASON, jobs: [{ title: "CEO", startedAt: 1000 }] }]);
  });

  it.each(WAYS.flatMap(([name, isOtherKept]) => [
    { name, isOtherKept, proof: "a person entered it", job: { source: "manual:link_contact_to_org" } },
    { name, isOtherKept, proof: "it has a new page", job: page(NEW_PAGE) },
  ]))("keeps the job when $proof, which ends the rejection: $name", async ({ isOtherKept, job }) => {
    const { rejectedFor, other, orgId } = await pair(job);
    const [kept, gone] = isOtherKept ? [other, rejectedFor] : [rejectedFor, other];
    expect(merge(kept, gone)).not.toHaveProperty("leftOutJobs");
    expect(jobs(kept)).toEqual(["Acme, CEO *", "Birch, Chair"]);
    await call("unlink_contact_from_org", { contactId: kept, orgId, mode: "mark_former" });
    expect(await readRejected(kept)).toBeUndefined();
  });

  it.each([["with a new page", page(NEW_PAGE)], ["that a person entered", { source: "manual:link_contact_to_org" }]])("keeps a job %s that is shown with `includeLocalOnly`", async (_name, job) => {
    const { rejectedFor, other, orgId } = await pair({ ...job, scope: "local_only" });
    createContactEmployment({ contactId: other, orgId, title: "Clerk", isCurrent: false, source: "agent" });
    expect(merge(rejectedFor, other).leftOutJobs).toMatchObject([{ title: "Clerk" }]);
    expect(jobs(rejectedFor)).toEqual(["Acme, CEO *", "Birch, Chair"]);
    expect(await readRejected(rejectedFor)).toMatchObject([{ evidenceUrls: [PAGE], jobs: [{ title: "Clerk" }] }]);
    expect(await readRejected(rejectedFor, { includeLocalOnly: true })).toBeUndefined();
  });

  it("keeps the values of a job that is shown with `includeLocalOnly`", async () => {
    const { rejectedFor, other } = await pair({ scope: "local_only" });
    expect(merge(rejectedFor, other)).not.toHaveProperty("leftOutJobs");
    expect(jobs(rejectedFor)).toEqual(["Birch, Chair"]);
    expect(await readRejected(rejectedFor)).toMatchObject([{ jobs: [] }]);
    expect(await readRejected(rejectedFor, { includeLocalOnly: true })).toMatchObject([{ jobs: [{ title: "CEO" }] }]);
  });

  it("leaves the job out beside a job of the person there, which stays", async () => {
    const { rejectedFor, other, orgId } = await pair();
    createContactEmployment({ contactId: rejectedFor, orgId, title: "Adviser", isCurrent: true, scope: "local_only", source: "agent" });
    expect(merge(rejectedFor, other).leftOutJobs).toMatchObject([{ title: "CEO" }]);
    expect(jobs(rejectedFor)).toEqual(["Acme, Adviser *", "Birch, Chair"]);
  });

  it("leaves out a job whose page is known from the removed one", async () => {
    const [rejectedFor, other, orgId] = [ida(EMAIL), ida(), acme()];
    const job = { orgId, title: "Adviser", scope: "local_only" as const, source: "agent", ...page(NEW_PAGE) };
    createContactEmployment({ contactId: rejectedFor, ...job });
    await reject(rejectedFor, orgId);
    createContactEmployment({ contactId: other, ...job });
    merge(rejectedFor, other);
    expect(jobs(rejectedFor)).toEqual([]);
  });

  const send = (path: string, method: string, body: unknown) => new NextRequest(`http://localhost${path}`, { method, body: JSON.stringify(body) });
  const newJob = (contactId: string, orgId: string, more = {}) => createContactEmployment({ contactId, orgId, title: "CEO", isCurrent: true, source: "agent", ...more });
  /** The other contact's job, edited in a job list. */
  const change = (contactId: string, by: "person" | "agent" | "script", values: Record<string, unknown>) => {
    const employments = [{ id: listContactEmployments(contactId)[0].id, ...values }];
    return by === "agent" ? call("update_contact", { contactId, employments })
      : PUT(send(`/api/contacts/${contactId}`, "PUT", { employments, ...(by === "person" ? { updatedVia: "manual" } : {}) }), { params: Promise.resolve({ id: contactId }) });
  };

  it.each([
    { what: "a person chose the company of an agent's job", source: "agent", by: "person", to: "Acme", left: false },
    { what: "an agent chose the company of a person's job", source: "manual:update_contact", by: "agent", to: "Acme", left: true },
    { what: "a script chose the company of a person's job", source: "manual:update_contact", by: "script", to: "Acme", left: true },
    { what: "a person changed only the title of an agent's job", source: "agent", at: "Acme", by: "person", to: "Acme", left: true },
  ] as const)("counts who named the company: $what", async ({ source, by, to, left, ...more }) => {
    const [rejectedFor, other, orgId] = [ida(EMAIL), ida(), acme()];
    await reject(rejectedFor, orgId);
    newJob(other, "at" in more ? orgId : createOrg({ name: "Birch" }).id, { source });
    await change(other, by, { orgName: to, title: "Chair" });
    expect(jobs(other)).toEqual(["Acme, Chair *"]);
    merge(rejectedFor, other);
    expect(jobs(rejectedFor)).toEqual(left ? [] : ["Acme, Chair *"]);
  });

  it.each(["person", "agent", "script"].flatMap((by) => WAYS.map(([way, isOtherKept]) => ({ by, way, isOtherKept }))))("goes by who named the company of an agent's current job alone: $by, $way", async ({ by, isOtherKept }) => {
    const [rejectedFor, other, orgId] = [ida(EMAIL), ida(), acme()];
    await reject(rejectedFor, orgId);
    newJob(other, orgId);
    if (by === "agent") await call("update_contact", { contactId: other, company: "Acme" });
    else {
      const body = { company: "Acme", ...(by === "person" ? { updatedVia: "manual" } : {}) };
      expect((await PUT(send(`/api/contacts/${other}`, "PUT", body), { params: Promise.resolve({ id: other }) })).status).toBe(200);
    }
    expect(listContactEmployments(other)).toMatchObject([{ orgId, title: "CEO", isCurrent: true, source: by === "person" ? "manual:update_contact" : "agent" }]);
    const [kept, gone] = isOtherKept ? [other, rejectedFor] : [rejectedFor, other];
    merge(kept, gone);
    expect(jobs(kept)).toEqual(by === "person" ? ["Acme, CEO *"] : []);
  });

  it("marks no job as a person's that is only made current in the contact form", async () => {
    const [rejectedFor, other, orgId] = [ida(EMAIL), ida(), acme()];
    await reject(rejectedFor, orgId);
    newJob(other, orgId, { isCurrent: false });
    await change(other, "person", { orgId, title: "CEO", isCurrent: true });
    expect(jobs(other)).toEqual(["Acme, CEO *"]);
    expect(merge(rejectedFor, other).leftOutJobs).toHaveLength(1);
  });

  it("keeps a person's job that an agent sends with the company that its own was merged into", async () => {
    const [rejectedFor, other, old, kept] = [ida(EMAIL), ida(), acme(), createOrg({ name: "Zenith" }).id];
    mergeOrgs({ primaryOrgId: kept, secondaryOrgIds: [old] });
    await reject(rejectedFor, kept);
    newJob(other, old, { source: "manual:update_contact" });
    await change(other, "agent", { orgId: kept });
    merge(rejectedFor, other);
    expect(jobs(rejectedFor)).toEqual(["Zenith, CEO *"]);
  });

  it.each([
    { what: "that a person entered", job: { source: "manual:update_contact" }, isKept: true },
    { what: "with a new page", job: page(NEW_PAGE), isKept: true },
    { what: "with a page that is shown with `includeLocalOnly`", job: { ...page(NEW_PAGE), scope: "local_only" }, isKept: false },
  ])("goes by both when a job $what is merged with an agent's", async ({ job, isKept }) => {
    const ways: [string, (agents: string, other: string, rejectedFor: string) => string][] = [
      ["Two merges", (agents, other, rejectedFor) => (merge(agents, other), merge(agents, rejectedFor), agents)],
      ["Two merges, the rejected one kept", (agents, other, rejectedFor) => (merge(agents, other), merge(rejectedFor, agents), rejectedFor)],
      ["One merge", (agents, other, rejectedFor) => mergeContacts({ primaryContactId: agents, secondaryContactIds: [other, rejectedFor] }).primaryContactId],
      ["One merge, the rejected one first", (agents, other, rejectedFor) => mergeContacts({ primaryContactId: agents, secondaryContactIds: [rejectedFor, ...(isKept ? [other] : [])] }).primaryContactId],
    ];
    for (const [name, run] of ways) {
      const [rejectedFor, agents, other, orgId] = [ida(), ida(), ida(), createOrg({ name }).id];
      await reject(rejectedFor, orgId);
      newJob(agents, orgId);
      newJob(other, orgId, job);
      const shared = listContactEmployments(run(agents, other, rejectedFor)).filter(({ scope }) => scope === "shared");
      expect(shared).toMatchObject(isKept ? [{ orgId, title: "CEO", isCurrent: true }] : []);
    }
  });

  const bringBack = (contactId: string) =>
    call("enrich_contact", { contactId, employmentObservations: [{ orgName: "Acme", title: "CEO", isCurrent: true, evidenceUrl: NEW_PAGE }] });

  it.each(WAYS)("keeps a job that a new page brought back before the other rejection: %s", async (_name, isOtherKept) => {
    const [rejectedFor, other, orgId] = [ida(EMAIL), ida(), acme()];
    await reject(other, orgId);
    await bringBack(other);
    await reject(rejectedFor, orgId);
    const [kept, gone] = isOtherKept ? [other, rejectedFor] : [rejectedFor, other];
    expect(merge(kept, gone).leftOutJobs).toBeUndefined();
    expect(jobs(kept)).toEqual(["Acme, CEO *"]);
  });

  it.each([
    { order: "the older rejection first", isOlderFirst: true, wasBack: false },
    { order: "the newer rejection first", isOlderFirst: false, wasBack: false },
    { order: "the older rejection first, after one of its own", isOlderFirst: true, wasBack: true },
    { order: "the newer rejection first, after one of its own", isOlderFirst: false, wasBack: true },
  ])("keeps a job with a new page beside two rejections: $order", async ({ isOlderFirst, wasBack }) => {
    const [older, newer, other, orgId] = [ida(), ida(), ida(), acme()];
    if (wasBack) {
      await reject(other, orgId);
      await bringBack(other);
    } else newJob(other, orgId, page(NEW_PAGE));
    await reject(older, orgId);
    await reject(newer, orgId);
    mergeContacts({ primaryContactId: other, secondaryContactIds: isOlderFirst ? [older, newer] : [newer, older] });
    expect(jobs(other)).toEqual(["Acme, CEO *"]);
  });

  it.each(WAYS)("leaves out a job with a page that was known when the company was rejected again: %s", async (_name, isOtherKept) => {
    const [rejectedFor, other, orgId] = [ida(EMAIL), ida(), acme()];
    await reject(rejectedFor, orgId);
    await bringBack(rejectedFor);
    await call("unlink_contact_from_org", { contactId: rejectedFor, orgId });
    await reject(rejectedFor, orgId);
    newJob(other, orgId, page(NEW_PAGE));
    const [kept, gone] = isOtherKept ? [other, rejectedFor] : [rejectedFor, other];
    expect(merge(kept, gone).leftOutJobs).toHaveLength(1);
    expect(jobs(kept)).toEqual([]);
  });

  it.each([["in the contact form", true], ["on the company's page", false]])("goes by who entered an agent's stored job again: %s", async (_name, isForm) => {
    const [rejectedFor, other, orgId] = [ida(EMAIL), ida(), acme()];
    await reject(rejectedFor, orgId);
    const { id } = newJob(other, orgId, { isCurrent: !isForm });
    const employments = [{ id, orgId, orgName: "Acme", title: "CEO", isCurrent: false }, { orgName: "Acme", title: "CEO", isCurrent: false }];
    const answer = isForm
      ? await PUT(send(`/api/contacts/${other}`, "PUT", { employments, updatedVia: "manual" }), { params: Promise.resolve({ id: other }) })
      : await POST(send(`/api/orgs/${orgId}/contacts`, "POST", { contactId: other, createdVia: "manual" }), { params: Promise.resolve({ id: orgId }) });
    expect(answer.status).toBe(200);
    expect(jobs(other)).toEqual([isForm ? "Acme, CEO" : "Acme, CEO *"]);
    merge(rejectedFor, other);
    expect(jobs(rejectedFor)).toEqual(isForm ? ["Acme, CEO"] : []);
  });

  it.each([
    { by: "person", source: "agent", isKept: true },
    { by: "agent", source: "agent", isKept: false },
    { by: "agent", source: "manual:update_contact", isKept: true },
  ] as const)("goes by who entered a stored job when a list without ids has it: $by, $source", async ({ by, source, isKept }) => {
    const [rejectedFor, other, orgId] = [ida(EMAIL), ida(), acme()];
    await reject(rejectedFor, orgId);
    const { id } = newJob(other, orgId, { source });
    const employments = [{ orgName: "Acme", title: "CEO" }];
    if (by === "agent") await call("update_contact", { contactId: other, employments });
    else expect((await PUT(send(`/api/contacts/${other}`, "PUT", { employments, updatedVia: "manual" }), { params: Promise.resolve({ id: other }) })).status).toBe(200);
    expect(listContactEmployments(other)).toMatchObject([{ id, title: "CEO", isCurrent: true }]);
    merge(rejectedFor, other);
    expect(jobs(rejectedFor)).toEqual(isKept ? ["Acme, CEO *"] : []);
  });

  it("names who had each job before the merge", async () => {
    const [rejectedFor, first, second, orgId] = [ida(), ida(), ida(), acme()];
    await reject(rejectedFor, orgId);
    newJob(first, orgId);
    newJob(second, orgId, { title: "CTO" });
    const { leftOutJobs = [] } = mergeContacts({ primaryContactId: first, secondaryContactIds: [second, rejectedFor] });
    expect(leftOutJobs.map(({ title, contactId }) => [title, contactId]).sort()).toEqual([["CEO", first], ["CTO", second]]);
  });

  it.each(WAYS)("keeps a job that came back with a page that only the other's older rejection names: %s", async (_name, isOtherKept) => {
    const [rejectedFor, other, orgId] = [ida(EMAIL), ida(), acme()];
    await reject(rejectedFor, orgId, { evidenceUrls: [PAGE, NEW_PAGE] });
    await reject(other, orgId);
    await call("enrich_contact", { contactId: other, employmentObservations: [{ orgName: "Acme", title: "CEO", isCurrent: true, evidenceUrl: NEW_PAGE }] });
    const [kept, gone] = isOtherKept ? [other, rejectedFor] : [rejectedFor, other];
    expect(merge(kept, gone).leftOutJobs).toBeUndefined();
    expect(jobs(kept)).toEqual(["Acme, CEO *"]);
  });

  it.each([["CEO", []], ["CTO", ["CEO"]]])("with several contacts, names no job that a later one brings: %s", async (title, named) => {
    const [rejectedFor, agents, persons, orgId] = [ida(), ida(), ida(), acme()];
    await reject(rejectedFor, orgId);
    newJob(agents, orgId);
    newJob(persons, orgId, { title, source: "manual:update_contact" });
    const { leftOutJobs = [] } = mergeContacts({ primaryContactId: rejectedFor, secondaryContactIds: [agents, persons] });
    expect(leftOutJobs.map((job) => job.title)).toEqual(named);
    expect(jobs(rejectedFor)).toEqual([`Acme, ${title} *`]);
  });

  it.each(WAYS)("goes by the newest rejection of both contacts: %s", async (_name, isOtherKept) => {
    const REASON_2 = "She only spoke there";
    for (const isOver of [false, true]) {
      const [rejectedFor, other, orgId] = [ida(), ida(), createOrg({ name: `Acme ${isOver}` }).id];
      await reject(rejectedFor, orgId);
      await reject(other, orgId, { reason: REASON_2 });
      newJob(other, orgId);
      if (isOver) {
        await call("unlink_contact_from_org", { contactId: other, orgId });
        newJob(other, orgId);
      }
      const [kept, gone] = isOtherKept ? [other, rejectedFor] : [rejectedFor, other];
      const { leftOutJobs } = merge(kept, gone);
      if (isOver) {
        expect(leftOutJobs).toBeUndefined();
        expect(jobs(kept)).toEqual(["Acme true, CEO *"]);
      } else {
        expect(leftOutJobs).toMatchObject([{ title: "CEO", rejectedCompany: { reason: REASON_2, jobs: [{ title: "CEO" }] } }]);
        expect(await readRejected(kept)).toMatchObject([{ reason: REASON_2, jobs: [{ title: "CEO" }] }]);
      }
    }
  });

  it("leaves out a job that is still stored at a company that was merged into the rejected one", async () => {
    const [rejectedFor, other, old, kept] = [ida(EMAIL), ida(), acme(), createOrg({ name: "Zenith" }).id];
    await reject(rejectedFor, old);
    mergeOrgs({ primaryOrgId: kept, secondaryOrgIds: [old] });
    newJob(other, old);
    expect(merge(rejectedFor, other).leftOutJobs).toMatchObject([{ title: "CEO", rejectedCompany: { orgId: kept } }]);
    expect(jobs(rejectedFor)).toEqual([]);
  });

  it("is named in the message of the merge run", async () => {
    const { rejectedFor, other } = await pair();
    const template = createTemplate({ name: "Deduplicate", templateType: "pruning", config: "{}" });
    vi.stubEnv("RTX_APP_ID", "signals-test");
    vi.spyOn(provisioning, "ensureRtxWorkspace").mockResolvedValue("signals");
    vi.spyOn(threads, "getOrCreateTemplateThread").mockResolvedValue({ threadSlug: "thread" } as never);
    const sent = vi.spyOn(sessions, "appendRtxThreadMessage").mockResolvedValue(undefined as never);
    await runDedupeMerge({ groups: [{ primaryContactId: rejectedFor, secondaryContactIds: [other] }], templateId: template.id });
    expect(JSON.stringify(sent.mock.calls)).toContain("Not kept, because the company was rejected for this person: CEO at Acme");
  });

  it("knows a page of each of two jobs that became one, at a company that is shown with `includeLocalOnly`", async () => {
    const [contactId, other, orgId] = [ida(EMAIL), ida(), acme()];
    newJob(contactId, orgId);
    newJob(other, orgId, { ...page(NEW_PAGE), scope: "local_only" });
    db.update(orgs).set({ scope: "local_only" }).where(eq(orgs.id, orgId)).run();
    merge(contactId, other);
    expect(listContactEmployments(contactId)).toMatchObject([{ scope: "local_only" }]);
    await reject(contactId, orgId, { includeLocalOnly: true });
    await call("enrich_contact", { contactId, includeLocalOnly: true, employmentObservations: [{ orgName: "Acme", title: "CEO", isCurrent: true, evidenceUrl: NEW_PAGE }] });
    expect(jobs(contactId)).toEqual([]);
  });

  it("goes as usual for a company that is shown with `includeLocalOnly`", async () => {
    const [rejectedFor, other, orgId] = [ida(EMAIL), ida(), acme()];
    db.update(orgs).set({ scope: "local_only" }).where(eq(orgs.id, orgId)).run();
    await reject(rejectedFor, orgId);
    createContactEmployment({ contactId: other, orgId, title: "CEO", isCurrent: true, source: "agent" });
    expect(merge(rejectedFor, other)).not.toHaveProperty("leftOutJobs");
    expect(jobs(rejectedFor)).toEqual(["Acme, CEO *"]);
  });

  it("brings no link without a job either", async () => {
    const [rejectedFor, other, orgId] = [ida(EMAIL), ida(), acme()];
    await reject(rejectedFor, orgId);
    await call("upsert_edge", { srcType: "contact", srcId: other, dstType: "org", dstId: orgId, edgeType: "works_at" });
    expect(people(orgId)).toEqual([other]);
    expect(merge(rejectedFor, other)).not.toHaveProperty("leftOutJobs");
    expect(people(orgId)).toEqual([]);
  });

  it("holds for each of several contacts, and a preview changes nothing", async () => {
    const { rejectedFor, other, orgId } = await pair();
    const third = ida();
    createContactEmployment({ contactId: third, orgId, title: "CTO", isCurrent: true, source: "agent" });
    const input = { primaryContactId: other, secondaryContactIds: [third, rejectedFor] };
    expect(mergeContacts({ ...input, options: { dryRun: true } })).not.toHaveProperty("leftOutJobs");
    expect(jobs(other)).toEqual(["Acme, CEO *", "Birch, Chair"]);
    expect(mergeContacts(input).leftOutJobs?.map(({ title }) => title).sort()).toEqual(["CEO", "CTO"]);
    expect(jobs(other)).toEqual(["Birch, Chair"]);
  });

  const form = (contactId: string, updatedVia?: string) =>
    PUT(send(`/api/contacts/${contactId}`, "PUT", { employments: [{ orgName: "Acme", title: "CEO" }], updatedVia }), { params: Promise.resolve({ id: contactId }) });
  const companyPage = (contactId: string, orgId: string, createdVia?: string) =>
    POST(send(`/api/orgs/${orgId}/contacts`, "POST", { contactId, title: "CEO", createdVia }), { params: Promise.resolve({ id: orgId }) });
  it.each([
    { by: "the contact form", add: (id: string) => form(id, "manual"), company: "Acme" },
    { by: "a script on its route", add: (id: string) => form(id), company: null },
    { by: "the company's page", add: (id: string, orgId: string) => companyPage(id, orgId, "manual"), company: "Acme" },
    { by: "a script on that route", add: (id: string, orgId: string) => companyPage(id, orgId), company: null },
  ])("with a job that was added by $by", async ({ add, company }) => {
    const [rejectedFor, other, orgId] = [ida(EMAIL), ida(), acme()];
    await reject(rejectedFor, orgId);
    expect((await add(other, orgId)).ok).toBe(true);
    merge(rejectedFor, other);
    expect(getContactById(rejectedFor)!.company).toBe(company);
  });
});

it.each(["name", "id"])("is named at the known contact when create_contact sends its %s in employments", async (by) => {
  const [contactId, orgId] = [ida(EMAIL), acme()];
  await reject(contactId, orgId);
  const { possibleDuplicates } = await call("create_contact", { name: "Ida Reed", employments: [by === "id" ? { orgId } : { orgName: "Acme" }] });
  expect(possibleDuplicates).toMatchObject([{ id: contactId, rejectedCompany: { orgId, reason: REASON } }]);
});
