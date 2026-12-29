import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET as getChannels } from "@/app/api/contacts/[id]/channels/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { db, sqlite } from "@/lib/db/client";
import { listContactChannels, updateContactChannel } from "@/lib/db/queries/contact-channels";
import { createContactEmployment, listContactEmployments, updateContactEmployment } from "@/lib/db/queries/contact-employments";
import { updateContactWithProfile } from "@/lib/db/queries/contact-profile-writes";
import { createContact, getContactById, listContacts, updateContact } from "@/lib/db/queries/contacts";
import { ensureOrgByName, getOrgById } from "@/lib/db/queries/orgs";
import { contactChannels, contactEmployments } from "@/lib/db/schema";
import { mergeOrgs } from "@/lib/orgs/dedupe/merge";
import { importLinkedInCsv } from "@/lib/platforms/linkedin/csv-import";
import { googleWays, resetGoogleTables, type GoogleCard } from "@/test/google-cards";

const google = vi.hoisted(() => ({ people: [] as unknown[] }));
vi.mock("@/lib/platforms/gmail/client", () => ({ getGoogleContacts: vi.fn(async () => ({ connections: google.people })) }));

type Bring = (...cards: GoogleCard[]) => Promise<unknown>;
const linkedIn: Bring = async (...cards) =>
  importLinkedInCsv(cards.map(({ company = "", title = "", emails = [] }) => ({
    firstName: "Ida", lastName: "Reed", url: "https://www.linkedin.com/in/ida-reed", email: emails[0] ?? "", company, position: title, connectedOn: "",
  })));
const ways = googleWays(google);
const sync: Bring = ways.at(-1)!.bring;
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
const storeWithPage = (title: string) =>
  invokeAgentTool("enrich_contact", { contactId: ida(), title, fieldSources: { title: { evidenceUrl: "https://example.com/team" } } });

beforeEach(() => resetGoogleTables());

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
  const line = (company: string, position: string, account = "ida-reed", email = HOME) =>
    ({ firstName: "Ida", lastName: "Reed", url: account && `https://www.linkedin.com/in/${account}`, email, company, position, connectedOn: "" });

  it.each<[string, () => void, ReturnType<typeof line>, object]>([
    ["fits two contacts", () => void createContact({ name: "Ida Reed", email: HOME }), line("Birch", "CTO", ""), { updated: 1, skipped: 1, errors: [] }],
    ["fails", () => void sqlite.exec(`CREATE TEMP TRIGGER no_mail BEFORE INSERT ON contact_channels WHEN NEW.value = '${WORK}' BEGIN SELECT RAISE(ABORT, 'no room'); END`),
      line("Birch", "CTO", "ida-reed", WORK), { updated: 1, skipped: 0, errors: [expect.stringContaining("Ida Reed: no room")] }],
  ])("keeps the current company and main address when it %s", async (_what, prepare, row, result) => {
    importLinkedInCsv([line("Alder", "CEO"), line("Birch", "CTO")]);
    const id = ida();
    prepare();
    try {
      expect(importLinkedInCsv([line("Alder", "CEO", "ida-reed", TYPED), row])).toMatchObject(result);
    } finally {
      sqlite.exec("DROP TRIGGER IF EXISTS no_mail");
    }
    expect(getContactById(id)).toMatchObject({ company: "Birch", title: "CTO", email: HOME });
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
    expect(JSON.parse(current().metadata!)).toEqual({ kept: 1, [NOTE]: { title: { from: "google", value: "CEO" }, picked: "google" } });
    expect(JSON.parse(listContactChannels(contactId)[0]!.metadata!)).toEqual({ kept: 1, [NOTE]: { picked: "google" } });

    const linked = await invokeAgentTool("link_contact_to_org", { contactId, orgId: ensureOrgByName("Cedar", "test").id, title: "Host" });
    const list = await getChannels(new Request("http://localhost") as never, { params: Promise.resolve({ id: contactId }) });
    const answers = [getContactById(contactId), listContacts({}), linked, await invokeAgentTool("get_contact", { contactId }), await list.json()];
    for (const answer of answers) expect(JSON.stringify(answer)).not.toContain(NOTE);
    expect(getContactById(contactId)!.channels[0]!.metadata).toBe('{"kept":1}');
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
});
