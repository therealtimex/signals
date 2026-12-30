/** A contact research run whose report has a search with the contact's own number or address (#743). */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/contacts/[id]/web-research/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { createContactChannel, listContactChannels } from "@/lib/db/queries/contact-channels";
import { createContact } from "@/lib/db/queries/contacts";
import { createIdentity } from "@/lib/db/queries/identities";
import { getSystemTemplateByName } from "@/lib/db/queries/workflow-templates";
import { createWorkflowRun, getWorkflowRun } from "@/lib/db/queries/workflows";
import { CONTACT_WEB_RESEARCH_TEMPLATE_NAME, seedTemplates } from "@/lib/db/seed-templates";
import * as workflowEvents from "@/lib/webhooks/workflow-events";
import { buildContactWebResearchTemplateConfig } from "@/lib/workflows/contact-web-research";
import { resetCoreTables } from "@/test/db";

const PROFILE = "https://www.linkedin.com/in/robin-sample/";
const CLEAN = "https://www.google.com/search?q=Robin%20Sample%20Acme";
const search = (query: string) => `https://www.google.com/search?q=${encodeURIComponent(query)}`;
const CODE = "private_identifier_in_search";
const VALUE = /5550100222|010 0222|010%200222|robin(@|%40|%2540)example/i;

beforeEach(() => {
  resetCoreTables();
  seedTemplates();
  vi.stubGlobal("fetch", async () => { throw new Error("no network in this test"); });
  return () => { vi.unstubAllGlobals(); vi.restoreAllMocks(); };
});

function setup(name = "Robin Sample") {
  const person = createContact({ name });
  const run = createWorkflowRun({
    templateId: getSystemTemplateByName(CONTACT_WEB_RESEARCH_TEMPLATE_NAME)!.id,
    workflowType: "enrich", status: "running",
    config: JSON.stringify({ ...buildContactWebResearchTemplateConfig(), contactId: person.id }),
  });
  return { person, runId: run.id };
}

async function report(runId: string, contactId: string, result: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const emit = vi.spyOn(workflowEvents, "emitWorkflowCompletedEvent");
  const answer = await invokeAgentTool("complete_workflow_run", {
    runId, status: "completed", ...extra,
    result: {
      fieldsUpdated: [], unresolvedFields: [], identityLinked: false, verifiedProfileUrls: [PROFILE], emailsObserved: 0, experiencesUpserted: 0,
      profileSectionsInspected: ["linkedin_about", "linkedin_experience"], partial: false, ...result,
    },
  }) as Record<string, unknown>;
  const run = getWorkflowRun(runId)!;
  const state = await (await GET(new Request("http://localhost") as never, { params: Promise.resolve({ id: contactId }) })).json();
  return { answer, run, state, errors: JSON.parse(run.errors ?? "[]") as string[], everything: JSON.stringify([answer, run, state, emit.mock.calls]) };
}

describe("a reported search with the contact's own number or address", () => {
  it.each([
    ["a phone number", (id: string) => createContactChannel({ contactId: id, channelType: "phone", value: "+15550100222", source: "test" }), search("+1 555 010 0222")],
    ["a private email address", (id: string) => createContactChannel({ contactId: id, channelType: "email", value: "robin@example.com", source: "test", scope: "local_only" }), search("robin@example.com")],
    ["the number of a WhatsApp account", (id: string) => createIdentity({ contactId: id, platform: "whatsapp", platformUserId: "15550100222@s.whatsapp.net" }), "https://wa.me/15550100222"],
  ])("with %s: partial and one error, without the value anywhere", async (_name, store, address) => {
    const { person, runId } = setup();
    store(person.id);

    const { answer, run, state, errors, everything } = await report(runId, person.id, { visitedUrls: [PROFILE, address], message: `Searched ${address}` }, { summary: `Opened ${address}` });

    expect(answer).toMatchObject({ success: true, status: "completed" });
    expect(run.status).toBe("completed");
    expect(errors).toEqual([CODE]);
    expect(JSON.parse(run.result!)).toMatchObject({ partial: true, visitedUrls: [PROFILE, expect.stringContaining("removed")] });
    expect(state).toMatchObject({ status: "partial", hasPrivateSearch: true });
    expect(everything).not.toMatch(VALUE);
  });

  it.each([
    '"+1 555 010 0222"', "Robin Sample +1 555 010 0222", "Robin Sample (555) 010-0222", '"Robin Sample" "Acme" 15550100222',
    '"robin@example.com" linkedin', "Robin Sample robin@example.com",
  ])("notices the search %s, written with its spaces and quotes", async (query) => {
    const { person, runId } = setup();
    createContactChannel({ contactId: person.id, channelType: "phone", value: "+15550100222", source: "test" });
    createContactChannel({ contactId: person.id, channelType: "email", value: "robin@example.com", source: "test" });

    const { state, errors, everything } = await report(runId, person.id, { visitedUrls: [`https://www.google.com/search?q=${query}`] });

    expect(errors).toEqual([CODE]);
    expect(state).toMatchObject({ status: "partial", visitedUrls: ["https://www.google.com/search?q=removed"] });
    expect(everything).not.toMatch(VALUE);
  });

  it("notices it for a contact that was merged while the run was at work", async () => {
    const { person, runId } = setup();
    const survivor = createContact({ name: "Robin A. Sample" });
    createContactChannel({ contactId: person.id, channelType: "phone", value: "+15550100222", source: "test" });
    mergeContacts({ primaryContactId: survivor.id, secondaryContactIds: [person.id] });

    const { errors, everything } = await report(runId, person.id, { visitedUrls: [search("15550100222")] });

    expect(errors).toEqual([CODE]);
    expect(everything).not.toMatch(VALUE);
  });

  it("notices a number that stood in the name of the merged contact alone", async () => {
    const { person, runId } = setup("+1 555 010 0222");
    mergeContacts({ primaryContactId: createContact({ name: "Robin Sample" }).id, secondaryContactIds: [person.id] });

    const { run, errors } = await report(runId, person.id, { visitedUrls: [search("15550100222")] });

    expect(errors).toEqual([CODE]);
    expect(run.result).not.toMatch(VALUE);
  });

  it.each(["Robin 2019-2024 +1 555 010 0222", "Robin 2019-2024 (+1 555 010 0222)"])("reads the number and not the years in the name %s", async (name) => {
    const { person, runId } = setup(name);
    expect((await report(runId, person.id, { visitedUrls: ["https://www.google.com/search?q=2019-2024"] })).errors).toEqual([]);
    expect((await report(runId, person.id, { visitedUrls: [search("15550100222")] })).errors).toEqual([CODE]);
  });

  it.each(["robin+news@example.com", "Robin <robin+news@example.com>"])("reads the address in the name %s", async (name) => {
    const { person, runId } = setup(name);

    const { run, errors } = await report(runId, person.id, { visitedUrls: [search("robin+news@example.com")] });

    expect(errors).toEqual([CODE]);
    expect(run.result).not.toContain("news");
  });

  it.each([
    ["visitedUrls", "Google: ", "https://www.google.com/search?q=15550100222"],
    ["blockedUrls", "captcha:", "https://www.google.com/search?q=15550100222"],
    ["visitedUrls", "view-source:", "https://www.google.com/search?q=15550100222"],
    ["visitedUrls", "", "https://acme.example/search.php?q=15550100222"],
    ["visitedUrls", "", "https://acme.example/search#q=15550100222"],
  ])("notices an entry of %s that begins with \"%s\": %s", async (field, label, address) => {
    const { person, runId } = setup("+1 555 010 0222");

    const { run, errors } = await report(runId, person.id, { visitedUrls: [PROFILE], [field]: [label + address] });

    expect(errors).toContain(CODE);
    expect(JSON.parse(run.result!)).toMatchObject({ partial: true, [field]: [label + address.replace("15550100222", "removed").replace("#q=removed", "")] });
  });

  it("takes the value out of every field for addresses, with quotes and spaces, too", async () => {
    const { person, runId } = setup("+1 555 010 0222");
    const address = 'https://www.google.com/search?q="+1 555 010 0222"', cut = "https://www.google.com/search?q=removed";

    const { run, errors } = await report(runId, person.id, { visitedUrls: [PROFILE], evidenceUrl: address, items: [{ sourceUrl: address, searchUrls: [address] }] });

    expect(errors).toEqual([]);
    expect(JSON.parse(run.result!)).toMatchObject({ evidenceUrl: cut, items: [{ sourceUrl: cut, searchUrls: [cut] }] });
  });

  it("takes the value out of the names of the report's own entries", async () => {
    const { person, runId } = setup();
    createContactChannel({ contactId: person.id, channelType: "phone", value: "+15550100222", source: "test" });
    createContactChannel({ contactId: person.id, channelType: "email", value: "robin@example.com", source: "test" });

    const { run, everything } = await report(runId, person.id, {
      visitedUrls: [PROFILE], "https://www.google.com/search?q=15550100222": "3 results", "mailto:robin@example.com": "found", note: "kept",
    });

    expect(JSON.parse(run.result!)).toMatchObject({ "https://www.google.com/search?q=removed": "3 results", "mailto:removed": "found", note: "kept", visitedUrls: [PROFILE] });
    expect(everything).not.toMatch(VALUE);
  });

  it("notices it in the address of a CAPTCHA page, and in an error that the agent wrote", async () => {
    const { person, runId } = setup("+1 555 010 0222");
    const captcha = `https://www.google.com/sorry/index?continue=${encodeURIComponent(search("+1 555 010 0222"))}`;

    const { errors, everything } = await report(runId, person.id, { visitedUrls: [captcha] }, { errors: [`source_blocked:${captcha}`] });

    expect(errors).toEqual(["source_blocked:https://www.google.com/sorry/index?continue=removed", CODE]);
    expect(everything.replaceAll("+1 555 010 0222", "")).not.toMatch(VALUE);
  });

  it("is kept by a later report of the same run", async () => {
    const { person, runId } = setup();
    createContactChannel({ contactId: person.id, channelType: "phone", value: "+15550100222", source: "test" });
    await report(runId, person.id, { visitedUrls: [search("15550100222")] });

    const later = await report(runId, person.id, { visitedUrls: [CLEAN] });

    expect(later.errors).toContain(CODE);
    expect(JSON.parse(later.run.result!)).toMatchObject({ partial: true });
    expect(later.everything).not.toMatch(VALUE);
  });

  it("is noted in the report of a failed run, too", async () => {
    const { person, runId } = setup();
    createContactChannel({ contactId: person.id, channelType: "phone", value: "+15550100222", source: "test" });

    const failed = await report(runId, person.id, { visitedUrls: [search("15550100222")] }, { status: "failed" });

    expect(failed.run.status).toBe("failed");
    expect(failed.errors).toContain(CODE);
    expect(failed.everything).not.toMatch(VALUE);
  });

  it("takes the value out of what an earlier report stored", async () => {
    const { person, runId } = setup();
    await report(runId, person.id, { visitedUrls: [CLEAN], serpCandidates: [{ url: "https://acme.example/15550100222", totalScore: 70, reason: "Name" }] });
    expect(getWorkflowRun(runId)!.result).toMatch(VALUE);
    createContactChannel({ contactId: person.id, channelType: "phone", value: "+15550100222", source: "test" });

    const later = await report(runId, person.id, { visitedUrls: [CLEAN] });
    expect(later.everything).not.toMatch(VALUE);
    expect(later.state.serpCandidates).toMatchObject([{ url: "https://acme.example/removed" }]);
    // The page was no search.
    expect(later.errors).toEqual([]);
  });
});

describe("a run without such a search", () => {
  it("stays complete, with every address as reported, also a long list", async () => {
    const { person, runId } = setup("Robin 2019-2024");
    createContactChannel({ contactId: person.id, channelType: "phone", value: "+15550100222", source: "test" });
    // A public handle is no private value, although it has digits.
    createIdentity({ contactId: person.id, platform: "linkedin", platformUserId: "robin-sample-12345678", platformHandle: "robin-sample-12345678" });
    const pages = [PROFILE, CLEAN, "https://www.linkedin.com/in/robin-sample-12345678/", search("robin-sample-12345678"), "https://acme.example/2019/2024/team", ...Array.from({ length: 200 }, (_, page) => `https://acme.example/${page}`)];

    const { run, state, errors } = await report(runId, person.id, { visitedUrls: pages });

    expect(errors).toEqual([]);
    expect(JSON.parse(run.result!)).toMatchObject({ partial: false, visitedUrls: pages });
    expect(state).toMatchObject({ status: "succeeded", visitedUrls: pages });
    expect(state).not.toHaveProperty("hasPrivateSearch");
  });

  const setupWithBoth = () => {
    const { person, runId } = setup();
    createContactChannel({ contactId: person.id, channelType: "phone", value: "+15550100222", source: "test" });
    createContactChannel({ contactId: person.id, channelType: "email", value: "robin@example.com", source: "test" });
    return { person, runId };
  };

  it.each([
    ["Phone from https://acme.example/contact: +1 555 010 0222"],
    ["See https://acme.example/contact +1 555 010 0222"],
    ["See https://acme.example/contact (555) 010-0222"],
    ["Found at https://acme.example/team, +1 555 010 0222"],
    ["From [page](https://acme.example/contact) +1 555 010 0222, robin@example.com"],
    ["Opened https://www.google.com/search?q=Robin%20Sample 555 010 0222 was on the page"],
    ["Opened https://acme.example/search/ 555-010-0222"],
    ['{"page":"https://acme.example/team","phone":"15550100222"}'],
    ["(see https://acme.example/15550100222).", "(see https://acme.example/removed)."],
    ['<a href="https://acme.example/15550100222">', '<a href="https://acme.example/removed">'],
    ["The website links to https://wa.me/15550100222.", "The website links to https://wa.me/removed."],
    ["Searched https://www.google.com/search?q=15550100222, then stopped", "Searched https://www.google.com/search?q=removed, then stopped"],
  ])("keeps the words around an address in the text %s, and doesn't count it", async (words, stored = words) => {
    const { person, runId } = setupWithBoth();

    const { run, errors, state } = await report(runId, person.id, { visitedUrls: [PROFILE], message: words }, { summary: words });

    expect(errors).toEqual([]);
    expect(state).toMatchObject({ status: "succeeded", message: stored });
    expect(JSON.parse(run.result!)).toMatchObject({ message: stored, summary: stored, partial: false });
  });

  it.each([
    "https://wa.me/15550100222", "https://acme.example/search/15550100222", "https://www.google.com/url?q=https://acme.example/contact?tel=15550100222",
  ])("doesn't count %s, which the agent only found", async (url) => {
    const { person, runId } = setupWithBoth();

    const { run, errors, state } = await report(runId, person.id, {
      visitedUrls: [PROFILE], verifiedProfileUrls: [PROFILE, url], serpCandidates: [{ url, totalScore: 10, reason: `Link to ${url}` }], pageNotes: { [url]: "a link" },
    });

    expect(errors).toEqual([]);
    expect(state).toMatchObject({ status: "succeeded", serpCandidates: [{ url: expect.stringContaining("removed") }] });
    expect(run.result).not.toMatch(VALUE);
  });

  it("doesn't count an opened page with a published address in its own address", async () => {
    const { person, runId } = setupWithBoth();
    const pages = ["https://calendar.google.com/calendar/embed?src=robin@example.com", "https://sites.google.com/view/15550100222", "https://acme.example/contact?tel=15550100222"];

    const { run, errors } = await report(runId, person.id, { visitedUrls: pages });

    expect(errors).toEqual([]);
    expect(run.result).not.toMatch(VALUE);
  });

  it("still counts a published address whose page has it in its own address (#385)", async () => {
    const { person, runId } = setup();
    const page = "https://acme.example/team?mail=robin@example.com";
    await invokeAgentTool("enrich_contact", {
      contactId: person.id, observedEmails: [{ address: "robin@example.com", evidenceUrl: page, evidenceText: "Robin Sample, robin@example.com" }],
    });
    expect(listContactChannels(person.id)).toHaveLength(1);

    const { answer, errors } = await report(runId, person.id, { visitedUrls: [PROFILE], emailPagesVisited: [page] });

    expect(errors).toEqual([]);
    expect(answer.emailDiscovery).toEqual({ outcome: "verified_public", pages: ["https://acme.example/team?mail=removed"] });
  });
});
