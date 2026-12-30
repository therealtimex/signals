import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db, sqlite } from "@/lib/db/client";
import { createContactEmployment, deleteContactEmployment, listContactEmployments, updateContactEmployment } from "@/lib/db/queries/contact-employments";
import { ensureContactChannel } from "@/lib/db/queries/contact-channel-writes";
import { createContact, getContactById, listContacts, updateContact } from "@/lib/db/queries/contacts";
import { logInteraction } from "@/lib/db/queries/interactions";
import { listOrgTimeline } from "@/lib/db/queries/org-activities";
import { ensureOrgByName, getOrgById, updateOrg } from "@/lib/db/queries/orgs";
import { orgs } from "@/lib/db/schema";
import { syncContactsFromGmail } from "@/lib/platforms/sync-gmail-contacts";
import { googleWays, resetGoogleTables, type GoogleCard } from "@/test/google-cards";

/** `after`: what Google answers when the sync asks for more than the first page. */
const google = vi.hoisted(() => ({ people: [] as unknown[], pageSize: 100, after: "people" as "people" | "nothing" | "error" }));
vi.mock("@/lib/platforms/gmail/client", () => ({
  getGoogleContacts: vi.fn(async (_account: string, { pageToken }: { pageToken?: string }) => {
    if (pageToken && google.after === "error") throw new Error("no answer");
    const from = Number(pageToken ?? 0);
    const to = from + google.pageSize;
    const hasMore = to < google.people.length || (google.after === "nothing" && !pageToken);
    return { connections: google.people.slice(from, to), nextPageToken: hasMore ? `${to}` : undefined };
  }),
}));

/** A card of Ida Reed, who has one for each of her jobs. */
const card = (company?: string, title?: string): GoogleCard => ({
  given: "Ida",
  family: "Reed",
  emails: ["ida@example.com"],
  company,
  title,
  id: `ida-${company}`,
});
const A = card("Alder", "CEO");
const B = card("Birch", "CTO");
const C = card("Cedar", "Advisor");

const DAY = 86_400;
const now = () => Math.floor(Date.now() / 1000);
const ida = () => {
  const data = listContacts({}).data.filter((contact) => contact.name === "Ida Reed");
  expect(data).toHaveLength(1);
  return data[0]!.id;
};
/** Without the company names that an import notes on every job it sees: `kept-contact-values.test.ts` is about those. */
const rows = () =>
  listContactEmployments(ida())
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((job) => ({ ...job, metadata: job.metadata?.replace(/,"names":\{[^{}]*\}/, "") }));
const row = (company: string) => rows().find((job) => getOrgById(job.orgId)!.name === company)!;
/** Every job as "company, title", the current ones with a star. */
const jobs = () => rows().map((job) => `${getOrgById(job.orgId)!.name}, ${job.title}${job.isCurrent ? " *" : ""}`).sort();
const companyOf = (name: string) => listContacts({}).data.find((contact) => contact.name === name)!.company;
const orders = <T,>(all: T[]): T[][] =>
  all.length < 2 ? [all] : all.flatMap((one, at) => orders(all.toSpliced(at, 1)).map((rest) => [one, ...rest]));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-01T12:00:00Z") });
  resetGoogleTables();
  Object.assign(google, { pageSize: 100, after: "people" });
});
afterEach(() => vi.useRealTimers());

describe.each(googleWays(google))("$way: the jobs of a contact", ({ way, bring: bringNow }) => {
  /** Each import is a day after the one before. */
  const bring = async (...cards: GoogleCard[]) => {
    vi.setSystemTime(Date.now() + DAY * 1000);
    const result = await bringNow(...cards);
    expect(result.errors).toEqual([]);
    return result;
  };

  it.each([
    [[A], ["Alder, CEO *"]],
    [[A, B], ["Alder, CEO", "Birch, CTO *"]],
    [[A, B, C], ["Alder, CEO", "Birch, CTO", "Cedar, Advisor *"]],
    [[A, B, A], ["Alder, CEO *", "Birch, CTO"]],
  ])("stay the same when the same cards come again, in any order (%#)", async (cards, expected) => {
    expect(await bring(...cards)).toMatchObject({ added: 1, updated: cards.length - 1 });
    expect(jobs()).toEqual(expected);
    const before = rows();
    for (const order of orders(cards)) {
      expect(await bring(...order)).toMatchObject({ added: 0, updated: cards.length, skipped: 0 });
      expect(rows()).toEqual(before);
    }
  });

  it("a new company ends the current job and keeps it, when no later card has the current company", async () => {
    await bring(A, B);
    await bring(A, B, C);
    expect(jobs()).toEqual(["Alder, CEO", "Birch, CTO", "Cedar, Advisor *"]);
    expect(row("Birch").endedAt).toBe(now());
  });

  it.each<[string, () => void, GoogleCard, string[]]>([
    ["that was deleted", () => void deleteContactEmployment(row("Alder").id), A, ["Alder, CEO", "Birch, CTO *"]],
    ["that was renamed in Signals", () => void updateOrg(row("Alder").orgId, { name: "Elm" }, { source: "manual", tag: "test" }), A, ["Birch, CTO *", "Elm, CEO"]],
    ["that Google writes in another way", () => {}, { ...A, company: "Fir" }, ["Alder, CEO", "Birch, CTO *", "Fir, CEO"]],
  ])("a former company %s doesn't take over from the one on a later card", async (_what, change, first, expected) => {
    await bring(A, B);
    change();
    await bring(first, B);
    expect(jobs()).toEqual(expected);
    const before = rows();
    for (const cards of [[B, first], [first, B]]) await bring(...cards);
    expect(rows()).toEqual(before);
  });

  it.each([[[A, B]], [[B, A]]])("no other job becomes current because the end of the current one was recorded (%#)", async (cards) => {
    await bring(A, B);
    updateContactEmployment(row("Birch").id, { isCurrent: false, endedAt: now() - 90 * DAY });
    await bring(...cards);
    expect(rows().filter((job) => job.isCurrent)).toEqual([]);
    const before = rows();
    await bring(...cards.toReversed());
    expect(rows()).toEqual(before);
  });

  it.each<[string, GoogleCard[]]>([
    ["Alder", [C, A]],
    ["Birch", [C, A, B]],
  ])("a new company takes over also from a card before a job whose end was recorded (%s)", async (closed, cards) => {
    await bring(A, B);
    updateContactEmployment(row(closed).id, { isCurrent: false, endedAt: now() - 90 * DAY });
    await bring(...cards);
    expect(jobs()).toEqual(["Alder, CEO", "Birch, CTO", "Cedar, Advisor *"]);
    const before = rows();
    await bring(...cards.toReversed());
    expect(rows()).toEqual(before);
  });

  it.each([0, DAY])("of repeated jobs, the one that was changed last says whether the end was recorded (%s s later)", async (later) => {
    await bring(A, B);
    const { id, orgId } = row("Birch");
    for (let n = 0; n < 2; n++) createContactEmployment({ contactId: ida(), orgId, title: "CTO", isCurrent: false, endedAt: now(), source: "test" });
    vi.setSystemTime(Date.now() + later * 1000);
    updateContactEmployment(id, { isCurrent: false, endedAt: now() - 90 * DAY });
    const before = rows();
    for (const cards of [[A, B], [B, A], [card("Birch")]]) await bring(...cards);
    expect(rows()).toEqual(before);

    // A later job there that an import ended can become current again.
    await bring({ ...B, title: "Host" });
    const last = createContactEmployment({ contactId: ida(), orgId, title: "CTO", source: "test" });
    await bring(C);
    await bring(B);
    expect(rows().filter((job) => job.isCurrent).map((job) => job.id)).toEqual([last.id]);
  });

  it("a former company shows what happened up to the import, and the current one also what comes later", async () => {
    await bring(A, B);
    for (const days of [-1, 200]) {
      logInteraction({ contactId: ida(), interactionType: "note", summary: `${days}`, occurredAt: now() + days * DAY, scope: "shared", source: "test" });
    }
    const notes = (company: string) => listOrgTimeline(row(company).orgId).data.filter((one) => one.kind === "interaction").map((one) => one.summary);
    expect([notes("Alder"), notes("Birch")]).toEqual([["-1"], ["200", "-1"]]);
  });

  const phone = "+14155550100";
  const omar: GoogleCard = { given: "Omar", family: "Hale", emails: ["omar@example.com"], id: "omar" };
  it.each([
    ["her own card", [A, { ...B, phone }], "Birch"],
    ["the card of somebody new", [A, omar, { given: "Eva", family: "Lind", emails: ["eva@example.com"], id: "eva", phone }], "Birch"],
    ["the card of another contact", [A, { ...omar, phone }], "Alder"],
  ])("goes back to an earlier company only without a card that can be missing: %s", async (_whose, cards, company) => {
    await bring(A, B, omar);
    sqlite.exec(`CREATE TEMP TRIGGER no_phone BEFORE INSERT ON contact_channels WHEN NEW.value = '${phone}' BEGIN SELECT RAISE(ABORT, 'no room'); END`);
    const { errors } = await bringNow(...cards).finally(() => sqlite.exec("DROP TRIGGER no_phone"));
    expect(errors).toEqual([expect.stringContaining("no room")]);
    expect(getContactById(ida())!.company).toBe(company);
  });

  it("a card of somebody new that failed after a known one can be of any contact", async () => {
    await bring(A, B);
    for (const company of ["Dogwood", "Elm"]) await bring({ ...omar, company });
    sqlite.exec(`CREATE TEMP TRIGGER no_phone BEFORE INSERT ON contact_channels WHEN NEW.value = '${phone}' BEGIN SELECT RAISE(ABORT, 'no room'); END`);
    const eva = { given: "Eva", family: "Lind", emails: ["eva@example.com"], id: "eva", phone };
    const { errors } = await bringNow({ ...B, phone }, eva, { ...omar, company: "Dogwood" }).finally(() => sqlite.exec("DROP TRIGGER no_phone"));
    expect(errors).toHaveLength(2);
    expect(companyOf("Omar Hale")).toBe("Elm");
  });

  it("of two current jobs, the one on the later card says whether a new company takes over", async () => {
    await bring(A, B);
    updateContactEmployment(row("Alder").id, { isCurrent: true, endedAt: null });
    await bring(A, C, B);
    expect(jobs()).toEqual(["Alder, CEO *", "Birch, CTO *", "Cedar, Advisor"]);
  });

  it("a card that fits several contacts changes no current company of theirs", async () => {
    await bring(A, B);
    const id = ida();
    const shared = "reed@example.com";
    ensureContactChannel({ contactId: id, channelType: "email", value: shared, source: "test" });
    createContact({ name: "Ida Reed", email: shared });
    const before = listContactEmployments(id);
    const unclear = { ...B, emails: [shared], id: "other" };
    expect(await bring(A, unclear)).toMatchObject({ updated: 1, skipped: 1 });
    expect(listContactEmployments(id)).toEqual(before);
    // Without a job it says nothing about the current one.
    expect(await bring(A, { ...unclear, company: undefined, title: undefined })).toMatchObject({ updated: 1, skipped: 1 });
    expect(getContactById(id)!.company).toBe("Alder");
    // It holds back nobody else.
    for (const company of ["Dogwood", "Elm"]) await bring({ ...omar, company });
    expect(await bring(unclear, { ...omar, company: "Dogwood" })).toMatchObject({ updated: 1, skipped: 1 });
    expect(companyOf("Omar Hale")).toBe("Dogwood");
  });

  it("a card that goes back to the earlier company uses the job that is there", async () => {
    await bring(A);
    const { id } = row("Alder");
    await bring({ ...B, id: A.id });
    await bring(A);
    expect(jobs()).toEqual(["Alder, CEO *", "Birch, CTO"]);
    expect(row("Alder")).toMatchObject({ id, endedAt: null });
    expect(getContactById(ida())).toMatchObject({ company: "Alder", title: "CEO" });
  });

  it.each([
    ["90 days before the last change was recorded", 90 * DAY, "Birch"],
    ["2 seconds before it was set by Signals", 2, "Alder"],
    ["30 days after the last change was recorded", -30 * DAY, "Birch"],
  ])("a former job whose end %s", async (_what, before, company) => {
    await bring(A);
    updateContactEmployment(row("Alder").id, { isCurrent: false, startedAt: now() - 900 * DAY, endedAt: now() - before });
    createContactEmployment({ contactId: ida(), orgId: ensureOrgByName("Birch").id, title: "CTO", source: "sync:gmail_contacts" });
    const stored = rows();
    await bring(A);
    expect(getContactById(ida())!.company).toBe(company);
    if (company === "Birch") expect(rows()).toEqual(stored);
    else expect(rows().map((job) => job.id)).toEqual(stored.map((job) => job.id));
  });

  it("a job that can't be written is reported, and the contact is there", async () => {
    sqlite.exec("CREATE TEMP TRIGGER no_job BEFORE INSERT ON contact_employments BEGIN SELECT RAISE(ABORT, 'no room'); END");
    const { errors, ...counts } = await bringNow(A).finally(() => sqlite.exec("DROP TRIGGER no_job"));
    expect([counts, errors]).toEqual([{ added: 1, updated: 0, skipped: 0 }, [expect.stringContaining("no room")]]);
    expect(rows()).toEqual([]);
  });

  it.each(["Alder", "Dogwood"])("a second current job (%s) stays current, and the one that is shown stays the same", async (second) => {
    await bring(A, B);
    vi.setSystemTime(Date.now() + DAY * 1000);
    if (second === "Alder") updateContactEmployment(row("Alder").id, { isCurrent: true, endedAt: null, startedAt: now() });
    else createContactEmployment({ contactId: ida(), orgId: ensureOrgByName(second).id, title: "Host", source: "test" });
    const before = rows();
    expect(getContactById(ida())!.company).toBe(second);
    for (const cards of [[A, B], [B, A]]) await bring(...cards);
    expect(rows()).toEqual(before);
    expect(getContactById(ida())!.company).toBe(second);
  });

  it("two titles at one company, in any order: the current one stays while it is on a card", async () => {
    const both = [card("Alder", "Engineer"), card("Alder", "Manager")];
    await bring(...both);
    expect(jobs()).toEqual(["Alder, Manager *"]);
    const before = rows();
    for (const cards of [both, both.toReversed()]) {
      await bring(...cards);
      expect(rows()).toEqual(before);
    }
    await bring(both[0]!);
    expect(jobs()).toEqual(["Alder, Engineer *"]);
  });

  it("another title replaces the one of the current job, and is a job of its own at a former company", async () => {
    await bring(A, B);
    const cards = [card("Alder", "Chair"), card("Birch", "Partner")];
    for (let round = 1; round <= 2; round++) {
      await bring(...cards);
      expect(jobs()).toEqual(["Alder, CEO", "Alder, Chair", "Birch, Partner *"]);
      expect(rows().find((job) => job.title === "Chair")).toMatchObject({ startedAt: null, endedAt: null });
    }
  });

  it.each([
    [[A, B], ["Alder, CEO", "Birch, CTO *", "Cedar, Advisor"]],
    [[B, A], ["Alder, CEO *", "Birch, CTO", "Cedar, Advisor"]],
  ])("when no card has the current company, the job on the last card is current again (%#)", async (cards, expected) => {
    await bring(A, B);
    await bring(C);
    await bring(...cards);
    expect(jobs()).toEqual(expected);
  });

  it("a company that was typed stays, although the cards have earlier ones", async () => {
    await bring(A, B);
    updateContact(ida(), { company: "Cedar", title: "Advisor" });
    for (const cards of [[A, B], [B, A], [A]]) await bring(...cards);
    expect(jobs()).toEqual(["Alder, CEO", "Birch, CTO", "Cedar, Advisor *"]);
  });

  it("a card with only a title doesn't rename a job that has its title from another card", async () => {
    const cards = [A, card(undefined, "Partner")];
    await bring(...cards);
    for (let round = 1; round <= 2; round++) {
      await bring(B);
      await bring(...cards);
      expect(jobs()).toEqual(["Alder, CEO *", "Birch, CTO"]);
    }
  });

  it("back at the earlier company with a new title is a new current job", async () => {
    await bring(A);
    await bring({ ...B, id: A.id });
    await bring({ ...A, title: "Chair" });
    expect(jobs()).toEqual(["Alder, CEO", "Alder, Chair *", "Birch, CTO"]);
  });

  it("a title in other letters is the same one, a card without one means the job at its company, and without a company the current job", async () => {
    await bring(A, B);
    const before = rows();
    for (const [ceo, cto] of [[undefined, undefined], ["ceo", "Cto"]]) {
      await bring(card("Alder", ceo), card("Birch", cto));
      expect(rows()).toEqual(before);
    }
    const only = [card(undefined, "Chair"), card(undefined, "Partner")];
    for (const cards of [only, only.toReversed()]) {
      await bring(...cards);
      expect(jobs()).toEqual(["Alder, CEO", "Birch, Partner *"]);
    }
  });

  it.each([
    ["job", () => void updateContactEmployment(row("Alder").id, { scope: "local_only" })],
    ["company", () => void db.update(orgs).set({ scope: "local_only" }).where(eq(orgs.id, row("Alder").orgId)).run()],
  ])("a former job that is private (%s) stays private and former, and no other is added", async (_what, hide) => {
    await bring(A);
    updateContact(ida(), { company: "Birch", title: "CTO" });
    hide();
    const before = rows();
    for (const cards of [[A], [card("Alder", "Chair")], [A, B]]) {
      expect(await bring(...cards)).toEqual({ added: 0, updated: cards.length, skipped: 0, errors: [] });
      expect(rows()).toEqual(before);
    }
    // It holds back no other company either.
    await bring(C, A);
    expect(getContactById(ida())!.company).toBe("Cedar");
    await bring(B, A);
    expect(getContactById(ida())!.company).toBe("Birch");
  });

  it("a return that is written in Signals is a second job", async () => {
    await bring(A, B);
    updateContact(ida(), { company: "Alder", title: "CEO" });
    expect(jobs()).toEqual(["Alder, CEO", "Alder, CEO *", "Birch, CTO"]);
    const before = rows();
    await bring(A, B);
    expect(rows()).toEqual(before);
  });

  it("jobs that are stored twice already stay", async () => {
    await bring(A, B);
    const { orgId } = row("Alder");
    createContactEmployment({ contactId: ida(), orgId, title: "CEO", isCurrent: false, endedAt: now(), source: "test" });
    const before = rows();
    await bring(A, B);
    expect(rows()).toEqual(before);

    // Of equal ones, the one stored last is current again when the card goes back.
    const last = before.find((job) => job.source === "test")!.id;
    await bring(A);
    expect(rows().filter((job) => job.isCurrent).map((job) => job.id)).toEqual([last]);
    expect(rows()).toHaveLength(3);
  });

  it.runIf(way === "contact sync")("the current job stays when the sync doesn't read every page", async () => {
    await bring(A, B);
    const before = rows();
    google.pageSize = 1;
    expect(await syncContactsFromGmail("google-account", { maxPages: 1 })).toMatchObject({ updated: 1, errors: [] });
    expect(rows()).toEqual(before);
    google.after = "error";
    expect(await bringNow(A, B)).toMatchObject({ updated: 1, errors: ["Sync failed: no answer"] });
    expect(rows()).toEqual(before);

    // An empty page at the end is one that was read.
    Object.assign(google, { pageSize: 100, after: "nothing" });
    await bring(A);
    expect(jobs()).toEqual(["Alder, CEO *", "Birch, CTO"]);
  });

  it.runIf(way === "contact sync")("a sync that doesn't read every page still replaces a title, and a new company takes over", async () => {
    const [engineer, manager, partner] = [card("Alder", "Engineer"), card("Alder", "Manager"), card(undefined, "Partner")];
    await bring(engineer, manager);
    expect(jobs()).toEqual(["Alder, Manager *"]);
    // Only the first card is read.
    const bringFirst = async (first: GoogleCard) => {
      Object.assign(google, { pageSize: 1, after: "error" });
      await bringNow(first, manager);
      Object.assign(google, { pageSize: 100, after: "people" });
    };
    await bringFirst(engineer);
    expect(jobs()).toEqual(["Alder, Engineer *"]);
    await bring(engineer, manager);
    expect(jobs()).toEqual(["Alder, Engineer *"]);
    await bringFirst(partner);
    expect(jobs()).toEqual(["Alder, Partner *"]);
    await bringFirst(C);
    expect(jobs()).toEqual(["Alder, Partner", "Cedar, Advisor *"]);
  });

  it("a company that a file or the sync brings has the import as its source", async () => {
    await bring(A, B);
    const source = way === "contact sync" ? "sync:gmail_contacts" : "import:gmail_takeout";
    expect(rows().map((job) => [job.source, getOrgById(job.orgId)!.createdSourceDetail])).toEqual([[source, source], [source, source]]);
  });
});
