// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cloneElement, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { GET, PUT } from "@/app/api/contacts/[id]/route";
import { GET as GET_COMPANY } from "@/app/api/orgs/[id]/route";
import ContactDetailPage from "@/app/dashboard/contacts/[id]/page";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db } from "@/lib/db/client";
import { applyCardJobs } from "@/lib/db/queries/contact-employment-writes";
import { createContactEmployment, deleteContactEmployment, getContactEmploymentById, listContactEmployments, updateContactEmployment } from "@/lib/db/queries/contact-employments";
import { archiveContact, createContact, getContactById } from "@/lib/db/queries/contacts";
import { createOrg, getOrgById, updateOrg } from "@/lib/db/queries/orgs";
import { contactEmployments, orgs } from "@/lib/db/schema";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { initialDrafts, toLinkAgain } from "@/lib/contact-employment-draft";
import { formatDay } from "@/lib/employment-period";
import { mergeOrgs } from "@/lib/orgs/dedupe/merge";
import { checkRejection, listRejectedCompanies, listRejectedForPage, type RejectedOnPage } from "@/lib/orgs/rejected-links";
import { resetCoreTables } from "@/test/db";

const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router, usePathname: () => "/dashboard/contacts/c1", notFound: () => { throw new Error("not found"); } }));

const REASON = "Another Ida Reed works there";
const PAGE = "https://acme.example/team";
const START = 1_583_020_800; // 1 Mar 2020
const NOTE = "Acme was rejected for this contact. Saving links it again.";

const ida = () => createContact({ name: "Ida Reed", firstName: "Ida", lastName: "Reed" }).id;
const acme = () => createOrg({ name: "Acme" }).id;
const addJob = (contactId: string, orgId: string, more = {}) =>
  createContactEmployment({ contactId, orgId, title: "CEO", startedAt: START, isCurrent: true, source: "agent", ...more }).id;
const reject = (contactId: string, orgId: string, more = {}) =>
  invokeAgentTool("unlink_contact_from_org", { contactId, orgId, reason: REASON, evidenceUrls: [PAGE], includeLocalOnly: true, ...more });
const jobs = (contactId: string) => listContactEmployments(contactId).map((job) =>
  [getOrgById(job.orgId)!.name, job.title, job.startedAt, job.endedAt, job.isCurrent, job.scope].join(", ")).sort();
const put = (id: string, body: object) =>
  PUT(new NextRequest(`http://localhost/api/contacts/${id}`, { method: "PUT", body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });

describe("the companies that are rejected for a contact (#747)", () => {
  let root: Root;
  let container: HTMLDivElement;
  /** What a read of the contact, or of the company, answers in place of the route. */
  let answer: (() => Promise<Response>) | undefined;
  let companyAnswer: (() => Promise<Response>) | undefined;
  /** Each save waits for it. */
  let hold: Promise<void> | undefined;
  /** What comes in place of the answer to a save that was stored. */
  let lose: (() => Promise<Response>) | undefined;

  const show = async (id: string) => {
    const page = (await ContactDetailPage({ params: Promise.resolve({ id }) })) as ReactElement;
    await act(async () => root.render(page));
  };
  const card = () => container.querySelector('[data-contact-detail-section="rejected-companies"]');
  const form = () => document.querySelector('[role="dialog"]');
  const press = async (label: string, within: ParentNode = form() ?? document) => {
    const button = [...within.querySelectorAll("button")].find((one) => (one.getAttribute("aria-label") ?? one.textContent)?.trim() === label);
    expect(button, label).toBeTruthy();
    await act(async () => button!.click());
  };

  const button = (label: string) => card()!.querySelector(`button[aria-label="${label}"]`)!;
  const says = () => card()!.querySelector('[role="alert"]')?.textContent;
  const gate = () => {
    let open!: () => void;
    const wait = new Promise<void>((done) => { open = done; });
    return { wait, open: () => act(async () => open()) };
  };

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    resetCoreTables();
    answer = companyAnswer = undefined;
    hold = lose = undefined;
    router.refresh.mockReset();
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const [, kind, id] = /^\/api\/(contacts|orgs)\/([^/?]+)(?:\?rejectedCompanies=true)?$/.exec(url) ?? [];
      if (!id) return Response.json({}, { status: 404 });
      if (kind === "orgs") return companyAnswer ? companyAnswer() : GET_COMPANY(new NextRequest(`http://localhost${url}`), { params: Promise.resolve({ id }) });
      if (init?.method === "PUT") {
        await hold;
        const answered = await put(id, JSON.parse(String(init.body)));
        return lose ? lose() : answered;
      }
      return answer ? answer() : GET(new NextRequest(`http://localhost${url}`), { params: Promise.resolve({ id }) });
    }));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  });

  it("shows the reason, the removed job and the page, and nothing without a rejection", async () => {
    const [contactId, orgId] = [ida(), acme()];
    addJob(contactId, orgId);
    await show(contactId);
    expect(card()).toBeNull();
    await reject(contactId, orgId);
    await show(contactId);
    const text = card()!.textContent!;
    for (const part of ["Acme", "Rejected by an agent on ", `Reason: ${REASON}`, "Removed: CEO · Mar 2020 – Present", "acme.example/team"]) expect(text).toContain(part);
    expect(text).not.toContain("Private");
    expect(card()!.querySelector(`a[href="${PAGE}"]`)).not.toBeNull();
  });

  it("shows one entry for each company, with its newest reason, the first three and then all", async () => {
    const contactId = ida();
    for (const name of ["Alder", "Birch", "Cedar", "Dogwood"]) await reject(contactId, createOrg({ name }).id);
    const [alder] = listRejectedCompanies(contactId, { showPrivate: true }).filter(({ orgName }) => orgName === "Alder");
    await reject(contactId, alder!.orgId, { reason: "She left before it was founded" });
    await show(contactId);
    const names = () => [...card()!.querySelectorAll("li p:first-child a")].map((link) => link.textContent);
    expect(names()).toHaveLength(3);
    await press("Show all 4");
    expect(names().sort()).toEqual(["Alder", "Birch", "Cedar", "Dogwood"]);
    expect(card()!.textContent).toContain("She left before it was founded");
    await press("Show less");
    expect(names()).toHaveLength(3);
  });

  it.each([
    { what: "a job", removed: [{}] },
    { what: "two jobs", removed: [{}, { title: "Chair", startedAt: null, endedAt: START, isCurrent: false }] },
    { what: "a job without a title", removed: [{ title: null }] },
    { what: "a job that is shown with includeLocalOnly", removed: [{ scope: "local_only" }] },
    { what: "two jobs that are alike, the second shown with includeLocalOnly,", removed: [{}, { scope: "local_only" }] },
    { what: "two jobs that are alike, the first shown with includeLocalOnly,", removed: [{ scope: "local_only" }, {}] },
  ])("brings back $what as it was, when the form is saved", async ({ removed }) => {
    const [contactId, orgId] = [ida(), acme()];
    addJob(contactId, createOrg({ name: "Birch" }).id, { title: "Cook" });
    for (const job of removed) addJob(contactId, orgId, job);
    const before = jobs(contactId);
    await reject(contactId, orgId);
    const without = jobs(contactId);
    expect(without).toHaveLength(1);

    await show(contactId);
    await press("Link again: Acme");
    expect(form()!.textContent).toContain(NOTE);
    expect(jobs(contactId)).toEqual(without);
    await press("Save changes");
    expect(form()).toBeNull();
    expect(jobs(contactId)).toEqual(before);
    expect(listContactEmployments(contactId).filter((job) => job.orgId === orgId).every(({ source }) => source === "manual:update_contact")).toBe(true);
    expect(router.refresh).toHaveBeenCalledTimes(1);
    await show(contactId);
    expect(card()).toBeNull();
  });

  it("shows the dates of a removed job in the form", async () => {
    const [contactId, orgId] = [ida(), acme()];
    addJob(contactId, orgId, { isCurrent: false, endedAt: START });
    addJob(contactId, orgId, { title: "Chair", startedAt: null, scope: "local_only" });
    addJob(contactId, createOrg({ name: "Birch" }).id);
    await reject(contactId, orgId);
    await show(contactId);
    await press("Link again: Acme");
    const lines = [...form()!.querySelectorAll("p")].map((line) => line.textContent!).filter((line) => line.includes(" – "));
    expect(lines).toEqual(["Mar 2020 – Mar 2020", "Start unknown – Present · Private"]);
  });

  it("brings any two jobs back, in both orders, and leaves the others as they are", async () => {
    const states = [{ isCurrent: true }, { isCurrent: false }, { isCurrent: false, endedAt: START }, { isCurrent: false, endedAt: START + 9 }];
    const kinds = [null, "CEO"].flatMap((title) => states.flatMap((state) => (["shared", "local_only"] as const).map((scope) => ({ title, scope, ...state }))));
    const read = (contactId: string) => listContactEmployments(contactId)
      .map(({ orgId, title, startedAt, endedAt, isCurrent, scope }) => JSON.stringify({ orgId, title, startedAt, endedAt, isCurrent, scope })).sort();
    const [orgId, other] = [acme(), createOrg({ name: "Birch" }).id];
    for (const pair of kinds.flatMap((first) => kinds.filter((second) => second !== first).map((second) => [first, second]))) {
      const contactId = ida();
      addJob(contactId, other, { title: null, source: "import:linkedin_csv" });
      for (const job of pair) addJob(contactId, orgId, { startedAt: null, ...job });
      const jobsBefore = read(contactId);
      await reject(contactId, orgId);
      const employments = initialDrafts(getContactById(contactId)!, toLinkAgain(listRejectedForPage(contactId)[0]!));
      expect((await put(contactId, { updatedVia: "manual", employments })).status).toBe(200);
      expect(read(contactId)).toEqual(jobsBefore);
    }
  }, 60_000);

  it("leaves the other jobs as an import brought them", async () => {
    const [contactId, orgId, other] = [ida(), acme(), createOrg({ name: "Birch" }).id];
    addJob(contactId, orgId);
    const id = addJob(contactId, other, { title: null, source: "import:linkedin_csv" });
    const read = () => listContactEmployments(contactId).filter((job) => job.id === id).map(({ title, metadata }) => ({ title, metadata }));
    const before = read();
    await reject(contactId, orgId);
    await show(contactId);
    await press("Link again: Acme");
    await press("Save changes");
    expect(jobs(contactId)).toHaveLength(2);
    expect(read()).toEqual(before);
  });

  it.each(["shared", "local_only"])("brings a job back as a merge of the company keeps those of others (%s)", async (scope) => {
    const [contactId, other, orgId, kept] = [ida(), ida(), acme(), createOrg({ name: "Zenith" }).id];
    db.update(orgs).set({ scope: "local_only" }).where(eq(orgs.id, orgId)).run();
    for (const id of [contactId, other]) addJob(id, orgId, { scope });
    await reject(contactId, orgId);
    mergeOrgs({ primaryOrgId: kept, secondaryOrgIds: [orgId] });
    await show(contactId);
    await press("Link again: Zenith");
    await press("Save changes");
    expect(jobs(other)).toEqual([`Zenith, CEO, ${START}, , true, local_only`]);
    expect(jobs(contactId)).toEqual(jobs(other));
  });

  it("has the jobs of each rejection since the company was last linked", async () => {
    const [contactId, orgId] = [ida(), acme()];
    addJob(contactId, orgId);
    await reject(contactId, orgId);
    await reject(contactId, orgId, { reason: "Checked again" });
    await show(contactId);
    expect(card()!.textContent).toContain("Reason: Checked again");
    expect(card()!.textContent).toContain("Removed: CEO · Mar 2020 – Present");
    await press("Link again: Acme");
    await press("Save changes");
    expect(jobs(contactId)).toEqual([`Acme, CEO, ${START}, , true, shared`]);

    await put(contactId, { updatedVia: "manual", employments: [{ orgId, title: "Chair", startedAt: START }] });
    await reject(contactId, orgId);
    await show(contactId);
    expect([...card()!.querySelectorAll("p")].map((line) => line.textContent!).filter((line) => line.startsWith("Removed"))).toEqual(["Removed: Chair · Mar 2020 – Present"]);
  });

  it("has a job once when its title is empty in one rejection and missing in another", async () => {
    const [contactId, orgId] = [ida(), acme()];
    for (const title of ["", null]) {
      addJob(contactId, orgId, { title });
      await reject(contactId, orgId);
    }
    expect(listRejectedForPage(contactId)[0]!.jobs).toEqual([{ title: null, startedAt: START, endedAt: null, isCurrent: true, scope: "shared" }]);
  });

  it("says that no role is recorded for a removed job with an empty title", async () => {
    const [contactId, orgId] = [ida(), acme()];
    addJob(contactId, orgId);
    await reject(contactId, orgId);
    const page = (await ContactDetailPage({ params: Promise.resolve({ id: contactId }) })) as ReactElement<{ rejectedCompanies: RejectedOnPage[] }>;
    const rejectedCompanies = page.props.rejectedCompanies.map((company) => ({ ...company, jobs: company.jobs.map((job) => ({ ...job, title: "" })) }));
    await act(async () => root.render(cloneElement(page, { rejectedCompanies })));
    expect(card()!.textContent).toContain("Removed: Role not recorded · Mar 2020 – Present");
  });

  it("has the job of one contact after a merge with another one for which the company was rejected later", async () => {
    const [contactId, other, orgId] = [ida(), ida(), acme()];
    addJob(other, orgId);
    await reject(other, orgId);
    await reject(contactId, orgId, { reason: "Checked again" });
    mergeContacts({ primaryContactId: contactId, secondaryContactIds: [other] });
    await show(contactId);
    expect(card()!.textContent).toContain("Removed: CEO · Mar 2020 – Present");
  });

  it("offers the company alone when no job was removed", async () => {
    const contactId = ida();
    await reject(contactId, acme());
    await show(contactId);
    await press("Link again: Acme");
    await press("Save changes");
    expect(jobs(contactId)).toEqual(["Acme, , , , true, shared"]);
  });

  it.each(["renamed", "merged into another one", "shown with includeLocalOnly"])("links a company again that is %s by now", async (what) => {
    const [contactId, orgId, other] = [ida(), acme(), createOrg({ name: "Zenith" }).id];
    addJob(contactId, orgId);
    await reject(contactId, orgId);
    if (what === "renamed") updateOrg(orgId, { name: "Acme Works" }, { source: "manual", tag: "test" });
    else if (what === "shown with includeLocalOnly") db.update(orgs).set({ scope: "local_only" }).where(eq(orgs.id, orgId)).run();
    else mergeOrgs({ primaryOrgId: other, secondaryOrgIds: [orgId] });
    const name = { renamed: "Acme Works", "shown with includeLocalOnly": "Acme" }[what] ?? "Zenith";
    await show(contactId);
    expect(card()!.textContent!.includes("Private")).toBe(what === "shown with includeLocalOnly");
    await press(`Link again: ${name}`);
    await press("Save changes");
    expect(jobs(contactId)).toEqual([`${name}, CEO, ${START}, , true, shared`]);
    expect(getOrgById(orgId)!.scope).toBe(what === "shown with includeLocalOnly" ? "local_only" : "shared");
  });

  it("keeps the rejection when the form is closed, and says so only while the company is in it", async () => {
    const [contactId, orgId] = [ida(), acme()];
    addJob(contactId, orgId);
    addJob(contactId, createOrg({ name: "Birch" }).id);
    await reject(contactId, orgId);
    await show(contactId);
    await press("Link again: Acme");
    await press("Remove role 2");
    expect(form()!.textContent).not.toContain(NOTE);
    await press("Save changes");
    expect(jobs(contactId)).toEqual([`Birch, CEO, ${START}, , true, shared`]);
    await show(contactId);
    await press("Link again: Acme");
    await press("Close");
    expect(card()).not.toBeNull();
    await press("Edit");
    expect(form()!.textContent).not.toContain(NOTE);
    expect(listRejectedCompanies(contactId, { showPrivate: true })).toHaveLength(1);
  });

  it("opens the form with the jobs that are stored then, so one added since the page was opened stays", async () => {
    const [contactId, orgId] = [ida(), acme()];
    addJob(contactId, orgId);
    await reject(contactId, orgId);
    await show(contactId);
    addJob(contactId, createOrg({ name: "Birch" }).id, { title: "Cook" });
    await press("Link again: Acme");
    await press("Save changes");
    expect(jobs(contactId)).toEqual([`Acme, CEO, ${START}, , true, shared`, `Birch, Cook, ${START}, , true, shared`]);
  });

  type Pair = { contactId: string; orgId: string; other: string };
  it.each<[string, (pair: Pair) => void, string]>([
    ["the company was linked again", ({ contactId, orgId }) => { addJob(contactId, orgId); }, "Acme is linked to this contact again. Reload the page."],
    ["it was linked with another job", ({ contactId, orgId }) => { addJob(contactId, orgId, { title: "Chair" }); }, "Acme is linked to this contact again. Reload the page."],
    ["the rejection ended", ({ contactId, orgId }) => { checkRejection({ contactId, orgId }, { showPrivate: true, isByHand: true }); }, "Acme is no longer rejected for this contact. Reload the page."],
    ["the company was merged", ({ orgId }) => { mergeOrgs({ primaryOrgId: createOrg({ name: "Zenith" }).id, secondaryOrgIds: [orgId] }); }, "Acme was merged into another company. Reload the page."],
    ["the company was deleted", ({ orgId }) => { db.delete(orgs).where(eq(orgs.id, orgId)).run(); }, "Acme is no longer in Signals. Reload the page."],
    ["the contact was archived", ({ contactId }) => { archiveContact(contactId, "test"); }, "This contact is archived. Reload the page."],
    ["the contact was merged", ({ contactId, other }) => { mergeContacts({ primaryContactId: other, secondaryContactIds: [contactId] }); }, "This contact was merged into another one. Open the contact that was kept"],
  ])("opens no form when %s since the page was opened", async (_what, change, expected) => {
    const pair = { contactId: ida(), orgId: acme(), other: ida() };
    addJob(pair.contactId, pair.orgId);
    await reject(pair.contactId, pair.orgId);
    await show(pair.contactId);
    change(pair);
    const before = jobs(pair.contactId);
    await press("Link again: Acme");
    expect(form()).toBeNull();
    expect(says()).toBe(expected);
    expect(card()!.querySelector('[role="alert"] a')?.getAttribute("href")).toBe(expected.includes("kept") ? `/dashboard/contacts/${pair.other}` : undefined);
    expect(jobs(pair.contactId)).toEqual(before);
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("opens the form with the jobs that were removed by then", async () => {
    const [contactId, orgId] = [ida(), acme()];
    addJob(contactId, orgId);
    await reject(contactId, orgId);
    await show(contactId);
    addJob(contactId, orgId, { title: "Chair" });
    await reject(contactId, orgId, { reason: "Checked again" });
    await press("Link again: Acme");
    await press("Save changes");
    expect(jobs(contactId)).toEqual(["CEO", "Chair"].map((title) => `Acme, ${title}, ${START}, , true, shared`));
  });

  const type = async (selector: string, value: string) => {
    const input = form()!.querySelector<HTMLInputElement>(selector)!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  /** Two jobs, of which the first in the form is a Baker, and Acme, which is rejected. The form is open, and with Edit the Baker is changed. */
  const openForm = async (how: string) => {
    const [contactId, orgId, birch] = [ida(), acme(), createOrg({ name: "Birch" }).id];
    addJob(contactId, createOrg({ name: "Dogwood" }).id, { title: "Baker", startedAt: START + 9 });
    const cook = addJob(contactId, birch, { title: "Cook" });
    await reject(contactId, orgId);
    db.update(contactEmployments).set({ createdAt: START, updatedAt: START }).where(eq(contactEmployments.id, cook)).run();
    await show(contactId);
    await press(how === "Edit" ? "Edit" : "Link again: Acme");
    if (how === "Edit") await type("#employment-row-0-title", "Head baker");
    return { contactId, birch, cook };
  };

  describe.each(["Link again", "Edit"])("a role that nobody changed in the form (%s)", (how) => {
    it.each<[string, (pair: { cook: string; birch: string }) => void, string]>([
      ["nothing happened to", () => {}, "Birch, Cook"],
      ["was corrected", ({ cook }) => { updateContactEmployment(cook, { title: "Chef", isCurrent: false }); }, "Birch, Chef"],
      ["got another company", ({ cook }) => { updateContactEmployment(cook, { orgId: createOrg({ name: "Cedar" }).id, title: "Chair" }); }, "Cedar, Chair"],
      ["is at a company that was merged", ({ birch }) => { mergeOrgs({ primaryOrgId: createOrg({ name: "Zenith" }).id, secondaryOrgIds: [birch] }); }, "Zenith, Cook"],
    ])("stays as it is by then: one that %s", async (_what, change, expected) => {
      const { contactId, birch, cook } = await openForm(how);
      change({ cook, birch });
      const before = getContactEmploymentById(cook);
      await press("Save changes");
      expect(form()).toBeNull();
      expect(getContactEmploymentById(cook)).toEqual(before);
      expect(jobs(contactId).filter((job) => job.startsWith(expected))).toHaveLength(1);
      expect(jobs(contactId)).toHaveLength(how === "Edit" ? 2 : 3);
    });

    it("stays as it is by then, also when the page was read again behind the form", async () => {
      const { contactId, cook } = await openForm(how);
      updateContactEmployment(cook, { title: "Chef" });
      await show(contactId);
      await press("Save changes");
      expect(form()).toBeNull();
      expect(getContactEmploymentById(cook)!.title).toBe("Chef");
    });

    it("stays as it is by then in the second save of a form that left a field out", async () => {
      const { contactId, cook } = await openForm(how);
      updateContactEmployment(cook, { title: "Chef" });
      await type("#headline", "Engineer");
      await type("#employment-row-0-title", "Head baker");
      await press("Save changes");
      expect(form()!.textContent).toContain("Not saved: headline");
      await show(contactId);
      await type("#employment-row-0-title", "Master baker");
      await press("Save changes");
      expect(jobs(contactId).slice(-2).map((job) => job.split(", ")[1])).toEqual(["Chef", "Master baker"]);
    });

    it("a role that is put back is stored, also when the form left a field out before", async () => {
      const { contactId } = await openForm(how);
      await type("#headline", "Engineer");
      await type("#employment-row-0-title", "Head baker");
      await press("Save changes");
      expect(form()!.textContent).toContain("Not saved: headline");
      await type("#employment-row-0-title", "Baker");
      await press("Save changes");
      expect(jobs(contactId).at(-1)).toContain("Dogwood, Baker");
    });

    it.each(["deleted", "moved to another contact"])("stops the save when it was %s, and the form says so", async (what) => {
      const { contactId, cook } = await openForm(how);
      if (what === "deleted") deleteContactEmployment(cook);
      else db.update(contactEmployments).set({ contactId: ida() }).where(eq(contactEmployments.id, cook)).run();
      const before = jobs(contactId);
      await type("#firstName", "Ada");
      await press("Save changes");
      expect(form()!.textContent).toContain("Could not save the contact: a role in this form was deleted or moved to another contact. Nothing was saved. Reload the page and try again.");
      expect(jobs(contactId)).toEqual(before);
      expect(getContactById(contactId)!.firstName).toBe("Ida");
      expect(listRejectedCompanies(contactId, { showPrivate: true })).toHaveLength(1);
    });
  });

  it.each(["Link again", "Edit"])("leaves a job without a note of its import to the next file (%s)", async (how) => {
    const { contactId, cook } = await openForm(how);
    db.update(contactEmployments).set({ source: "import:linkedin_csv", metadata: "{}" }).where(eq(contactEmployments.id, cook)).run();
    await press("Save changes");
    applyCardJobs(contactId, [{ company: "Birch", title: "Head cook" }], "import:linkedin_csv");
    expect(getContactEmploymentById(cook)!.title).toBe("Head cook");
  });

  it("stores a second role without a title only once", async () => {
    const [contactId, orgId] = [ida(), acme()];
    addJob(contactId, orgId, { title: null, startedAt: null });
    await show(contactId);
    await press("Edit");
    await press("Add Role");
    // The company of the new role comes from the list of companies.
    const send = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => (/^\/api\/orgs\?/.test(url) ? Response.json({ data: [{ id: orgId, name: "Acme" }] }) : send(url, init))));
    const input = [...form()!.querySelectorAll<HTMLInputElement>('input[role="combobox"]')].at(-1)!;
    await act(async () => input.focus());
    await type(`#${input.id}`, "Acme");
    const option = await vi.waitFor(async () => {
      await act(async () => {});
      const found = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((one) => one.textContent === "Acme");
      if (!found) throw new Error("no option");
      return found;
    }, 3_000);
    await act(async () => { option.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); option.click(); });
    await press("Save changes");
    expect(form()).toBeNull();
    expect(jobs(contactId)).toEqual(["Acme, , , , true, shared"]);
  });

  it.each<[string, (() => Promise<Response>) | undefined]>([
    ["had no answer", async () => { throw new TypeError("fetch failed"); }],
    ["was answered by nobody", async () => Response.json({}, { status: 502 })],
    ["failed", async () => Response.json({ error: "Internal server error" }, { status: 500 })],
    ["left a field out", undefined],
  ])("stores what the form shows after a save that %s", async (_what, given) => {
    const { contactId } = await openForm("Edit");
    lose = given;
    if (!given) await type("#headline", "Engineer");
    await press("Save changes");
    expect(jobs(contactId)[1]).toContain("Dogwood, Head baker");
    lose = undefined;
    await type("#employment-row-0-title", "Baker");
    await press("Save changes");
    expect(jobs(contactId)[1]).toContain("Dogwood, Baker");
    expect(jobs(contactId)).toHaveLength(2);
  });

  it("stores what the form shows when the save before it never reached Signals", async () => {
    const { contactId } = await openForm("Edit");
    hold = Promise.reject(new TypeError("fetch failed"));
    await press("Save changes");
    expect(jobs(contactId)[1]).toContain("Dogwood, Baker");
    hold = undefined;
    await press("Save changes");
    expect(jobs(contactId)[1]).toContain("Dogwood, Head baker");
  });

  it("leaves a role that nobody changed as it is by then, also after a save that was refused", async () => {
    const { contactId, cook } = await openForm("Edit");
    lose = async () => Response.json({ error: "no" }, { status: 400 });
    await press("Save changes");
    lose = undefined;
    updateContactEmployment(cook, { title: "Chef" });
    await press("Save changes");
    expect(form()).toBeNull();
    expect(jobs(contactId).map((job) => job.split(", ")[1])).toEqual(["Chef", "Head baker"]);
  });

  it("knows with Link again the roles that it has read, not those of an older page", async () => {
    const { cook } = await openForm("Edit");
    await press("Close");
    updateContactEmployment(cook, { title: "Chef" });
    await press("Link again: Acme");
    updateContactEmployment(cook, { title: "Chair" });
    await press("Save changes");
    expect(form()).toBeNull();
    expect(getContactEmploymentById(cook)!.title).toBe("Chair");
  });

  it("stores what the form shows after two such saves, the second with Link again", async () => {
    const { contactId } = await openForm("Edit");
    lose = async () => { throw new TypeError("fetch failed"); };
    await press("Save changes");
    await press("Close");
    await press("Link again: Acme");
    await press("Save changes");
    await press("Close");
    lose = undefined;
    await press("Edit");
    await type("#employment-row-1-title", "Chef");
    await press("Save changes");
    expect(jobs(contactId).map((job) => job.split(", ")[1])).toEqual(["Chef", "Baker"]);
  });

  it("knows what is unchanged again once the contact was read after such a save", async () => {
    const { contactId, cook } = await openForm("Edit");
    lose = async () => { throw new TypeError("fetch failed"); };
    await press("Save changes");
    lose = undefined;
    await press("Close");
    await show(contactId);
    updateContactEmployment(cook, { title: "Chef" });
    await press("Edit");
    await type("#employment-row-0-title", "Baker");
    await press("Save changes");
    expect(jobs(contactId).map((job) => job.split(", ")[1])).toEqual(["Chef", "Baker"]);
  });

  it("does nothing while the contact is read or saved, and keeps what a save in the background stores", async () => {
    const [contactId, first, second] = [ida(), acme(), createOrg({ name: "Birch" }).id];
    for (const orgId of [first, second]) {
      addJob(contactId, orgId);
      await reject(contactId, orgId);
    }
    await show(contactId);
    const labels = ["Link again: Acme", "Link again: Birch"];
    const isOff = () => labels.map((label) => button(label).getAttribute("aria-disabled"));
    const [reading, saving] = [gate(), gate()];
    answer = async () => {
      await reading.wait;
      return GET(new NextRequest(`http://localhost/api/contacts/${contactId}?rejectedCompanies=true`), { params: Promise.resolve({ id: contactId }) });
    };
    await press("Link again: Birch");
    expect(isOff()).toEqual(["true", "true"]);
    await press("Link again: Acme");
    await reading.open();
    expect(isOff()).toEqual(["false", "false"]);
    expect(form()!.textContent).toContain("Birch was rejected");
    answer = undefined;

    hold = saving.wait;
    await press("Save changes");
    await press("Close");
    expect(isOff()).toEqual(["true", "true"]);
    await press("Link again: Acme");
    expect(form()).toBeNull();
    await saving.open();
    expect(isOff()).toEqual(["false", "false"]);
    await press("Link again: Acme");
    await press("Save changes");
    expect(jobs(contactId)).toEqual(["Acme", "Birch"].map((name) => `${name}, CEO, ${START}, , true, shared`));
  });

  it("no longer says that the company was rejected once it is linked, when another field keeps the form open", async () => {
    const [contactId, orgId] = [ida(), acme()];
    addJob(contactId, orgId);
    await reject(contactId, orgId);
    await show(contactId);
    await press("Link again: Acme");
    await type("#headline", "Engineer");
    await press("Save changes");
    expect(form()!.textContent).toContain("Not saved: headline.");
    expect(form()!.textContent).not.toContain(NOTE);
    expect([...form()!.querySelectorAll('input[role="combobox"]')].map((one) => (one as HTMLInputElement).value)).toEqual(["Acme"]);
    expect(jobs(contactId)).toEqual([`Acme, CEO, ${START}, , true, shared`]);
  });

  it("shows the day in the time zone of the person", () => {
    const saved = process.env.TZ;
    try {
      const day = (zone: string) => { process.env.TZ = zone; return formatDay(Date.UTC(2026, 11, 29, 23, 30) / 1000); };
      expect(["Asia/Ho_Chi_Minh", "America/New_York"].map(day)).toEqual(["30 Dec 2026", "29 Dec 2026"]);
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  });

  it.each([
    ["Signals can't be reached", async () => { throw new TypeError("fetch failed"); }, "Could not reach Signals."],
    ["the contact can't be read", async () => Response.json({}, { status: 404 }), "The contact could not be read."],
    ["Signals has a failure", async () => Response.json({}, { status: 502 }), "Could not reach Signals."],
  ])("opens no form when %s", async (_what, given, expected) => {
    const [contactId, orgId] = [ida(), acme()];
    await reject(contactId, orgId);
    await show(contactId);
    answer = given;
    await press("Link again: Acme");
    expect(form()).toBeNull();
    expect(says()).toContain(expected);
    answer = undefined;
    companyAnswer = async () => Response.json({}, { status: 500 });
    await press("Link again: Acme");
    expect(form()).toBeNull();
    expect(says()).toBe("Acme could not be read. Reload the page and try again.");
  });

  it("has no button for an archived contact", async () => {
    const [contactId, orgId] = [ida(), acme()];
    await reject(contactId, orgId);
    archiveContact(contactId, "test");
    await show(contactId);
    expect(card()!.textContent).toContain(REASON);
    expect(card()!.querySelectorAll("button")).toHaveLength(0);
  });
});

describe("a job in PUT /api/contacts/:id", () => {
  beforeEach(() => resetCoreTables());
  const byHand = { updatedVia: "manual" };

  it("only the form can say that it is unchanged, and an ID alone changes nothing", async () => {
    const [contactId, orgId] = [ida(), acme()];
    const id = addJob(contactId, orgId);
    db.update(contactEmployments).set({ updatedAt: START }).where(eq(contactEmployments.id, id)).run();
    const send = async (more: object, entry: object) => (await put(contactId, { ...more, employments: [entry] })).status;
    const job = () => getContactEmploymentById(id)!;
    expect(await send(byHand, { id, orgId, title: "Chair", isUnchanged: true })).toBe(200);
    for (const more of [byHand, {}]) expect(await send(more, { id })).toBe(200);
    expect([job().title, job().updatedAt]).toEqual(["CEO", START]);
    expect(await send(byHand, { id, orgId, title: "Chair", isUnchanged: "yes" })).toBe(200);
    expect(job().title).toBe("Chair");
    expect(await send({}, { id, orgId, title: "Cook", isUnchanged: true })).toBe(200);
    expect(job().title).toBe("Cook");
    expect(await send({}, { id: "gone", orgId, isUnchanged: true })).toBe(400);
    expect(await send(byHand, { id: "gone" })).toBe(200);
  });

  it("GET has the rejected companies only when they are asked for", async () => {
    const [contactId, orgId] = [ida(), acme()];
    await reject(contactId, orgId);
    const read = async (query: string) => (await GET(new NextRequest(`http://localhost/api/contacts/${contactId}${query}`), { params: Promise.resolve({ id: contactId }) })).json();
    expect(await read("")).not.toHaveProperty("rejectedCompanies");
    expect(await read("?rejectedCompanies=true")).toMatchObject({ id: contactId, rejectedCompanies: [{ orgId, reason: REASON }] });
  });

  it.each([
    { what: "a new job from the form", more: byHand, scope: "local_only", stored: "local_only" },
    { what: "a new job from a script", more: {}, scope: "local_only", stored: "shared" },
    { what: "a new job from the form", more: byHand, scope: "shared", stored: "shared" },
    { what: "another value", more: byHand, scope: "secret", stored: "shared" },
  ])("$what: $scope is stored as $stored", async ({ more, scope, stored }) => {
    const [contactId, orgId] = [ida(), acme()];
    expect((await put(contactId, { ...more, employments: [{ orgId, title: "CEO", scope }] })).status).toBe(200);
    expect(listContactEmployments(contactId).map((job) => job.scope)).toEqual([stored]);
  });

  it.each([["shared", "local_only"], ["local_only", "shared"]])("a new job is stored beside one that is like it (%s, then %s)", async (scope, sent) => {
    const [contactId, orgId] = [ida(), acme()];
    const job = { orgId, title: "CEO", startedAt: START, isCurrent: true };
    const id = addJob(contactId, orgId, { scope });
    expect((await put(contactId, { ...byHand, employments: [{ id, ...job }, { ...job, scope: sent }] })).status).toBe(200);
    expect(listContactEmployments(contactId).map((one) => one.scope).sort()).toEqual(["local_only", "shared"]);
    expect(listContactEmployments(contactId).find((one) => one.id === id)!.scope).toBe(scope);
  });

  it.each([
    { what: "its end", sent: { isCurrent: false, endedAt: START + 9 } }, { what: "that it is no longer current", sent: { isCurrent: false, endedAt: null } },
    { what: "that it is current again", sent: { isCurrent: true, endedAt: null } },
  ])("a stored job that is sent with its ID gets $what, and no second one is stored", async ({ sent }) => {
    const [contactId, orgId] = [ida(), acme()];
    const id = addJob(contactId, orgId, { isCurrent: !sent.isCurrent, endedAt: sent.isCurrent ? START : null });
    for (const more of [byHand, {}]) {
      expect((await put(contactId, { ...more, employments: [{ id, orgId, title: "CEO", startedAt: START, ...sent }] })).status).toBe(200);
      expect(listContactEmployments(contactId)).toMatchObject([{ id, title: "CEO", startedAt: START, ...sent }]);
    }
  });

  it.each([
    { what: "from the form is stored beside it", more: byHand, stored: [true, false] },
    { what: "from a script is that job", more: {}, stored: [true] },
  ])("a new job that differs from a stored one only in its state $what", async ({ more, stored }) => {
    const [contactId, orgId] = [ida(), acme()];
    const job = { orgId, title: "CEO", startedAt: START };
    const id = addJob(contactId, orgId);
    expect((await put(contactId, { ...more, employments: [{ id, ...job, isCurrent: true }, { ...job, isCurrent: false }] })).status).toBe(200);
    expect(listContactEmployments(contactId).map((one) => one.isCurrent)).toEqual(stored);
  });

  it.each([
    ["shared", undefined], ["local_only", undefined], ["shared", "local_only"], ["local_only", "shared"],
  ] as const)("a stored job that is %s stays so when %s is sent", async (scope, sent) => {
    const [contactId, orgId] = [ida(), acme()];
    const id = addJob(contactId, orgId, { scope });
    for (const more of [byHand, {}]) {
      expect((await put(contactId, { ...more, employments: [{ id, orgId, title: "Chair", scope: sent }] })).status).toBe(200);
      expect(listContactEmployments(contactId).map((job) => [job.id, job.title, job.scope])).toEqual([[id, "Chair", scope]]);
    }
  });
});
