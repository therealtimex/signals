import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PATCH as patchChannel } from "@/app/api/contacts/[id]/channels/[channelId]/route";
import { GET as getChannels, POST as postChannel } from "@/app/api/contacts/[id]/channels/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { db, sqlite } from "@/lib/db/client";
import { createContactChannel, deleteContactChannel, listContactChannels, updateContactChannel } from "@/lib/db/queries/contact-channels";
import { createContactEmployment, deleteContactEmployment, listContactEmployments, updateContactEmployment } from "@/lib/db/queries/contact-employments";
import { updateContactWithProfile } from "@/lib/db/queries/contact-profile-writes";
import { createContact, getContactById, listContacts, updateContact } from "@/lib/db/queries/contacts";
import { addOrgDomainAlias, ensureOrgByName, getOrgById, updateOrg } from "@/lib/db/queries/orgs";
import { contactChannels, contactEmployments, orgs, platformAccounts } from "@/lib/db/schema";
import { mergeOrgs } from "@/lib/orgs/dedupe/merge";
import { syncHimalayaMailScan } from "@/lib/platforms/gmail/himalaya-mail-scan";
import { importLinkedInCsv } from "@/lib/platforms/linkedin/csv-import";
import { googleWays, resetGoogleTables, type GoogleCard } from "@/test/google-cards";

const google = vi.hoisted(() => ({ people: [] as unknown[], hasFailedPage: false, others: 0 }));
vi.mock("@/lib/platforms/gmail/client", () => ({
  getGoogleContacts: vi.fn(async (_account: string, { pageToken }: { pageToken?: string }) => {
    if (google.others > 0) {
      const page = Number(pageToken ?? 0);
      const others = Array.from({ length: 100 }, (_, at) => ({ resourceName: `people/${page}-${at}`, names: [{ givenName: `Person${page}x${at}`, familyName: "Fields" }] }));
      const connections = page === 0 ? [...google.people, ...others.slice(google.people.length)] : others;
      return { connections, nextPageToken: page + 1 < google.others ? String(page + 1) : undefined };
    }
    if (pageToken) throw new Error("no answer");
    return { connections: google.people, nextPageToken: google.hasFailedPage ? "2" : undefined };
  }),
}));

const mailbox = vi.hoisted(() => ({ received: [] as unknown[] }));
vi.mock("@/lib/mail/himalaya", async (original) => ({
  ...(await original<typeof import("@/lib/mail/himalaya")>()),
  listHimalayaEnvelopes: vi.fn(async (_alias: string, folder: string) => ({ envelopes: folder === "INBOX" ? mailbox.received : [], page: 1, pageSize: 50, hasMore: false })),
}));
/** The mail scan finds a message from Ida at this address, twice. */
async function scanMail(addr: string): Promise<void> {
  db.insert(platformAccounts).values({ id: "mail-account", platform: "gmail", displayName: "me@example.org", authType: "himalaya", metadata: JSON.stringify({ himalayaAlias: "me" }) }).onConflictDoNothing().run();
  mailbox.received = [{ from: { name: "Ida Reed", addr }, date: new Date().toISOString() }];
  for (let round = 1; round <= 2; round++) expect((await syncHimalayaMailScan("mail-account", { mode: "full" })).errors).toEqual([]);
}

type Bring = (...cards: GoogleCard[]) => Promise<unknown>;
const linkedIn: Bring = async (...cards) =>
  importLinkedInCsv(cards.map(({ given = "", family = "", company = "", title = "", emails = [] }) => ({
    firstName: given, lastName: family, url: `https://www.linkedin.com/in/${given}-${family}`.toLowerCase(), email: emails[0] ?? "", company, position: title, connectedOn: "",
  })));
const ways = googleWays(google);
const sync = ways.at(-1)!.bring;
const WAYS: { way: string; bring: Bring; hasPhone: boolean }[] = [
  { way: "LinkedIn file", bring: linkedIn, hasPhone: false },
  ...ways.map(({ way, bring }) => ({ way: `Google, ${way}`, bring, hasPhone: true })),
];

const [HOME, WORK, TYPED] = ["ida@example.com", "ida.work@example.com", "ida.typed@example.com"];
const card = (company?: string, title?: string, email = HOME, id = `ida-${company}`): GoogleCard => ({ given: "Ida", family: "Reed", emails: [email], company, title, id });
const A = card("Alder", "CEO");
const B = card("Birch", "CTO");
const C = card("Cedar", "Advisor");
const ida = () => {
  const { data } = listContacts({});
  expect(data).toHaveLength(1);
  return data[0]!.id;
};
const rows = () => listContactEmployments(ida());
const jobs = () => rows().map((job) => `${getOrgById(job.orgId)!.name}, ${job.title}${job.isCurrent ? " *" : ""}`).sort();
const current = () => rows().find((job) => job.isCurrent)!;
const mail = () => getContactById(ida())!.email;
/** Rows as an earlier version left them: without a note, and changed since they were created when `isChanged`. */
function asBefore(isChanged: boolean): void {
  for (const table of [contactEmployments, contactChannels]) db.update(table).set({ metadata: "{}", createdAt: 1000, ...(isChanged ? {} : { updatedAt: 1000 }) }).run();
}
/** A job without a title at the current company, as a mail scan of an earlier version added it. It is newer, so the contact shows it. */
function addJobOfEarlierScan(): void {
  db.update(contactEmployments).set({ createdAt: 1000 }).run();
  createContactEmployment({ contactId: ida(), orgId: current().orgId, title: null, isCurrent: true, source: "email_domain" });
  expect(getContactById(ida())!.title).toBeNull();
}
const storeWithPage = (title: string) =>
  invokeAgentTool("enrich_contact", { contactId: ida(), title, fieldSources: { title: { evidenceUrl: "https://example.com/team" } } });

beforeEach(() => {
  resetGoogleTables();
  google.hasFailedPage = false;
  google.others = 0;
});

describe.each(WAYS)("$way: what was decided here stays", ({ bring, hasPhone }) => {
  it.each<[string, () => unknown, string | null]>([
    ["typed", () => updateContactWithProfile(ida(), { title: "Chair" }, "api:update_contact"), "Chair"],
    ["typed at the company", () => updateContactEmployment(current().id, { title: "Chair" }), "Chair"],
    ["cleared", () => updateContact(ida(), { title: "" }), null],
    ["typed again with the text it had", () => updateContact(ida(), { title: "CEO" }), "CEO"],
    ["cleared, then stored by an agent with a page", async () => { updateContact(ida(), { title: "" }); await storeWithPage("CEO"); }, "CEO"],
  ])("a title that was %s", async (_how, decide, title) => {
    await bring(A);
    await decide();
    for (const next of ["CEO", "Partner", undefined, "CEO"]) await bring(card("Alder", next));
    await bring(card(undefined, "Partner"));
    expect(jobs()).toEqual([`Alder, ${title} *`]);
    // Also when the job is a former one: the card is about that job, and none is added beside it.
    await bring(B);
    for (let round = 1; round <= 2; round++) await bring(A, B);
    expect(jobs()).toEqual([`Alder, ${title}`, "Birch, CTO *"]);
  });

  it("what the import brought and a page shows", async () => {
    await bring(A);
    await bring(B);
    const page = { isCurrent: true, evidenceUrl: "https://example.com/team" };
    await invokeAgentTool("enrich_contact", {
      contactId: ida(), employmentObservations: [{ orgName: "Birch", title: "CTO", ...page }], observedEmails: [{ address: HOME, evidenceText: HOME, evidenceUrl: page.evidenceUrl }],
    });
    for (const next of [card("Birch", "Partner"), card(undefined, "Partner"), A]) await bring({ ...next, emails: [WORK, HOME] });
    expect([jobs(), mail()]).toEqual([["Alder, CEO", "Birch, CTO *"], HOME]);
    for (let round = 1; round <= 2; round++) await bring(card("Birch", "Partner"), C);
    expect(jobs()).toEqual(["Alder, CEO", "Birch, CTO", "Cedar, Advisor *"]);
  });

  it("a contact made here that has the same values as the card", async () => {
    createContact({ name: "Ida Reed", email: HOME, company: "Alder", title: "CEO" });
    updateContact(ida(), { company: "Birch", title: "CTO" });
    await bring(B);
    for (const next of [card("Birch", "Partner"), A, card("Alder", "Chair")]) await bring({ ...next, emails: [WORK, HOME] });
    expect([jobs(), mail()]).toEqual([["Alder, CEO", "Birch, CTO *"], HOME]);
  });

  it("a title that an earlier version changed after a rollback", async () => {
    await bring(A);
    db.update(contactEmployments).set({ title: "Chair" }).run();
    await bring(card("Alder", "Partner"));
    expect(jobs()).toEqual(["Alder, Chair *"]);
  });

  it("a title that an import brought follows it, and a job without one gets one", async () => {
    createContact({ name: "Ida Reed", email: HOME, company: "Alder" });
    for (const title of ["CEO", "Partner"]) {
      await bring(card("Alder", title));
      expect(jobs()).toEqual([`Alder, ${title} *`]);
    }
  });

  it.each<[string, () => unknown]>([
    ["typed", () => updateContact(ida(), { company: "Typed Co", title: "Host" })],
    ["linked by an agent", () => invokeAgentTool("link_contact_to_org", { contactId: ida(), orgId: ensureOrgByName("Typed Co", "test").id, title: "Host" })
      .then(() => updateContactEmployment(rows().find((job) => job.title === "CEO")!.id, { isCurrent: false }))],
  ])("a company that was %s, but one that is new to the contact takes over", async (_how, decide) => {
    await bring(A);
    await decide();
    for (let round = 1; round <= 3; round++) await bring(A);
    expect(jobs()).toEqual(["Alder, CEO", "Typed Co, Host *"]);
    await bring(A, B);
    expect(jobs()).toEqual(["Alder, CEO", "Birch, CTO *", "Typed Co, Host"]);
  });

  it("the company the import brought, once it was corrected, typed again or cleared", async () => {
    await bring(A);
    await bring(B);
    const { id, orgId } = current();
    updateContactEmployment(id, { orgId: ensureOrgByName("Elm", "test").id });
    await bring(A);
    expect(jobs()).toEqual(["Alder, CEO", "Elm, CTO *"]);
    updateContactEmployment(id, { orgId, isCurrent: false });
    await bring(A, B);
    await bring(C);
    await bring(B);
    updateContact(ida(), { company: "Birch" });
    await bring(A);
    expect(jobs()).toEqual(["Alder, CEO", "Birch, CTO *", "Cedar, Advisor"]);
    updateContact(ida(), { company: "" });
    await bring(A);
    expect(jobs()).toEqual(["Alder, CEO", "Birch, CTO", "Cedar, Advisor"]);
  });

  it("a company that was corrected in the job itself, also twice and back", async () => {
    await bring(A);
    await bring(B);
    const { id } = current();
    const correct = (company: string) => updateContact(ida(), {
      employments: rows().map((job) => ({
        id: job.id, title: job.title ?? undefined, isCurrent: job.isCurrent, ...(job.id === id ? { orgName: company } : { orgId: job.orgId }),
      })),
    });
    correct("Elm");
    for (const cards of [[B], [card("Birch", "Partner")], [card("Birch")], [A, B], [B, A], [A], [B]]) {
      await bring(...cards);
      expect(jobs()).toEqual(["Alder, CEO", "Elm, CTO *"]);
    }
    correct("Oak");
    for (const cards of [[B], [card("Elm", "CTO")]]) {
      await bring(...cards);
      expect(jobs()).toEqual(["Alder, CEO", "Oak, CTO *"]);
    }
    // A new company still takes over, and the corrected job doesn't come back with its old company.
    await bring(C);
    for (let round = 1; round <= 2; round++) await bring(B);
    expect(jobs()).toEqual(["Alder, CEO", "Cedar, Advisor *", "Oak, CTO"]);
    // Back at Birch, Elm and Oak were mistakes: a card that has one of them names a new company.
    updateContactEmployment(id, { orgId: ensureOrgByName("Birch", "test").id });
    await bring(B);
    expect(jobs()).toEqual(["Alder, CEO", "Birch, CTO *", "Cedar, Advisor"]);
    await bring(card("Oak", "CTO"));
    expect(jobs()).toEqual(["Alder, CEO", "Birch, CTO", "Cedar, Advisor", "Oak, CTO *"]);
  });

  it("a company that was corrected, then changed by mistake and back", async () => {
    await bring(B);
    const { id } = current();
    for (const company of ["Elm", "Oak", "Elm"]) updateContactEmployment(id, { orgId: ensureOrgByName(company, "test").id });
    await bring(B);
    expect(jobs()).toEqual(["Elm, CTO *"]);
    await bring(card("Oak", "Host"));
    expect(jobs()).toEqual(["Elm, CTO", "Oak, Host *"]);
  });

  it("a corrected company, also with another former job at the earlier one, unless the card has that job's title", async () => {
    await bring(A);
    createContactEmployment({ contactId: ida(), orgId: current().orgId, title: "Intern", isCurrent: false, source: "manual:link_contact_to_org" });
    updateContactEmployment(current().id, { orgId: ensureOrgByName("Elm", "test").id });
    for (const next of [A, card("Alder", "Partner"), card("Alder"), card("Alder", "Intern")]) {
      await bring(next);
      expect(jobs()).toEqual(["Alder, Intern", "Elm, CEO *"]);
    }
    await bring(C);
    await bring(card("Alder", "Intern"));
    expect(jobs()).toEqual(["Alder, Intern *", "Cedar, Advisor", "Elm, CEO"]);
  });

  it("nothing on a corrected job, when the contact has a current one at the earlier company", async () => {
    await bring(A);
    updateContactEmployment(current().id, { orgId: ensureOrgByName("Elm", "test").id });
    createContactEmployment({ contactId: ida(), orgId: ensureOrgByName("Alder").id, title: null, source: "manual:link_contact_to_org" });
    await bring(card("Alder", "Partner"));
    expect(jobs()).toEqual(["Alder, Partner *", "Elm, CEO *"]);
  });

  it("a former job from an import whose title was typed", async () => {
    await bring(A, B);
    updateContactEmployment(rows().find((job) => !job.isCurrent)!.id, { title: "Chair" });
    for (let round = 1; round <= 2; round++) await bring(A, B);
    expect(jobs()).toEqual(["Alder, Chair", "Birch, CTO *"]);
  });

  it.each<[string, { title: string | null; isCurrent: boolean }]>([
    ["former one with the title of the card", { title: "Partner", isCurrent: false }],
    ["current one without a title", { title: null, isCurrent: true }],
  ])("nothing about the shared job, when a private %s is there", async (_what, job) => {
    await bring(A);
    const { id, orgId } = current();
    createContactEmployment({ contactId: ida(), orgId, scope: "local_only", source: "manual:link_contact_to_org", ...job });
    await bring(card("Alder", "Partner"));
    expect(rows().map(({ id: at, title }) => [at === id, title]).sort()).toEqual([[false, job.title], [true, "Partner"]]);
  });

  it("a job whose company alone was corrected: the title follows the cards of the new company only", async () => {
    await bring(B);
    const { id, orgId } = current();
    asBefore(false);
    updateContactEmployment(id, { orgId: ensureOrgByName("Elm", "test").id });
    for (const next of [B, card("Birch", "Partner"), card(undefined, "Partner")]) await bring(next);
    expect(jobs()).toEqual(["Elm, CTO *"]);
    for (const next of [card("Elm", "CTO"), B]) await bring(next);
    expect(jobs()).toEqual(["Elm, CTO *"]);
    updateContactEmployment(id, { orgId });
    for (const next of [B, card("Birch", "Partner")]) await bring(next);
    expect(jobs()).toEqual(["Birch, Partner *"]);
  });

  it.each<[string, () => unknown]>([
    ["was entered as one", () => createContactEmployment({ contactId: ida(), orgId: ensureOrgByName("Alder").id, title: "Intern", isCurrent: false, source: "manual:link_contact_to_org" })],
    ["is private", () => createContactEmployment({ contactId: ida(), orgId: ensureOrgByName("Alder").id, title: "Intern", isCurrent: false, scope: "local_only", source: "manual:link_contact_to_org" })],
    ["an agent saw on a page", () => invokeAgentTool("enrich_contact", {
      contactId: ida(), employmentObservations: [{ orgName: "Alder", title: "Intern", isCurrent: false, endedAt: 1_500_000_000, evidenceUrl: "https://example.com/ida" }],
    })],
    ["was the current one until somebody ended it", () => {
      const { id } = createContactEmployment({ contactId: ida(), orgId: ensureOrgByName("Alder").id, title: "Intern", source: "manual:link_contact_to_org" });
      updateContactEmployment(id, { isCurrent: false, endedAt: 1_500_000_000 });
    }],
  ])("a former job at the same company that %s doesn't hold the import back", async (how, enter) => {
    await bring(A);
    await enter();
    for (const title of ["Partner", "Chair"]) await bring(card("Alder", title));
    expect(jobs()).toEqual(["Alder, Chair *", "Alder, Intern"]);
    resetGoogleTables();
    await bring(card("Alder", "Intern"));
    await bring(B);
    deleteContactEmployment(rows().find((job) => !job.isCurrent)!.id);
    await enter();
    for (let round = 1; round <= 2; round++) await bring(A);
    expect(jobs()).toEqual(["is private", "was the current one until somebody ended it"].includes(how) ? ["Alder, Intern", "Birch, CTO *"] : ["Alder, CEO *", "Alder, Intern", "Birch, CTO"]);
  });

  it("a mail scan decides nothing", async () => {
    const at = (one: GoogleCard) => ({ ...one, emails: ["ida@birch.example"] });
    await bring(at(A));
    await bring(at(card("Birch")));
    // The scan sees an address of the current company, and one of another.
    addOrgDomainAlias(current().orgId, "birch.example");
    await scanMail("ida@birch.example");
    createContactChannel({ contactId: ida(), channelType: "email", value: "ida@fir.example", source: "test" });
    await scanMail("ida@fir.example");
    expect(jobs()).toEqual(["Alder, CEO", "Birch, null *"]);
    // As an earlier scan added one there.
    createContactEmployment({ contactId: ida(), orgId: ensureOrgByName("Fir").id, title: null, isCurrent: true, source: "email_domain" });
    await bring(at(A));
    expect(jobs().filter((job) => job.endsWith("*"))).toEqual(["Alder, CEO *"]);
    // As an earlier version left the job of the scan.
    db.update(contactEmployments).set({ isCurrent: true, metadata: "{}", createdAt: 1000 }).where(eq(contactEmployments.source, "email_domain")).run();
    await bring(at(B));
    expect(jobs().filter((job) => job.endsWith("*"))).toEqual(["Birch, CTO *"]);
    // Somebody here said so: now it stays.
    updateContactEmployment(rows().find((job) => job.source === "email_domain")!.id, { isCurrent: true });
    await bring(at(A));
    expect(jobs().filter((job) => job.endsWith("*"))).toHaveLength(2);
  });

  it.each([
    ["the current company", "birch.example", true, undefined], ["the current company", "birch.example", true, "Chair"],
    ["a company with the same name", "birch.example", false, undefined], ["a company with the same name", "birch.example", false, "Chair"],
    ["another company", "fir.example", false, undefined], ["another company", "fir.example", false, "Chair"],
  ])("the title stays shown when a mail scan sees an address of %s (%s, a domain of the job's company: %s, typed: %s)", async (_what, domain, isLinked, typed) => {
    const at = (one: GoogleCard) => ({ ...one, emails: [`ida@${domain}`] });
    await bring(at(B));
    if (typed) updateContact(ida(), { title: typed });
    if (isLinked) addOrgDomainAlias(current().orgId, domain);
    const companies = db.select().from(orgs).all().length;
    for (const [next, title] of [[B, typed ?? "CTO"], [card("Birch", "Partner"), typed ?? "Partner"]] as const) {
      await scanMail(`ida@${domain}`);
      await bring(at(next));
      expect([jobs(), getContactById(ida())!.title]).toEqual([[`Birch, ${title} *`], title]);
      expect(await invokeAgentTool("get_contact", { contactId: ida() })).toMatchObject({ title });
      expect(db.select().from(orgs).all()).toHaveLength(companies);
    }
  });

  it.each<[string, { isCurrent: boolean; scope?: "local_only" } | undefined, string[], "local_only"?]>([
    ["no job", undefined, ["Birch, null *"]],
    ["a former job", { isCurrent: false }, ["Birch, null *", "Fir, Host"]],
    ["only a private current job", { isCurrent: true, scope: "local_only" }, ["Birch, null *", "Fir, Host *"]],
    ["only a current job at a private company", { isCurrent: true }, ["Birch, null *", "Fir, Host *"], "local_only"],
  ])("a mail scan gives a company to a contact with %s", async (_what, job, after, scope) => {
    await bring(card(undefined, undefined, "ida@birch.example"));
    if (job) createContactEmployment({ contactId: ida(), orgId: ensureOrgByName("Fir").id, title: "Host", source: "manual:link_contact_to_org", ...job });
    if (scope) db.update(orgs).set({ scope }).run();
    await scanMail("ida@birch.example");
    expect(jobs()).toEqual(after);
  });

  it("a typed title, also beside a job without one from an earlier mail scan at the same company", async () => {
    await bring(B);
    updateContact(ida(), { title: "Chair" });
    addJobOfEarlierScan();
    for (const next of [B, card("Birch", "Partner"), card("Birch"), card(undefined, "Partner"), B]) await bring(next);
    expect(jobs()).toEqual(["Birch, Chair *", "Birch, null *"]);
  });

  it("both titles, when a job was typed beside the import's own at the same company, whichever is shown", async () => {
    await bring(B);
    createContactEmployment({ contactId: ida(), orgId: current().orgId, title: "Chair", source: "manual:link_contact_to_org" });
    for (const [older, shown] of [["Chair", "CTO"], ["CTO", "Chair"]]) {
      for (const title of ["CTO", "Chair"]) db.update(contactEmployments).set({ createdAt: title === older ? 1000 : 2000 }).where(eq(contactEmployments.title, title)).run();
      expect(getContactById(ida())!.title).toBe(shown);
      for (const next of [card("Birch", "Partner"), B]) {
        await bring(next);
        expect(jobs()).toEqual(["Birch, CTO *", "Birch, Chair *"]);
      }
    }
  });

  it.each([false, true])("no job twice, when an earlier mail scan added one without a title at the same company (contact from an earlier version: %s)", async (isBefore) => {
    await bring(B);
    if (isBefore) asBefore(true);
    addJobOfEarlierScan();
    if (isBefore) {
      await bring(card("Birch", "Partner"));
      await bring(card(undefined, "Partner"));
    }
    await bring(B);
    expect(jobs()).toEqual(["Birch, CTO *", "Birch, null *"]);
    // The title follows the source that brought it.
    for (const next of [card("Birch", "Partner"), card(undefined, "Chair")]) {
      await bring(next);
      expect(jobs()).toEqual([`Birch, ${next.title} *`, "Birch, null *"]);
    }
    await bring(A);
    expect(jobs()).toEqual(["Alder, CEO *", "Birch, Chair", "Birch, null"]);
  });

  it("a former job, when the current one at its company gets its first title", async () => {
    await bring(A);
    await bring(B);
    createContactEmployment({ contactId: ida(), orgId: ensureOrgByName("Alder").id, title: null, isCurrent: true, source: "email_domain" });
    await bring(card("Alder", "Partner"));
    expect(jobs()).toEqual(["Alder, CEO", "Alder, Partner *", "Birch, CTO *"]);
  });

  it.each([[false, "CTO"], [true, null]])("a job without a title from an import of an earlier version, changed since: %s", async (isChanged, title) => {
    await bring(card("Birch"));
    asBefore(isChanged);
    for (let round = 1; round <= 2; round++) await bring(B);
    expect(jobs()).toEqual([`Birch, ${title} *`]);
  });

  const rename = (from: string, to: string) => updateOrg(ensureOrgByName(from, "test").id, { name: to }, { source: "manual", tag: "test" });
  const companies = () => db.select({ name: orgs.name }).from(orgs).all().map(({ name }) => name).sort();

  it.each([false, true])("a company that was renamed, and the title typed there (contact from an earlier version: %s)", async (isBefore) => {
    await bring(A);
    if (isBefore) {
      asBefore(false);
      await bring(A);
    }
    updateContactEmployment(current().id, { title: "Boss" });
    rename("Alder", "Elm");
    for (const next of [A, A, card("Elm", "CEO"), card("Alder", "Partner")]) await bring(next);
    expect([jobs(), companies()]).toEqual([["Elm, Boss *"], ["Elm"]]);
    // Also as a former job, and after a second new name.
    await bring(B);
    rename("Elm", "Fir");
    for (let round = 1; round <= 2; round++) await bring(A, B);
    expect([jobs(), companies()]).toEqual([["Birch, CTO *", "Fir, Boss"], ["Birch", "Fir"]]);
  });

  it("a renamed company that became part of another one, or from which the job was corrected", async () => {
    await bring(A);
    rename("Alder", "Elm");
    mergeOrgs({ primaryOrgId: ensureOrgByName("Fir", "test").id, secondaryOrgIds: [current().orgId] });
    await bring(A);
    expect(jobs()).toEqual(["Fir, CEO *"]);
    updateContactEmployment(current().id, { orgId: ensureOrgByName("Oak", "test").id });
    for (let round = 1; round <= 2; round++) await bring(A);
    expect([jobs(), companies()]).toEqual([["Oak, CEO *"], ["Elm", "Fir", "Oak"]]);
    // A name that a card had only after the correction counts, too.
    await bring(card("Fir", "CEO"));
    rename("Fir", "Ash");
    await bring(card("Fir", "CEO"));
    expect([jobs(), companies()]).toEqual([["Oak, CEO *"], ["Ash", "Elm", "Oak"]]);
  });

  it("a renamed company on both of two contacts that become one", async () => {
    await bring(A);
    const imported = ida();
    rename("Alder", "Elm");
    const kept = createContact({ name: "Ida Reed", email: WORK, company: "Elm", title: "CEO" }).id;
    mergeContacts({ primaryContactId: kept, secondaryContactIds: [imported] });
    await bring(A);
    expect([jobs(), companies()]).toEqual([["Elm, CEO *"], ["Elm"]]);
  });

  const jobsOf = (name: string) => listContactEmployments(listContacts({}).data.find((one) => one.name === name)!.id)
    .map((job) => `${getOrgById(job.orgId)!.name}, ${job.title}${job.isCurrent ? " *" : ""}`).sort();
  const CARL: GoogleCard = { given: "Carl", family: "Moss", emails: ["carl@example.com"], company: "Alder", title: "CTO", id: "carl" };

  it.each([["Carl", [CARL, A]], ["Ida", [A, CARL]]])("a renamed company, and somebody new whose card has the earlier name: %s first", async (_first, cards) => {
    await bring(A);
    updateContactEmployment(current().id, { title: "Boss" });
    rename("Alder", "Elm");
    for (let round = 1; round <= 2; round++) await bring(...cards);
    expect([jobsOf("Ida Reed"), jobsOf("Carl Moss"), companies()]).toEqual([["Elm, Boss *"], ["Alder, CTO *"], ["Alder", "Elm"]]);
  });

  it("a renamed company, and another one with the earlier name that was made here", async () => {
    await bring(A);
    rename("Alder", "Elm");
    ensureOrgByName("Alder", "test");
    for (let round = 1; round <= 2; round++) await bring(A);
    expect(jobs()).toEqual(["Elm, CEO *"]);
    // A name that no card had for the job goes by the companies as they are called now.
    await bring(card("Elm", "CEO"));
    expect(jobs()).toEqual(["Elm, CEO *"]);
  });

  it("two companies that swapped their names, when only the card of the former one comes", async () => {
    await bring(A);
    await bring(B);
    rename("Alder", "Oak");
    rename("Birch", "Alder");
    rename("Oak", "Birch");
    for (let round = 1; round <= 2; round++) await bring(A);
    expect(jobs()).toEqual(["Alder, CTO", "Birch, CEO *"]);
  });

  it.each([
    ["a private job", { isCurrent: true, startedAt: 3000, scope: "local_only" }, "Alder, Host *"],
    ["a second current job", { isCurrent: true, startedAt: 1000 }, "Alder, Host *"],
    ["a former job", { isCurrent: false }, "Alder, Host"],
  ] as const)("a renamed company, and %s at another one that has the earlier name now", async (_what, job, expected) => {
    await bring(A);
    updateContactEmployment(current().id, { startedAt: 2000 });
    rename("Alder", "Elm");
    createContactEmployment({ contactId: ida(), orgId: ensureOrgByName("Alder", "test").id, title: "Host", source: "test", ...job });
    for (let round = 1; round <= 2; round++) await bring(card("Alder", "Partner"));
    expect(jobs()).toEqual([expected, "Elm, Partner *"]);
  });

  it("a name that two former companies had means the one stored last, from then on for every job", async () => {
    await bring(A);
    const alder = current().id;
    rename("Alder", "Elm");
    await bring(B);
    createContactEmployment({ contactId: ida(), orgId: ensureOrgByName("Alder", "test").id, title: "Host", isCurrent: false, endedAt: 2000, source: "test" });
    for (let round = 1; round <= 2; round++) await bring(card("Alder", "Host"));
    expect(jobs()).toEqual(["Alder, Host", "Birch, CTO *", "Elm, CEO"]);
    updateContactEmployment(alder, { isCurrent: true });
    for (let round = 1; round <= 2; round++) await bring(card("Alder", "Host"));
    expect(jobs()).toEqual(["Alder, Host", "Birch, CTO *", "Elm, CEO *"]);
  });

  it("two companies that swapped their names", async () => {
    await bring(A, B);
    rename("Alder", "Oak");
    rename("Birch", "Alder");
    rename("Oak", "Birch");
    for (let round = 1; round <= 2; round++) await bring(A, B);
    expect(jobs()).toEqual(["Alder, CTO *", "Birch, CEO"]);
  });

  it("a renamed company that was deleted since: a card with the earlier name brings a new one", async () => {
    await bring(A);
    rename("Alder", "Elm");
    updateContactEmployment(current().id, { orgId: ensureOrgByName("Oak", "test").id });
    db.delete(orgs).where(eq(orgs.name, "Elm")).run();
    await bring(A);
    expect(jobs()).toEqual(["Alder, CEO *", "Oak, CEO"]);
  });

  it("a job that was entered at another company with the earlier name", async () => {
    await bring(A);
    rename("Alder", "Elm");
    updateContactEmployment(current().id, { isCurrent: false, endedAt: 2000 });
    createContactEmployment({ contactId: ida(), orgId: ensureOrgByName("Alder", "test").id, title: "CTO", isCurrent: true, source: "manual" });
    for (const next of [card("Alder", "CTO"), card("Alder", "CTO"), A]) await bring(next);
    expect(jobs()).toEqual(["Alder, CTO *", "Elm, CEO"]);
  });

  it.each(["CTO", "CEO"])("two contacts that become one, each with a job whose card said the same company name (%s)", async (title) => {
    await bring(A);
    const kept = ida();
    updateContactEmployment(current().id, title === "CEO" ? { title: "Boss" } : {});
    rename("Alder", "Elm");
    const other = { ...CARL, title };
    await bring(other);
    mergeContacts({ primaryContactId: kept, secondaryContactIds: [listContacts({}).data.find(({ id }) => id !== kept)!.id] });
    const before = jobs();
    expect(before).toEqual([`Alder, ${title}`, title === "CEO" ? "Elm, Boss *" : "Elm, CEO *"]);
    for (const next of [[A], [A, other], [other, A], [A]]) await bring(...next);
    expect(jobs()).toEqual(before);
  });

  it.each([true, false])("two companies that had the name one after the other: the current job stays (the later one is current: %s)", async (isLater) => {
    await bring(A);
    rename("Alder", "Elm");
    if (isLater) updateContactEmployment(current().id, { isCurrent: false, endedAt: 2000 });
    createContactEmployment({ contactId: ida(), orgId: ensureOrgByName("Alder", "test").id, title: "CEO", isCurrent: isLater, source: "manual" });
    await bring(A);
    rename("Alder", "Alder Ltd");
    for (let round = 1; round <= 3; round++) {
      await bring(A);
      expect([jobs(), companies()]).toEqual([isLater ? ["Alder Ltd, CEO *", "Elm, CEO"] : ["Alder Ltd, CEO", "Elm, CEO *"], ["Alder Ltd", "Elm"]]);
    }
  });

  it("which jobs count when another company has the earlier name", async () => {
    await bring(A);
    rename("Alder", "Elm");
    createContactEmployment({ contactId: ida(), orgId: ensureOrgByName("Alder", "test").id, title: "Host", isCurrent: false, scope: "local_only", source: "test" });
    await bring(card("Alder", "Chair"));
    expect(jobs()).toEqual(["Alder, Host", "Elm, Chair *"]);
  });

  it("a renamed company, and a former job at another one that has the name now, when the current job goes elsewhere", async () => {
    await bring(card("Cedar"));
    rename("Cedar", "Alder");
    createContactEmployment({ contactId: ida(), orgId: ensureOrgByName("Cedar", "test").id, title: "Host", isCurrent: false, source: "test" });
    const cards = [card("Cedar", "CTO"), B];
    await bring(...cards);
    const after = jobs();
    for (let round = 1; round <= 2; round++) {
      await bring(...cards);
      expect(jobs()).toEqual(after);
    }
    expect(after).toEqual(["Alder, CTO", "Birch, CTO *", "Cedar, Host"]);
  });

  it("a job that a card named, once it was corrected to the company that has the name now, stands for that one", async () => {
    await bring(A);
    rename("Alder", "Elm");
    updateContactEmployment(current().id, { orgId: ensureOrgByName("Alder", "test").id });
    createContactEmployment({ contactId: ida(), orgId: ensureOrgByName("Elm", "test").id, title: "Host", isCurrent: false, source: "test" });
    for (let round = 1; round <= 2; round++) await bring(card("Alder", "Chair"));
    expect(jobs()).toEqual(["Alder, Chair *", "Elm, Host"]);
  });

  it("two companies that swapped their names, and a former job that was entered at one of them", async () => {
    await bring(A);
    createContactEmployment({ contactId: ida(), orgId: ensureOrgByName("Birch", "test").id, title: "CTO", isCurrent: false, source: "manual" });
    rename("Alder", "Oak");
    rename("Birch", "Alder");
    rename("Oak", "Birch");
    for (let round = 1; round <= 2; round++) await bring(A);
    expect(jobs()).toEqual(["Alder, CTO", "Birch, CEO *"]);
  });

  it("a job that was corrected from the renamed company to the one that has the name now still gets the titles of the card", async () => {
    await bring(A);
    rename("Alder", "Elm");
    updateContactEmployment(current().id, { orgId: ensureOrgByName("Alder", "test").id });
    for (const title of ["CEO", "Chair"]) {
      await bring(card("Alder", title));
      expect(jobs()).toEqual([`Alder, ${title} *`]);
    }
  });

  it("which former jobs count for a card with only a title", async () => {
    await bring(A);
    createContactEmployment({ contactId: ida(), orgId: current().orgId, title: "CTO", isCurrent: false, scope: "local_only", source: "test" });
    await bring(card(undefined, "CTO"));
    expect(jobs()).toEqual(["Alder, CTO", "Alder, CTO *"]);
  });

  it("the current job and a former one with the title of the card, when that names no company", async () => {
    await bring(A);
    createContactEmployment({ contactId: ida(), orgId: current().orgId, title: "CTO", isCurrent: false, source: "test" });
    createContactEmployment({ contactId: ida(), orgId: ensureOrgByName("Cedar", "test").id, title: "Host", isCurrent: false, source: "test" });
    for (let round = 1; round <= 2; round++) await bring(card(undefined, "cto"));
    expect(jobs()).toEqual(["Alder, CEO *", "Alder, CTO", "Cedar, Host"]);
    // A title of a job elsewhere, and one that is new, are still taken over.
    for (const title of ["Host", "Partner"]) {
      await bring(card(undefined, title));
      expect(jobs()).toEqual([`Alder, ${title} *`, "Alder, CTO", "Cedar, Host"].sort());
    }
  });

  it("a job elsewhere, when a card has only a title and the title of the current job was typed", async () => {
    await bring(A);
    db.update(contactEmployments).set({ createdAt: 1000 }).run();
    createContactEmployment({ contactId: ida(), orgId: ensureOrgByName("Fir").id, title: "Host", source: "manual:link_contact_to_org" });
    await bring(card(undefined, "Partner"));
    expect(jobs()).toEqual(["Alder, CEO *", "Fir, Host *"]);
  });

  it.each(["Partner", "Host", null])("a private current job with the title %s, when a card has only a title: that one is for the shared job", async (title) => {
    await bring(A);
    const { id, orgId } = current();
    db.update(contactEmployments).set({ createdAt: 1000 }).run();
    createContactEmployment({ contactId: ida(), orgId, title, scope: "local_only", source: "email_domain" });
    await bring(card(undefined, "Partner"));
    expect(rows().map((job) => [job.id === id, job.title]).sort()).toEqual([[false, title], [true, "Partner"]]);
    // Without a shared current job it is for the private one.
    updateContactEmployment(id, { scope: "local_only" });
    deleteContactEmployment(rows().find((job) => job.id !== id)!.id);
    db.update(contactEmployments).set({ metadata: "{}", createdAt: 1000, updatedAt: 1000 }).run();
    await bring(card(undefined, "Chair"));
    expect(jobs()).toEqual(["Alder, Chair *"]);
  });

  it.each([[true, ["Alder, CEO", "Alder, Partner *", "Cedar, Advisor", "Elm, Intern"]], [false, ["Cedar, Advisor *", "Elm, Intern"]]])("a private job whose company was corrected, with a shared job at the earlier one: %s", async (hasShared, after) => {
    if (hasShared) await bring(A);
    await bring(C);
    const job = createContactEmployment({ contactId: ida(), orgId: ensureOrgByName("Alder").id, title: "Intern", isCurrent: false, scope: "local_only", source: "manual:link_contact_to_org" });
    updateContactEmployment(job.id, { orgId: ensureOrgByName("Elm", "test").id });
    await bring(card("Alder", "Partner"));
    expect(jobs()).toEqual(after);
  });

  it.each([[null, "CTO"], ["", ""]])("a job of a mail scan from an earlier version with the title %j gets one only if it never had one", async (title, expected) => {
    addOrgDomainAlias(ensureOrgByName("Birch", "test").id, "birch.example");
    await scanMail("ida@birch.example");
    db.update(contactEmployments).set({ title }).run();
    asBefore(true);
    for (const next of [undefined, "CTO"]) await bring({ ...card("Birch", next), emails: ["ida@birch.example"] });
    expect(jobs()).toEqual([`Birch, ${expected} *`]);
  });

  it("a company that a mail scan found, once it was corrected", async () => {
    addOrgDomainAlias(ensureOrgByName("Birch", "test").id, "birch.example");
    await scanMail("ida@birch.example");
    updateContactEmployment(current().id, { orgId: ensureOrgByName("Elm", "test").id });
    await scanMail("ida@birch.example");
    await bring({ ...B, emails: ["ida@birch.example"] });
    expect(jobs()).toEqual(["Elm, null *"]);
    updateContactEmployment(current().id, { isCurrent: false });
    await scanMail("ida@birch.example");
    expect(jobs()).toEqual(["Elm, null"]);
  });

  it("a company that a mail scan made the current one again: an import can replace it", async () => {
    const at = (one: GoogleCard) => ({ ...one, emails: ["ida@birch.example"] });
    await bring(at(A));
    await bring(at(card("Birch")));
    addOrgDomainAlias(current().orgId, "birch.example");
    updateContactEmployment(current().id, { isCurrent: false });
    await scanMail("ida@birch.example");
    expect(jobs()).toEqual(["Alder, CEO", "Birch, null *"]);
    await bring(at(A));
    expect(jobs()).toEqual(["Alder, CEO *", "Birch, null"]);
  });

  it("a company that a mail scan finds, when the earlier company of the job became a part of it", async () => {
    await bring(card("Birch", "CTO", "ida@birch.example"));
    const { id, orgId } = current();
    const elm = ensureOrgByName("Elm", "test").id;
    addOrgDomainAlias(elm, "birch.example");
    updateContactEmployment(id, { orgId: elm });
    mergeOrgs({ primaryOrgId: elm, secondaryOrgIds: [orgId] });
    updateContactEmployment(id, { isCurrent: false });
    await scanMail("ida@birch.example");
    expect(jobs()).toEqual(["Elm, CTO", "Elm, null *"]);
  });

  it.each(["shared", "local_only"] as const)("a company that was typed without a title, also when a mail scan sees it (%s)", async (scope) => {
    const at = (one: GoogleCard) => ({ ...one, emails: ["ida@birch.example"] });
    await bring(at(A));
    updateContact(ida(), { company: "Birch" });
    addOrgDomainAlias(current().orgId, "birch.example");
    updateContactEmployment(current().id, { scope });
    await scanMail("ida@birch.example");
    await bring(at(A));
    expect(jobs()).toEqual(["Alder, CEO", "Birch, null *"]);
  });

  describe("a private current job, which decides nothing about the shared ones", () => {
    /** The shared jobs after the cards, with a private one stored before the last of them and without it. */
    const both = async (cards: GoogleCard[], [company, scope]: [string, "job" | "company"], from: "typed" | "imported") => {
      const outcomes: string[][] = [];
      for (const isThere of [false, true]) {
        resetGoogleTables();
        for (const one of cards.slice(0, -1)) await bring(one);
        if (isThere) {
          const orgId = ensureOrgByName(company).id;
          createContactEmployment({
            contactId: ida(), orgId, title: "Host", isCurrent: true, scope: scope === "job" ? "local_only" : "shared",
            source: from === "typed" ? "manual:link_contact_to_org" : rows()[0]!.source,
          });
          if (scope === "company") db.update(orgs).set({ scope: "local_only" }).where(eq(orgs.id, orgId)).run();
        }
        await bring(cards.at(-1)!);
        const all = jobs();
        if (isThere) expect(all.filter((job) => job.startsWith(company))).toHaveLength(1);
        outcomes.push(all.filter((job) => !job.startsWith(company)));
      }
      return outcomes as [string[], string[]];
    };
    const PLACES = (["job", "company"] as const).flatMap((what) => (["typed", "imported"] as const).map((from) => [what, from] as const));

    it.each(PLACES)("a former job becomes current again (private %s, %s)", async (what, from) => {
      const [without, beside] = await both([A, B, A], ["Elm", what], from);
      expect(without).toEqual(["Alder, CEO *", "Birch, CTO"]);
      expect(beside).toEqual(without);
    });

    it.each(PLACES)("a new company becomes the current one (private %s, %s)", async (what, from) => {
      const [without, beside] = await both([A, B], ["Elm", what], from);
      expect(without).toEqual(["Alder, CEO", "Birch, CTO *"]);
      expect(beside).toEqual(without);
    });

    it.each(PLACES)("no former job becomes current when no shared one is (private %s, %s)", async (what, from) => {
      await bring(A);
      updateContactEmployment(rows()[0]!.id, { isCurrent: false });
      const orgId = ensureOrgByName("Elm").id;
      createContactEmployment({
        contactId: ida(), orgId, title: "Host", isCurrent: true, scope: what === "job" ? "local_only" : "shared",
        source: from === "typed" ? "manual:link_contact_to_org" : rows()[0]!.source,
      });
      if (what === "company") db.update(orgs).set({ scope: "local_only" }).where(eq(orgs.id, orgId)).run();
      await bring(A);
      expect(jobs()).toEqual(["Alder, CEO", "Elm, Host *"]);
    });

    it.each([
      ["a former job comes back, and it was made by hand", [A, B, A], "typed", ["Alder, CEO *", "Birch, CTO", "Elm, Host *"]],
      ["a former job comes back, and it is from the import", [A, B, A], "imported", ["Alder, CEO *", "Birch, CTO", "Elm, Host"]],
      ["there is a new company, and it was made by hand", [A, B], "typed", ["Alder, CEO", "Birch, CTO *", "Elm, Host"]],
    ] as const)("what becomes of it when %s", async (_when, cards, from, expected) => {
      for (const one of cards.slice(0, -1)) await bring(one);
      createContactEmployment({
        contactId: ida(), orgId: ensureOrgByName("Elm").id, title: "Host", isCurrent: true, scope: "local_only",
        source: from === "typed" ? "manual:link_contact_to_org" : rows()[0]!.source,
      });
      await bring(cards.at(-1)!);
      expect(jobs()).toEqual(expected);
    });
  });

  it("two current jobs, when only one is from the import", async () => {
    await bring(A);
    await bring(B);
    createContactEmployment({ contactId: ida(), orgId: ensureOrgByName("Fir").id, title: "Host", source: "manual:link_contact_to_org" });
    await bring(A);
    expect(jobs()).toEqual(["Alder, CEO", "Birch, CTO *", "Fir, Host *"]);
  });

  it("nothing about the company, when the import alone says it changed back and forth", async () => {
    for (const next of [A, B, A, B]) await bring(next);
    expect(jobs()).toEqual(["Alder, CEO", "Birch, CTO *"]);
  });

  it("an address and a number that were there and were made the main ones", async () => {
    const next = { ...A, emails: [WORK, HOME], phone: "+14155550111" };
    await bring({ ...A, phone: "+14155550100" });
    await bring(next);
    expect(mail()).toBe(WORK);
    for (const { id, value } of listContactChannels(ida())) if ([HOME, "+14155550100"].includes(value)) updateContactChannel(id, { isPrimary: true });
    for (let round = 1; round <= 2; round++) await bring(next);
    expect(getContactById(ida())).toMatchObject({ email: HOME, ...(hasPhone ? { phone: "+14155550100" } : {}) });
  });

  it.runIf(hasPhone)("the main number follows the card that brought it", async () => {
    for (const phone of ["+14155550100", "+14155550111"]) await bring({ ...A, phone });
    await bring(A);
    expect(getContactById(ida())!.phone).toBe("+14155550111");
  });

  it("an address, when a card with nothing else fits two contacts", async () => {
    await bring(A);
    const id = ida();
    createContact({ name: "Ida Reed", email: HOME });
    await bring({ ...card(undefined, undefined, WORK, "ida-Alder") }, card(undefined, undefined, HOME, ""));
    expect(getContactById(id)).toMatchObject({ company: "Alder", email: HOME });
  });

  it("the address and number that are shown, when none is marked as the main one", async () => {
    const channels = [["email", TYPED], ["email", WORK], ["phone", "+14155550199"], ["phone", "+14155550188"]].map(([channelType, value]) => ({ channelType: channelType!, value: value!, isPrimary: false }));
    createContact({ name: "Ida Reed", channels });
    await invokeAgentTool("upsert_contact_identity", { contactId: ida(), platform: "linkedin", platformUserId: "ida-reed", platformHandle: "ida-reed" });
    const { email, phone } = getContactById(ida())!;
    for (const first of [HOME, "ida.new@example.com", HOME]) {
      await bring({ ...A, emails: [first, TYPED], phone: "+14155550100" });
      expect(getContactById(ida())).toMatchObject({ email, phone, company: "Alder" });
    }
    expect(listContactChannels(ida()).filter((channel) => channel.isPrimary).map((channel) => channel.value).sort()).toEqual(hasPhone ? [phone, email] : [email]);
  });

  it("the address and number that are left, when those of the import were deleted", async () => {
    const next = { ...A, phone: "+14155550100" };
    await bring(next);
    for (const [channelType, value] of [["email", TYPED], ["phone", "+14155550199"]] as const) createContactChannel({ contactId: ida(), channelType, value, isPrimary: false, source: "api:contact_channels" });
    for (const { id, value } of listContactChannels(ida())) if ([HOME, next.phone].includes(value)) deleteContactChannel(id);
    for (let round = 1; round <= 2; round++) {
      await bring(next);
      expect(getContactById(ida())).toMatchObject({ email: TYPED, phone: "+14155550199" });
    }
    expect(listContactChannels(ida()).map((channel) => channel.value)).toContain(HOME);
  });

  it("an address of the import that is left follows that import only", async () => {
    const other = hasPhone ? linkedIn : sync;
    const next = { ...A, emails: [WORK, HOME] };
    await bring(A);
    await other(A);
    await bring(next);
    deleteContactChannel(listContactChannels(ida()).find((channel) => channel.value === WORK)!.id);
    await other(next);
    expect(mail()).toBe(HOME);
    await bring(next);
    expect(mail()).toBe(WORK);
  });

  it("the same answers for an agent, whatever else is stored", async () => {
    const answers = [];
    for (const isMore of [false, true]) {
      resetGoogleTables();
      createContact({ name: "Ida Reed", channels: [
        { channelType: "email", value: TYPED },
        ...(isMore ? [{ channelType: "email", value: "ida.more@example.com", isVerified: true, scope: "local_only" as const }, { channelType: "phone", value: "+14155550177", scope: "local_only" as const }] : []),
      ] });
      await invokeAgentTool("upsert_contact_identity", { contactId: ida(), platform: "linkedin", platformUserId: "ida-reed", platformHandle: "ida-reed" });
      await bring({ ...A, emails: [HOME, TYPED], phone: "+14155550100" });
      const { primaryEmail, primaryPhone, channelCount, channels } = (await invokeAgentTool("get_contact", { contactId: ida() })) as { primaryEmail: string; primaryPhone: string | null; channelCount: number; channels: { value: string }[] };
      answers.push({ primaryEmail, primaryPhone, channelCount, channels: channels.toSorted((a, b) => a.value.localeCompare(b.value)) });
    }
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[0]).toMatchObject({ primaryEmail: TYPED, primaryPhone: hasPhone ? "+14155550100" : null });
  });

  it("the main address and number; those on the card are added", async () => {
    await bring({ ...A, phone: "+14155550100" });
    updateContact(ida(), { email: TYPED, phone: "+14155550199" });
    for (const email of [HOME, WORK]) {
      await bring({ ...card("Alder", "CEO", email, "ida-Alder"), emails: [email, HOME], phone: "+14155550100" });
      expect(getContactById(ida())).toMatchObject({ email: TYPED, phone: "+14155550199" });
    }
    const values = listContactChannels(ida()).map((channel) => channel.value).sort();
    expect(values).toEqual([...(hasPhone ? ["+14155550100"] : []), "+14155550199", HOME, TYPED, WORK].sort());
  });

  it("the main address follows the card that brought it, and stays when the card has none", async () => {
    await bring(A);
    await bring({ ...card("Alder", "CEO", WORK, "ida-Alder"), emails: [WORK, HOME] });
    expect(mail()).toBe(WORK);
    await bring({ ...A, emails: hasPhone ? [HOME, WORK] : [] });
    expect(mail()).toBe(hasPhone ? HOME : WORK);
    // Changed in place, it is typed.
    await bring({ ...A, emails: [WORK, HOME] });
    updateContactChannel(listContactChannels(ida()).find((channel) => channel.isPrimary)!.id, { value: TYPED });
    await bring(A);
    expect(mail()).toBe(TYPED);
  });

  it.each([false, true])("a contact from an earlier version, changed since its import: %s", async (isChanged) => {
    await bring(A);
    asBefore(isChanged);
    await bring({ ...card("Alder", "Partner"), emails: [WORK, HOME] });
    const isFollowed = !isChanged;
    expect([jobs(), mail()]).toEqual(isFollowed ? [["Alder, Partner *"], WORK] : [["Alder, CEO *"], HOME]);
    // The same value again: from then on it follows.
    asBefore(true);
    const title = isFollowed ? "Partner" : "CEO";
    await bring({ ...card("Alder", title), emails: [mail()!, HOME] });
    await bring({ ...card("Alder", "Chair"), emails: [isFollowed ? HOME : WORK, HOME] });
    expect([jobs(), mail()]).toEqual([["Alder, Chair *"], isFollowed ? HOME : WORK]);
    await bring(B);
    asBefore(true);
    await bring(card("Alder", "Chair"));
    expect(current().title).toBe("CTO");
    await bring(B);
    await bring(card("Alder", "Chair"));
    expect(current().title).toBe("Chair");
  });

  it("the cards of one person in any order, three times", async () => {
    const cards = [A, { ...B, emails: [WORK, HOME] }];
    await bring(...cards);
    const before = [jobs(), mail(), rows()];
    expect(before[0]).toEqual(["Alder, CEO", "Birch, CTO *"]);
    for (const order of [cards, cards.toReversed(), cards]) {
      await bring(...order);
      expect([jobs(), mail(), rows()]).toEqual(before);
    }
  });
});

describe("a LinkedIn file with a row that can't be placed", () => {
  const line = (company: string, position: string, account = "ida-reed", email = HOME, firstName = "Ida") =>
    ({ firstName, lastName: "Reed", url: account && `https://www.linkedin.com/in/${account}`, email, company, position, connectedOn: "" });

  it.each<[string, () => void, ReturnType<typeof line>, object, string?]>([
    ["fits two contacts", () => void createContact({ name: "Ida Reed", email: HOME }), line("Birch", "CTO", ""), { updated: 1, skipped: 1, errors: [] }],
    ["has only an address and fits two", () => void createContact({ name: "Ida Reed", email: HOME }), line("", "", ""), { updated: 1, skipped: 1, errors: [] }, "Alder"],
    ["has only a position and fits two", () => void createContact({ name: "Ida Reed", email: HOME }), line("", "CTO", ""), { updated: 1, skipped: 1, errors: [] }],
    ["fails before it is clear whose it is", () => void sqlite.exec(`CREATE TEMP TRIGGER no_mail BEFORE INSERT ON contacts BEGIN SELECT RAISE(ABORT, 'no room'); END`),
      line("Fir", "Host", "eva-reed", WORK, "Eva"), { updated: 1, skipped: 0, errors: [expect.stringContaining("Eva Reed: no room")] }],
    ["fails", () => void sqlite.exec(`CREATE TEMP TRIGGER no_mail BEFORE INSERT ON contact_channels WHEN NEW.value = '${WORK}' BEGIN SELECT RAISE(ABORT, 'no room'); END`),
      line("Birch", "CTO", "ida-reed", WORK), { updated: 1, skipped: 0, errors: [expect.stringContaining("Ida Reed: no room")] }],
  ])("keeps the main address when it %s, and the current company if the row has one", async (_what, prepare, row, result, company = "Birch") => {
    importLinkedInCsv([line("Alder", "CEO"), line("Birch", "CTO")]);
    const id = ida();
    prepare();
    try {
      expect(importLinkedInCsv([line("Alder", "CEO", "ida-reed", TYPED), row])).toMatchObject(result);
    } finally {
      sqlite.exec("DROP TRIGGER IF EXISTS no_mail");
    }
    expect(getContactById(id)).toMatchObject({ company, email: HOME });
  });
});

describe.each(ways)("a LinkedIn file and Google, $way, in turn", ({ bring }) => {
  it.each([["LinkedIn first", [linkedIn, bring]], ["Google first", [bring, linkedIn]]] as const)("%s: no job twice, the same company and main address", async (_order, [first, second]) => {
    const [mine, theirs] = [A, { ...B, emails: [WORK, HOME] }];
    await first(mine);
    await second(B);
    await second(theirs);
    const before = [jobs(), mail(), rows()];
    expect(before.slice(0, 2)).toEqual([["Alder, CEO", "Birch, CTO *"], HOME]);
    for (let round = 1; round <= 3; round++) {
      await first(mine);
      await second(theirs);
      expect([jobs(), mail(), rows()]).toEqual(before);
    }
  });

  it.each([false, true])("a title is updated by the source that brought it (contact from an earlier version: %s)", async (isBefore) => {
    await linkedIn(A);
    if (isBefore) asBefore(false);
    for (const title of ["CEO", "Partner"]) await bring(card("Alder", title));
    await bring(card(undefined, "Partner"));
    expect(jobs()).toEqual(["Alder, CEO *"]);
    await linkedIn(card("Alder", "Chair"));
    expect(jobs()).toEqual(["Alder, Chair *"]);
  });

  it("a title that isn't taken over is no job of its own later, whichever is first", async () => {
    for (const [first, second] of [[linkedIn, bring], [bring, linkedIn]] as const) {
      resetGoogleTables();
      await first(C);
      await second(card("Cedar", "CEO"));
      await first(B);
      for (let round = 1; round <= 2; round++) await second(card("Cedar", "CEO"));
      expect(jobs()).toEqual(["Birch, CTO *", "Cedar, Advisor"]);
    }
  });

  it("a card with only the title that is there makes it follow, for a contact from an earlier version", async () => {
    await bring(A);
    asBefore(true);
    for (const title of ["CEO", "Partner"]) await bring(card(undefined, title));
    expect(jobs()).toEqual(["Alder, Partner *"]);
  });
});

describe("the note of an import", () => {
  const NOTE = "signalsImport";
  it("is in no answer, and can't be sent", async () => {
    await sync(A);
    const contactId = ida();
    const channel = listContactChannels(contactId)[0]!;
    updateContactEmployment(current().id, { metadata: { kept: 1, [NOTE]: { title: null } } });
    updateContactChannel(channel.id, { metadata: { kept: 1, [NOTE]: { picked: null } } });
    expect(JSON.parse(current().metadata!)).toEqual({ kept: 1, [NOTE]: { title: { from: "google", value: "CEO" }, picked: "google", names: { alder: current().orgId } } });
    expect(JSON.parse(listContactChannels(contactId)[0]!.metadata!)).toEqual({ kept: 1, [NOTE]: { picked: "google" } });

    const linked = await invokeAgentTool("link_contact_to_org", { contactId, orgId: ensureOrgByName("Cedar", "test").id, title: "Host" });
    const list = await getChannels(new Request("http://localhost") as never, { params: Promise.resolve({ id: contactId }) });
    const send = (body: unknown) => new Request("http://localhost", { method: "POST", body: JSON.stringify(body) }) as never;
    const posted = await postChannel(send({ channelType: "email", value: WORK, isPrimary: true }), { params: Promise.resolve({ id: contactId }) });
    const patched = await patchChannel(send({ label: "Home", isPrimary: true }), { params: Promise.resolve({ id: contactId, channelId: channel.id }) });
    expect([posted.status, patched.status]).toEqual([201, 200]);
    const answers = [getContactById(contactId), listContacts({}), linked, await invokeAgentTool("get_contact", { contactId }), await list.json(), await posted.json(), await patched.json()];
    for (const answer of answers) expect(JSON.stringify(answer)).not.toContain(NOTE);
    expect(getContactById(contactId)!.channels.find(({ id }) => id === channel.id)!.metadata).toBe('{"kept":1}');
  });

  it.each(["contacts", "companies"])("goes with the title when two %s become one", async (what) => {
    // The kept job has no title and takes the one that Google brought.
    await sync(A);
    const [other, { orgId }] = [ida(), current()];
    if (what === "contacts") {
      const kept = createContact({ name: "Ida Reed", company: "Alder" }).id;
      mergeContacts({ primaryContactId: kept, secondaryContactIds: [other] });
    } else {
      const kept = ensureOrgByName("Alder Inc", "test").id;
      createContactEmployment({ contactId: other, orgId: kept, source: "test" });
      mergeOrgs({ primaryOrgId: kept, secondaryOrgIds: [orgId] });
    }
    expect(rows()).toHaveLength(1);
    const { name } = getOrgById(current().orgId)!;
    await sync(card(name, "Partner"));
    expect(jobs()).toEqual([`${name}, Partner *`]);
  });

  it.each(["the kept one", "the other one"])("when two contacts have the same, counts as decided here if it was on %s", async (which) => {
    await sync({ ...A, emails: [HOME] });
    await sync({ ...B, emails: [HOME] });
    const imported = ida();
    const typed = createContact({ name: "Ida Reed", email: HOME, company: "Birch", title: "CTO" }).id;
    const [kept, other] = which === "the kept one" ? [typed, imported] : [imported, typed];
    mergeContacts({ primaryContactId: kept, secondaryContactIds: [other] });
    for (const next of [card("Birch", "Partner", WORK), card("Alder", "CEO", WORK)]) await sync(next);
    expect([jobs(), mail()]).toEqual([["Alder, CEO", "Birch, CTO *"], HOME]);
  });

  it.each([true, false])("when two contacts become one, says who made the job current that is kept (the import: %s)", async (isImport) => {
    await sync(A);
    await sync(B);
    const imported = ida();
    const kept = createContact({ name: "Ida Reed", email: WORK }).id;
    createContactEmployment({ contactId: kept, orgId: ensureOrgByName("Birch").id, title: "CTO", isCurrent: !isImport, source: "manual:link_contact_to_org" });
    if (!isImport) updateContactEmployment(listContactEmployments(imported).find((job) => job.isCurrent)!.id, { isCurrent: false, source: "sync:gmail_contacts" });
    mergeContacts({ primaryContactId: kept, secondaryContactIds: [imported] });
    await sync(A);
    expect(jobs()).toEqual(isImport ? ["Alder, CEO *", "Birch, CTO"] : ["Alder, CEO", "Birch, CTO *"]);
  });

  it.each<[string, (other: string) => unknown, GoogleCard, [string[], string]]>([
    ["title", (other) => updateContact(other, { title: "" }), { ...card("Birch", "Partner"), emails: [HOME] }, [["Alder, CEO", "Birch, Partner *"], HOME]],
    ["current company", (other) => updateContactEmployment(listContactEmployments(other)[0]!.id, { isCurrent: false }), A, [["Alder, CEO *", "Birch, CTO"], HOME]],
    ["main address", (other) => updateContact(other, { email: WORK }), { ...B, emails: [TYPED, HOME] }, [["Alder, CEO", "Birch, CTO *"], TYPED]],
  ])("when two contacts become one, doesn't take over what was decided about another %s", async (_what, decide, next, expected) => {
    await sync(A);
    await sync(B);
    const kept = ida();
    const other = createContact({ name: "Ida Reed", email: HOME, company: "Birch", title: "CTO" }).id;
    await decide(other);
    mergeContacts({ primaryContactId: kept, secondaryContactIds: [other] });
    await sync(next);
    expect([jobs(), mail()]).toEqual(expected);
  });

  it.each<[string, () => unknown, string]>([
    ["is private", () => db.update(orgs).set({ scope: "local_only" }).where(eq(orgs.name, "Birch")).run(), "Birch"],
    ["became part of another one", () => mergeOrgs({ primaryOrgId: ensureOrgByName("Fir", "test").id, secondaryOrgIds: [ensureOrgByName("Birch").id] }), "Fir"],
    ["is on the other of two contacts", () => {
      // It has the same job, so the two become one.
      const kept = createContact({ name: "Ida Reed", email: WORK, company: "Elm", title: "CTO" }).id;
      mergeContacts({ primaryContactId: kept, secondaryContactIds: [listContacts({}).data.find(({ id }) => id !== kept)!.id] });
    }, "Birch"],
    ["is on the kept of two contacts", () => {
      const other = createContact({ name: "Ida Reed", email: WORK, company: "Elm", title: "CTO" }).id;
      mergeContacts({ primaryContactId: listContacts({}).data.find(({ id }) => id !== other)!.id, secondaryContactIds: [other] });
    }, "Birch"],
  ])("keeps the company from before a correction when it %s", async (_what, change, name) => {
    await sync(B);
    updateContactEmployment(current().id, { orgId: ensureOrgByName("Elm", "test").id });
    const before = ensureOrgByName("Birch").id;
    change();
    const { skipped, errors } = await sync(card(name, "Partner"));
    expect([jobs(), skipped, errors]).toEqual([["Elm, CTO *"], 0, []]);
    for (const answer of [getContactById(ida()), await invokeAgentTool("get_contact", { contactId: ida() })]) {
      for (const hidden of [before, NOTE]) expect(JSON.stringify(answer)).not.toContain(hidden);
    }
  });
});

it.each([false, true])("an address that the mail scan found follows a card that has another one first (contact from an earlier version: %s)", async (isBefore) => {
  await scanMail(WORK);
  if (isBefore) asBefore(false);
  await sync({ ...card(undefined, undefined, HOME, "ida-1"), emails: [HOME, WORK] });
  expect(mail()).toBe(HOME);
});

it("an address that the mail scan found and an import brought too is that import's", async () => {
  await scanMail(WORK);
  await linkedIn(card(undefined, undefined, WORK));
  await sync({ ...card(undefined, undefined, HOME, "ida-1"), emails: [HOME, WORK] });
  expect(mail()).toBe(WORK);
  await linkedIn(card(undefined, undefined, TYPED));
  expect(mail()).toBe(TYPED);
});

it("values that Signals copied from before its tables stay until an import brings the same ones", async () => {
  const contactId = createContact({ name: "Ida Reed" }).id;
  createContactEmployment({ contactId, orgId: ensureOrgByName("Alder").id, title: "CEO", source: "backfill:contacts-company-title" });
  createContactChannel({ contactId, channelType: "email", value: HOME, isPrimary: true, source: "backfill:contacts-scalars" });
  const other = { ...card("Alder", "Partner"), emails: [WORK, HOME] };
  await sync(other);
  expect([jobs(), mail()]).toEqual([["Alder, CEO *"], HOME]);
  for (const next of [card("Alder", "CEO"), other]) await sync({ ...next, id: other.id });
  expect([jobs(), mail()]).toEqual([["Alder, Partner *"], WORK]);
});

it("a main address stays when Google didn't send every page, and one that is new is added", async () => {
  await sync(A);
  google.hasFailedPage = true;
  await sync({ ...A, emails: [WORK] }).catch(() => undefined);
  expect([mail(), listContactChannels(ida()).length]).toEqual([HOME, 2]);
  google.hasFailedPage = false;
  await sync({ ...A, emails: [WORK] });
  expect(mail()).toBe(WORK);
});

it("with more Google contacts than a sync reads, the main address follows Google and no former job becomes current again", async () => {
  google.others = 11;
  await sync(A, { given: "Eva", family: "Hill", emails: ["eva@example.com"], company: "Fir", title: "Host", id: "eva" });
  expect(listContacts({ pageSize: 1 }).total).toBe(1000);
  const id = listContacts({ search: "Ida Reed" }).data[0]!.id;
  const state = () => [getContactById(id)!.email, listContactEmployments(id).map((job) => `${getOrgById(job.orgId)!.name}${job.isCurrent ? " *" : ""}`).sort()];
  await sync({ ...B, id: A.id });
  await sync({ ...A, emails: [WORK] });
  expect(state()).toEqual([WORK, ["Alder", "Birch *"]]);
  // A page that failed can have the card with the address.
  google.others = 0;
  google.hasFailedPage = true;
  await sync({ ...A, emails: [HOME] }).catch(() => undefined);
  expect(state()[0]).toBe(WORK);
});
