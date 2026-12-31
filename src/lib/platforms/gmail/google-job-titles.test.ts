import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { listJobPages } from "@/lib/contacts/field-evidence";
import { db, sqlite } from "@/lib/db/client";
import { createContactEmployment, listContactEmployments, updateContactEmployment } from "@/lib/db/queries/contact-employments";
import { createContact, getContactById, listContacts, updateContact } from "@/lib/db/queries/contacts";
import { ensureOrgByName, findOrgByName, getOrgById } from "@/lib/db/queries/orgs";
import { contactEmployments } from "@/lib/db/schema";
import { importTakeoutContacts } from "@/lib/platforms/gmail/takeout-import";
import { parseTakeoutVcards } from "@/lib/platforms/gmail/takeout-parse";
import { importLinkedInCsv } from "@/lib/platforms/linkedin/csv-import";
import { googleWays, resetGoogleTables, type GoogleCard } from "@/test/google-cards";

const google = vi.hoisted(() => ({ people: [] as unknown[] }));
vi.mock("@/lib/platforms/gmail/client", () => ({ getGoogleContacts: vi.fn(async () => ({ connections: google.people })) }));

const HOME = "ida@example.com";
const ida = () => {
  const { data } = listContacts({});
  expect(data).toHaveLength(1);
  return data[0]!.id;
};
const rows = () => listContactEmployments(ida());
const jobAt = (company: string) => rows().find((job) => getOrgById(job.orgId)!.name === company)!;
/** Every job as "company, title", the current ones with a star. */
const jobs = () => rows().map((job) => `${getOrgById(job.orgId)!.name}, ${job.title}${job.isCurrent ? " *" : ""}`).sort();
const nextDay = () => vi.setSystemTime(Date.now() + 86_400_000);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-03-01T12:00:00Z") });
  resetGoogleTables();
});
afterEach(() => vi.useRealTimers());

describe.each(googleWays(google))("$way: the title of a job", ({ bring }) => {
  const card = (extra: Partial<GoogleCard>): GoogleCard => ({ given: "Ida", family: "Reed", emails: [HOME], id: "ida", company: "Example Works", ...extra });

  it.each<[string, Partial<GoogleCard>]>([
    ["with a department", { department: "Sales Department", title: "Chief Baker" }],
    ["without a department", { title: "Chief Baker" }],
    ["that is called like the department", { department: "Sales", title: "Sales" }],
    ["with commas, semicolons, colons and backslashes", { company: "Reed, Hale; Co: \\ Sons", department: "Bread; Cakes, Pies", title: "Baker, Chief; Buyer: \\ Flour" }],
  ])("is the one on the card: %s", async (_what, extra) => {
    const { company, title } = card(extra);
    for (let round = 1; round <= 2; round++) {
      await bring(card(extra));
      expect(jobs()).toEqual([`${company}, ${title} *`]);
    }
  });

  it("is never the department", async () => {
    await bring(card({ department: "Sales Department" }));
    expect(jobs()).toEqual(["Example Works, null *"]);
  });

  it("stays when the card comes without one", async () => {
    await bring(card({ department: "Sales Department", title: "Chief Baker" }));
    await bring(card({ department: "Sales Department" }));
    expect(jobs()).toEqual(["Example Works, Chief Baker *"]);
  });
});

/** A card of Ida Reed with these lines. */
const vcard = (...lines: string[]) => ["BEGIN:VCARD", "VERSION:3.0", "FN:Ida Reed", "N:Reed;Ida;;;", ...lines, "END:VCARD"].join("\r\n");

describe("the company and the title in a vCard", () => {
  it.each<[string, string[], string | null, string | null]>([
    ["labels", ["item1.ORG:Alder;Sales", "item1.TITLE:Baker"], "Alder", "Baker"],
    ["a label only at the title", ["ORG:Alder;Sales", "item1.TITLE:Baker"], "Alder", "Baker"],
    ["a label only at the company", ["item1.ORG:Alder;Sales", "TITLE:Baker"], "Alder", "Baker"],
    ["parameters", ["ORG;CHARSET=UTF-8:Alder;Sales", "TITLE;CHARSET=UTF-8;LANGUAGE=en:Baker"], "Alder", "Baker"],
    ["folded lines", ["ORG:Al", " der;Sales", "TITLE:Chief", "  Baker"], "Alder", "Chief Baker"],
    ["escaped commas and semicolons", ["ORG:Alder\\, Birch\\; Co;Sales\\; North", "TITLE:Baker\\, Chief\\; Buyer"], "Alder, Birch; Co", "Baker, Chief; Buyer"],
    ["an escaped line end", ["ORG:Alder", "TITLE:Chief\\nBaker"], "Alder", "Chief\nBaker"],
    ["an escaped backslash", ["ORG:Alder\\\\;Sales", "TITLE:Baker \\\\new"], "Alder\\", "Baker \\new"],
    ["a backslash that escapes nothing", ["ORG:Alder", "TITLE:R\\D"], "Alder", "R\\D"],
    ["several departments", ["ORG:Alder;Sales;North"], "Alder", null],
    ["a department only", ["ORG:;Sales"], null, null],
    ["a title only", ["TITLE:Baker"], null, "Baker"],
    ["two pairs", ["ORG:Alder;Sales", "TITLE:Baker", "item1.ORG:Birch;IT", "item1.TITLE:Driver"], "Alder", "Baker"],
    ["two pairs with labels", ["item1.TITLE:Baker", "item2.TITLE:Driver", "item1.ORG:Alder", "item2.ORG:Birch"], "Alder", "Baker"],
    ["the plain one stands behind the other", ["item1.ORG:Birch", "item1.TITLE:Driver", "ORG:Alder", "TITLE:Baker"], "Alder", "Baker"],
    ["the title is the one of the second company", ["ORG:Alder;Sales", "item1.ORG:Birch", "item1.TITLE:Driver"], "Alder", null],
  ])("%s", (_what, lines, company, title) => {
    expect(parseTakeoutVcards(vcard(...lines))).toMatchObject([{ company, title }]);
  });

  it("have no part in how a card without an address and an id is recognized", () => {
    const [row] = parseTakeoutVcards(vcard("ORG:Example Works;Sales Department", "TITLE:Chief Baker", "NOTE:Met in Oslo"));
    expect(row!.resourceId).toBe("takeout:card-07555355acad5e288c2a214f3a7ce7feb02b424bd7772dd69ea857233bc21125");
  });
});

/** The cards of Ida with these lines each, with an id of their own. */
const cards = (...all: string[][]) => all.map((lines, at) => vcard(`UID:ida-${lines.find((line) => line.startsWith("ORG")) ?? at}`, `EMAIL:${HOME}`, ...lines)).join("\r\n");
const bring = (...all: string[][]) => {
  nextDay();
  const result = importTakeoutContacts(parseTakeoutVcards(cards(...all)));
  expect(result.errors).toEqual([]);
  return result;
};
/** What versions up to 0.2.48 store for the same file: the second part of ORG as the title, and no part unescaped. */
const bringBefore = (...all: string[][]) => {
  nextDay();
  const found = parseTakeoutVcards(cards(...all)).map((row, at) => {
    const org = all[at]!.find((line) => line.startsWith("ORG:"))?.slice(4) ?? "";
    const [company = "", title = ""] = org.split(";").map((part) => part.trim());
    return { ...row, company: company || null, title: title || null, earlier: undefined };
  });
  expect(importTakeoutContacts(found).errors).toEqual([]);
};
/** 0.2.47 stores no note of where a value came from. */
const withoutNotes = () => void sqlite.exec("UPDATE contact_employments SET metadata = json_remove(metadata, '$.signalsImport')");
const withoutNotesAndChanged = () => {
  withoutNotes();
  db.update(contactEmployments).set({ createdAt: 1000 }).run();
};

const ALDER = ["ORG:Alder;Sales", "TITLE:Baker"];
const BIRCH = ["ORG:Birch;IT", "TITLE:Driver"];
/** Two more departments at Alder; the first card has no title. */
const [SALES, NORTH] = [["ORG:Alder;Sales"], ["ORG:Alder;North", "TITLE:Buyer"]];
/** The same without a department: versions up to 0.2.48 store no title. */
const [ALDER_ONLY, BIRCH_ONLY] = [["ORG:Alder", "TITLE:Baker"], ["ORG:Birch", "TITLE:Driver"]];

describe.each<[string, () => void]>([
  ["stored by 0.2.47", withoutNotes],
  ["stored by 0.2.47 and changed since", withoutNotesAndChanged],
  ["stored with a note", () => {}],
])("a title that an import took from the department, %s", (_state, leave) => {
  it("is corrected on the current job", () => {
    bringBefore(ALDER);
    leave();
    expect(jobs()).toEqual(["Alder, Sales *"]);
    const [{ id }] = rows();
    for (let round = 1; round <= 2; round++) {
      expect(bring(ALDER)).toMatchObject({ added: 0, updated: 1 });
      expect(rows()).toMatchObject([{ id, title: "Baker", isCurrent: true }]);
    }
    expect(getContactById(ida())).toMatchObject({ company: "Alder", title: "Baker" });
  });

  it("is corrected on a former job, which can become current again", () => {
    bringBefore(ALDER);
    bringBefore(BIRCH);
    leave();
    expect(jobs()).toEqual(["Alder, Sales", "Birch, IT *"]);
    const { id, endedAt } = jobAt("Alder");
    for (let round = 1; round <= 2; round++) {
      bring(ALDER, BIRCH);
      expect(jobs()).toEqual(["Alder, Baker", "Birch, Driver *"]);
      expect(jobAt("Alder")).toMatchObject({ id, endedAt });
    }
    bring(ALDER);
    expect(jobs()).toEqual(["Alder, Baker *", "Birch, Driver"]);
    expect(jobAt("Alder").id).toBe(id);
  });

  it("stays when the card has no title", () => {
    bringBefore(ALDER, BIRCH);
    leave();
    bring(["ORG:Alder;Sales"], ["ORG:Birch;IT"]);
    expect(jobs()).toEqual(["Alder, Sales", "Birch, IT *"]);
  });

  it("is corrected wherever the job is shown", () => {
    bringBefore(ALDER, BIRCH);
    updateContactEmployment(jobAt("Alder").id, { scope: "local_only" });
    leave();
    bring(ALDER, BIRCH);
    expect(jobs()).toEqual(["Alder, Baker", "Birch, Driver *"]);
    expect(jobAt("Alder").scope).toBe("local_only");
  });

  it("stays beside a job that has the right title", () => {
    bringBefore(ALDER, BIRCH);
    createContactEmployment({ contactId: ida(), orgId: jobAt("Alder").orgId, title: "Baker", isCurrent: false, source: "sync:gmail_contacts" });
    leave();
    bring(ALDER, BIRCH);
    expect(jobs()).toEqual(["Alder, Baker", "Alder, Sales", "Birch, Driver *"]);
  });

  it("is corrected beside a job with the right title in the other scope", () => {
    bringBefore(ALDER);
    createContactEmployment({ contactId: ida(), orgId: jobAt("Alder").orgId, title: "Baker", isCurrent: false, scope: "local_only", source: "manual:link_contact_to_org" });
    leave();
    bring(ALDER);
    expect(jobs()).toEqual(["Alder, Baker", "Alder, Baker *"]);
  });

  it("is corrected once when two departments have the same title, on the current job first", () => {
    bringBefore(ALDER);
    bringBefore(BIRCH);
    bringBefore(["ORG:Alder;North", "TITLE:Baker"]);
    leave();
    expect(jobs()).toEqual(["Alder, North *", "Alder, Sales", "Birch, IT"]);
    for (let round = 1; round <= 2; round++) {
      bring(ALDER, ["ORG:Alder;North", "TITLE:Baker"]);
      expect(jobs()).toEqual(["Alder, Baker *", "Alder, Sales", "Birch, IT"]);
    }
  });

  it("becomes the title on the card with that department when there are two", () => {
    for (const card of [ALDER, BIRCH, NORTH]) bringBefore(card);
    leave();
    for (let round = 1; round <= 2; round++) {
      bring(ALDER, NORTH);
      expect(jobs()).toEqual(["Alder, Baker", "Alder, Buyer *", "Birch, IT"]);
    }
  });

  it("stays on a former job when its own card has no title, and the title of another card isn't given to it", () => {
    const cards = [ALDER_ONLY, SALES, BIRCH];
    bringBefore(...cards);
    leave();
    expect(jobs()).toEqual(["Alder, Sales", "Birch, IT *"]);
    for (let round = 1; round <= 2; round++) {
      bring(...cards);
      expect(jobs()).toEqual(["Alder, Sales", "Birch, Driver *"]);
    }
  });

  it("stays on the current job when its own card has no title, and the job of the other card gets the one there", () => {
    for (const card of [NORTH, BIRCH, SALES]) bringBefore(card);
    leave();
    expect(jobs()).toEqual(["Alder, North", "Alder, Sales *", "Birch, IT"]);
    for (const file of [[SALES, NORTH], [SALES, NORTH], [NORTH, SALES]]) {
      bring(...file);
      expect(jobs()).toEqual(["Alder, Buyer", "Alder, Sales *", "Birch, IT"]);
    }
  });

  it("becomes the title on the card with that department, not of another one, also when a third card has no title", () => {
    bringBefore(ALDER, SALES, BIRCH);
    leave();
    for (let round = 1; round <= 2; round++) {
      bring(ALDER, SALES, NORTH, BIRCH);
      expect(jobs()).toEqual(["Alder, Baker", "Birch, Driver *"]);
    }
  });

  it("is corrected by a card that has no company", () => {
    bringBefore(["ORG:Alder"]);
    bringBefore(["ORG:;Sales", "TITLE:Baker"]);
    leave();
    expect(jobs()).toEqual(["Alder, Sales *"]);
    for (let round = 1; round <= 2; round++) {
      bring(["ORG:;Sales", "TITLE:Baker"]);
      expect(jobs()).toEqual(["Alder, Baker *"]);
    }
  });

  it.each([
    ["a comma", ["ORG:Alder\\, Inc.;Sales", "TITLE:Baker"], "Alder\\, Inc.", "Sales", "Alder, Inc."],
    ["a semicolon", ["ORG:Alder\\;Hale;Sales", "TITLE:Baker"], "Alder\\", "Hale", "Alder;Hale"],
  ])("is corrected at a company with %s in its name", async (_what, lines, storedName, storedTitle, name) => {
    bringBefore(lines);
    leave();
    expect(jobs()).toEqual([`${storedName}, ${storedTitle} *`]);
    const [{ id }] = rows();
    bring(lines);
    expect(rows()).toMatchObject([{ id, title: "Baker" }]);
    // The CSV file has the name as it is, and means the same job.
    await googleWays(google).find(({ way }) => way === "CSV")!.bring({ given: "Ida", family: "Reed", emails: [HOME], company: name, title: "Buyer" });
    expect(rows()).toMatchObject([{ id, title: "Buyer" }]);
  });
});

describe("a stored title that is the department of the card", () => {
  const start = () => createContact({ name: "Ida Reed", firstName: "Ida", lastName: "Reed", email: HOME }).id;
  const addJob = (source: string, title: string | null, isCurrent = true) =>
    createContactEmployment({ contactId: start(), orgId: ensureOrgByName("Alder").id, title, isCurrent, source });
  /** `bring` with the card of a new company behind makes the job at Alder a former one. */
  const expectKept = () => {
    for (let round = 1; round <= 2; round++) {
      bring(ALDER);
      expect(jobs()).toEqual(["Alder, Sales *"]);
    }
    for (let round = 1; round <= 2; round++) {
      bring(ALDER, BIRCH);
      expect(jobs()).toEqual(["Alder, Sales", "Birch, Driver *"]);
    }
  };

  it("stays when it was typed", () => {
    bringBefore(ALDER);
    updateContact(ida(), { title: "Sales" });
    expectKept();
  });

  it("is corrected, too, when it was typed in 0.2.47 on a job of an import: nothing there says who wrote it", () => {
    bringBefore(ALDER);
    for (const title of ["Buyer", "Sales"]) updateContact(ida(), { title });
    withoutNotesAndChanged();
    bring(ALDER);
    expect(jobs()).toEqual(["Alder, Baker *"]);
  });

  it("stays when an agent stored it with a page", async () => {
    bringBefore(ALDER);
    updateContact(ida(), { title: "" });
    await invokeAgentTool("enrich_contact", { contactId: ida(), title: "Sales", fieldSources: { title: { evidenceUrl: "https://example.com/team" } } });
    withoutNotesAndChanged();
    expectKept();
  });

  it.each(["manual:link_contact_to_org", "api:create_contact", "agent:enrich_contact"])("stays on a job that %s stored", (source) => {
    addJob(source, "Sales");
    withoutNotesAndChanged();
    expectKept();
  });

  it.each(["manual:link_contact_to_org", "agent:enrich_contact"])("stays on a former job that %s stored, and no second one is added", (source) => {
    addJob(source, "Sales", false);
    withoutNotesAndChanged();
    bring(ALDER, BIRCH);
    expect(jobs()).toEqual(["Alder, Sales", "Birch, Driver *"]);
  });

  it("stays when it came from LinkedIn, also once an import has ended that job", () => {
    importLinkedInCsv([{ firstName: "Ida", lastName: "Reed", url: "https://www.linkedin.com/in/ida-reed", email: HOME, company: "Alder", position: "Sales", connectedOn: "" }]);
    withoutNotes();
    for (let round = 1; round <= 3; round++) {
      bring(ALDER, BIRCH);
      expect(jobs()).toEqual(["Alder, Sales", "Birch, Driver *"]);
    }
  });

  it.each([["with a note", () => {}], ["without a note", withoutNotes]])("stays when it came from LinkedIn (%s)", (_state, leave) => {
    importLinkedInCsv([{ firstName: "Ida", lastName: "Reed", url: "https://www.linkedin.com/in/ida-reed", email: HOME, company: "Alder", position: "Sales", connectedOn: "" }]);
    leave();
    bring(ALDER);
    expect(jobs()).toEqual(["Alder, Sales *"]);
  });

  it.each(["import:linkedin_csv", "email_domain", "sync:himalaya_correspondents"])("is corrected when 0.2.47 wrote it on a job of %s", (source) => {
    const { id } = addJob(source, null);
    db.update(contactEmployments).set({ title: "Sales" }).where(eq(contactEmployments.id, id)).run();
    withoutNotesAndChanged();
    bring(ALDER);
    expect(rows()).toMatchObject([{ id, title: "Baker" }]);
  });

  it("is corrected when 0.2.47 wrote it after a rollback", () => {
    bring(ALDER, BIRCH);
    for (const [company, title] of [["Alder", "Sales"], ["Birch", "IT"]]) {
      db.update(contactEmployments).set({ title }).where(eq(contactEmployments.id, jobAt(company!).id)).run();
    }
    bring(ALDER, BIRCH);
    expect(jobs()).toEqual(["Alder, Baker", "Birch, Driver *"]);
  });

  it("another title at a former company stays, and the one on the card is a job of its own", () => {
    bring(["ORG:Alder;Sales", "TITLE:Chair"], BIRCH);
    for (let round = 1; round <= 2; round++) {
      bring(ALDER, BIRCH);
      expect(jobs()).toEqual(["Alder, Baker", "Alder, Chair", "Birch, Driver *"]);
    }
  });

  it("stays while another card at the company has it as its title", () => {
    const both = [["ORG:Alder;Sales", "TITLE:Baker"], ["ORG:Alder;North", "TITLE:Sales"]];
    for (const order of [both, both.toReversed(), both]) {
      bring(...order);
      expect(jobs()).toEqual(["Alder, Sales *"]);
    }
  });

  it("is corrected on a job whose company was corrected in Signals", () => {
    bringBefore(ALDER);
    updateContactEmployment(rows()[0]!.id, { orgId: ensureOrgByName("Elm").id });
    for (let round = 1; round <= 2; round++) {
      bring(ALDER);
      expect(jobs()).toEqual(["Elm, Baker *"]);
    }
  });
});

describe("a job without a title at the company of the card", () => {
  it.each([["stored by 0.2.47", withoutNotes], ["stored with a note", () => {}]])("gets the one on the card, also when it is a former one, %s", (_state, leave) => {
    bringBefore(ALDER_ONLY, BIRCH_ONLY);
    leave();
    expect(jobs()).toEqual(["Alder, null", "Birch, null *"]);
    const ids = rows().map(({ id }) => id).sort();
    for (const order of [[ALDER_ONLY, BIRCH_ONLY], [ALDER_ONLY, BIRCH_ONLY], [BIRCH_ONLY, ALDER_ONLY]]) {
      bring(...order);
      expect(jobs()).toEqual(["Alder, Baker", "Birch, Driver *"]);
      expect(rows().map(({ id }) => id).sort()).toEqual(ids);
    }
  });

  it("also when the card has a department now", () => {
    bringBefore(ALDER_ONLY, BIRCH_ONLY);
    withoutNotes();
    bring(ALDER, BIRCH);
    expect(jobs()).toEqual(["Alder, Baker", "Birch, Driver *"]);
  });

  it("stays without one when it was changed in 0.2.47, because it can have been cleared there, and no second one is added", () => {
    bringBefore(ALDER_ONLY, BIRCH_ONLY);
    withoutNotesAndChanged();
    for (const file of [[ALDER_ONLY, BIRCH_ONLY], [ALDER_ONLY, BIRCH_ONLY], [ALDER, BIRCH], [ALDER, BIRCH]]) {
      bring(...file);
      expect(jobs()).toEqual(["Alder, null", "Birch, null *"]);
    }
  });

  it("stays without one when somebody cleared it, also as a former job", () => {
    bring(ALDER_ONLY);
    updateContact(ida(), { title: "" });
    for (let round = 1; round <= 2; round++) {
      bring(ALDER_ONLY, BIRCH_ONLY);
      expect(jobs()).toEqual(["Alder, null", "Birch, Driver *"]);
    }
  });

  it("stays without one beside another such job, and no third one is added", () => {
    bringBefore(ALDER_ONLY, BIRCH_ONLY);
    createContactEmployment({ contactId: ida(), orgId: jobAt("Alder").orgId, title: null, isCurrent: false, source: "import:gmail_takeout" });
    withoutNotes();
    bring(ALDER_ONLY, BIRCH_ONLY);
    expect(jobs()).toEqual(["Alder, null", "Alder, null", "Birch, Driver *"]);
  });

  it("gets it beside one without a title in the other scope", () => {
    bringBefore(ALDER_ONLY, BIRCH_ONLY);
    createContactEmployment({ contactId: ida(), orgId: jobAt("Alder").orgId, title: null, isCurrent: false, scope: "local_only", source: "import:gmail_takeout" });
    withoutNotes();
    for (let round = 1; round <= 2; round++) {
      bring(ALDER_ONLY, BIRCH_ONLY);
      expect(jobs()).toEqual(["Alder, Baker", "Alder, Baker", "Birch, Driver *"]);
    }
  });

  it.each(["manual:link_contact_to_org", "agent:enrich_contact"])("stays without one when %s stored it as a former one, and no second one is added", (source) => {
    bringBefore(BIRCH_ONLY);
    createContactEmployment({ contactId: ida(), orgId: ensureOrgByName("Alder").id, title: null, isCurrent: false, source });
    withoutNotes();
    for (let round = 1; round <= 2; round++) {
      bring(ALDER_ONLY, BIRCH_ONLY);
      expect(jobs()).toEqual(["Alder, null", "Birch, Driver *"]);
    }
  });

  it.each(["manual:link_contact_to_org", "agent:enrich_contact", "email_domain"])("gets it when %s stored it as a former one and the card makes it the current one", (source) => {
    bringBefore(BIRCH_ONLY);
    createContactEmployment({ contactId: ida(), orgId: ensureOrgByName("Alder").id, title: null, isCurrent: false, source });
    withoutNotes();
    for (let round = 1; round <= 2; round++) {
      bring(ALDER_ONLY);
      expect(jobs()).toEqual(["Alder, Baker *", "Birch, null"]);
    }
  });

  it("stays without one when it was cleared and the card makes it the current one again", () => {
    bring(ALDER_ONLY);
    updateContact(ida(), { title: "" });
    bring(BIRCH_ONLY);
    expect(jobs()).toEqual(["Alder, null", "Birch, Driver *"]);
    for (let round = 1; round <= 2; round++) {
      bring(ALDER_ONLY);
      expect(jobs()).toEqual(["Alder, null *", "Birch, Driver"]);
    }
  });

  it.each([
    ["it stays a former one", [["ORG:Alder"], ["ORG:Birch"]], [ALDER_ONLY, BIRCH_ONLY], ["Alder, null", "Birch, Driver *"], []],
    ["the card makes it the current one", [["ORG:Birch"]], [ALDER_ONLY], ["Alder, null *", "Birch, null"], ["company"]],
  ])("stays without one when an agent stored a page for it and %s", async (_what, before, cards, expected, withPage) => {
    const evidenceUrl = "https://example.com/team";
    bring(...before);
    await invokeAgentTool("enrich_contact", { contactId: ida(), employmentObservations: [{ orgName: "Alder", isCurrent: false, evidenceUrl }] });
    expect(jobs()).toEqual(["Alder, null", "Birch, null *"]);
    for (let round = 1; round <= 2; round++) {
      bring(...cards);
      expect(jobs()).toEqual(expected);
      expect(listJobPages(jobAt("Alder").metadata)).toEqual([evidenceUrl]);
      const { statements } = (await invokeAgentTool("audit_contact_evidence", { kinds: ["company", "title"], states: ["page"] })) as { statements: { kind: string }[] };
      expect(statements.map(({ kind }) => kind)).toEqual(withPage);
    }
  });

  it("stays without one while a job with a title that was set here is the current one", () => {
    bringBefore(ALDER_ONLY, BIRCH_ONLY);
    withoutNotes();
    createContactEmployment({ contactId: ida(), orgId: jobAt("Alder").orgId, title: "Chair", source: "manual:link_contact_to_org" });
    bring(ALDER_ONLY, BIRCH_ONLY);
    expect(jobs()).toEqual(["Alder, Chair *", "Alder, null", "Birch, Driver *"]);
  });

  it("stays without one while another job there is the current one", () => {
    bringBefore(ALDER_ONLY);
    createContactEmployment({ contactId: ida(), orgId: jobAt("Alder").orgId, title: null, isCurrent: false, source: "import:gmail_takeout" });
    withoutNotes();
    bring(ALDER_ONLY);
    expect(jobs()).toEqual(["Alder, Baker *", "Alder, null"]);
  });
});

it("a former job of 0.2.47 with another title stays, without a second one, when that version read no title from the card", () => {
  bringBefore(["ORG:Alder;North"], BIRCH);
  withoutNotes();
  for (let round = 1; round <= 2; round++) {
    bring(ALDER_ONLY, BIRCH);
    expect(jobs()).toEqual(["Alder, North", "Birch, Driver *"]);
  }
  // It is the job of the card, so it becomes current again.
  const { id } = jobAt("Alder");
  bring(ALDER_ONLY);
  expect(rows().filter((job) => job.isCurrent).map((job) => job.id)).toEqual([id]);
});

describe("a former job with another title stays, and the one on the card is added", () => {
  it("when 0.2.47 stored it and the card has a department", () => {
    bringBefore(["ORG:Alder;Chair"], BIRCH);
    withoutNotes();
    for (let round = 1; round <= 2; round++) {
      bring(ALDER, BIRCH);
      expect(jobs()).toEqual(["Alder, Baker", "Alder, Chair", "Birch, Driver *"]);
    }
  });

  it("when this version stored it", () => {
    bring(["ORG:Alder", "TITLE:Chair"], BIRCH_ONLY);
    for (let round = 1; round <= 2; round++) {
      bring(ALDER_ONLY, BIRCH_ONLY);
      expect(jobs()).toEqual(["Alder, Baker", "Alder, Chair", "Birch, Driver *"]);
    }
  });
});

it("a rejected company with a comma in its name stays away, also when 0.2.47 stored it", async () => {
  const lines = ["ORG:Alder\\, Inc.;Sales", "TITLE:Baker"];
  bringBefore(lines);
  withoutNotes();
  await invokeAgentTool("unlink_contact_from_org", { contactId: ida(), orgId: findOrgByName("Alder\\, Inc.")!.id, reason: "Another Ida Reed works there" });
  for (let round = 1; round <= 2; round++) {
    expect(bring(lines)).toMatchObject({ rejectedCompanies: 1 });
    expect(rows()).toEqual([]);
  }
});
