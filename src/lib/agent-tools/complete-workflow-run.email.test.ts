/** The outcome of the search for a business email, from the agent's report to the API and the run (#385). */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/agent-tools/invoke/route";
import { GET } from "@/app/api/contacts/[id]/web-research/route";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { updateEmailCandidate } from "@/lib/contacts/email-verification/candidates";
import { db } from "@/lib/db/client";
import { createContactChannel, listContactChannels } from "@/lib/db/queries/contact-channels";
import { createContactEmployment } from "@/lib/db/queries/contact-employments";
import { createContact } from "@/lib/db/queries/contacts";
import { createOrg } from "@/lib/db/queries/orgs";
import { getSystemTemplateByName } from "@/lib/db/queries/workflow-templates";
import { createWorkflowRun, getWorkflowRun } from "@/lib/db/queries/workflows";
import { contactChannels, contactEmailCandidates, orgEmailPatterns, orgs } from "@/lib/db/schema";
import { CONTACT_WEB_RESEARCH_TEMPLATE_NAME, seedTemplates } from "@/lib/db/seed-templates";
import { resolveEmailVerificationSettings } from "@/lib/settings/email-verification-settings";
import { buildContactWebResearchTemplateConfig } from "@/lib/workflows/contact-web-research";
import { resetCoreTables } from "@/test/db";

vi.mock("node:dns/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:dns/promises")>()),
  resolveMx: vi.fn(async () => { throw new Error("no name lookups in this test"); }),
}));

const PROFILE = "https://www.linkedin.com/in/jordan-lee/";
const TEAM = "https://acme.example/team";
const REPORT = {
  fieldsUpdated: [], unresolvedFields: [], identityLinked: false, verifiedProfileUrls: [PROFILE],
  profileSectionsInspected: ["linkedin_about", "linkedin_experience"], emailsObserved: 0, experiencesUpserted: 0,
  visitedUrls: [PROFILE],
};
type Answer = Record<string, unknown> & { emailDiscovery?: { outcome: string; pages: string[] } };

beforeEach(() => {
  resetCoreTables();
  vi.stubGlobal("fetch", async () => { throw new Error("no network in this test"); });
  return () => { vi.unstubAllGlobals(); };
});

function setup(options: { orgScope?: "local_only"; pattern?: boolean } = {}) {
  seedTemplates();
  const person = createContact({ name: "Jordan Lee" });
  const colleague = createContact({ name: "Kim Park" });
  const org = createOrg({ name: "Acme", domain: "acme.example" });
  for (const contact of [person, colleague]) createContactEmployment({ contactId: contact.id, orgId: org.id, source: "test" });
  if (options.orgScope) db.update(orgs).set({ scope: options.orgScope }).where(eq(orgs.id, org.id)).run();
  if (options.pattern !== false) {
    db.insert(orgEmailPatterns).values({
      id: nanoid(), orgId: org.id, pattern: "{first}", rank: 1, confidence: "medium", score: 1, matchCount: 2,
      sampleCount: 2, isSelected: true, source: "manual:override", evaluatedAt: 1,
    }).run();
  }
  const run = createWorkflowRun({
    templateId: getSystemTemplateByName(CONTACT_WEB_RESEARCH_TEMPLATE_NAME)!.id,
    workflowType: "enrich", status: "running",
    config: JSON.stringify({ ...buildContactWebResearchTemplateConfig(), contactId: person.id }),
  });
  return { person, colleague, org, runId: run.id };
}

const complete = async (runId: string, result: Record<string, unknown> = {}) =>
  await invokeAgentTool("complete_workflow_run", { runId, status: "completed", result: { ...REPORT, ...result } }) as Answer;
const api = async (contactId: string) =>
  await (await GET(new Request("http://localhost") as never, { params: Promise.resolve({ id: contactId }) })).json();
const observe = (contactId: string, address = "jordan@acme.example", evidenceUrl = TEAM) =>
  invokeAgentTool("enrich_contact", {
    contactId, observedEmails: [{ address, evidenceUrl, evidenceText: `Jordan Lee, ${address}` }],
  });

async function predict({ person, org }: ReturnType<typeof setup>) {
  await invokeAgentTool("get_org_email_intelligence", { orgId: org.id });
  await invokeAgentTool("generate_org_email_candidates", { orgId: org.id, contactIds: [person.id] });
  return db.select().from(contactEmailCandidates).all();
}
const emails = (contactId: string) => listContactChannels(contactId).filter((channel) => channel.channelType === "email");

async function probe(candidateId: string, catchAll: "yes" | "no" | "unknown") {
  const settings = resolveEmailVerificationSettings();
  const random = { yes: "accepted", no: "rejected", unknown: "inconclusive" } as const;
  await updateEmailCandidate(candidateId, { action: "probe", actor: "agent" }, {
    settings: () => ({ ...settings, smtpProbeEnabled: { ...settings.smtpProbeEnabled, effectiveValue: true } }),
    mxResolver: async () => [{ exchange: "mx.acme.example", priority: 1 }],
    probe: async (address) => ({ outcome: address.startsWith("signals-probe-") ? random[catchAll] : "accepted" }),
  });
}

describe("the outcome of the search for a business email", () => {
  it("published address: stored with the page as evidence, in the answer, the run and the API", async () => {
    const { person, runId } = setup();
    await observe(person.id);
    const answer = await complete(runId, { emailPagesVisited: [TEAM] });
    const expected = { outcome: "verified_public", pages: [TEAM] };
    expect(answer).toMatchObject({ status: "completed", emailDiscovery: expected });
    const stored = JSON.parse(getWorkflowRun(runId)!.result!);
    expect(stored.emailDiscovery).toEqual(expected);
    expect(stored).not.toHaveProperty("emailPagesVisited");
    expect(await api(person.id)).toMatchObject({ status: "succeeded", emailDiscovery: expected });
    expect(emails(person.id)).toEqual([expect.objectContaining({ value: "jordan@acme.example", isVerified: false })]);
    expect(JSON.stringify([answer.emailDiscovery, await api(person.id)])).not.toContain("jordan@acme.example");
  });

  it("candidate only: predicted for this contact, not for the colleague, and no channel", async () => {
    const all = setup();
    expect(await predict(all)).toEqual([expect.objectContaining({ contactId: all.person.id, status: "predicted" })]);
    expect((await complete(all.runId, { emailPagesVisited: [TEAM] })).emailDiscovery?.outcome).toBe("candidate_only");
    expect(emails(all.person.id)).toEqual([]);
    const listed = await invokeAgentTool("list_email_candidates", { contactId: all.person.id }) as { data: unknown[] };
    expect(listed.data).toEqual([expect.objectContaining({ sendable: false })]);
  });

  it("verified by a page through update_email_candidate: promoted to a channel", async () => {
    const all = setup();
    const [candidate] = await predict(all);
    await invokeAgentTool("update_email_candidate", { candidateId: candidate!.id, action: "verify", evidenceUrl: TEAM });
    expect((await complete(all.runId, { emailPagesVisited: [TEAM] })).emailDiscovery?.outcome).toBe("verified_candidate");
    expect(emails(all.person.id)).toEqual([expect.objectContaining({ value: "jordan@acme.example", isVerified: true })]);
  });

  it.each([["no", "verified_candidate", 1], ["yes", "candidate_only", 0], ["unknown", "candidate_only", 0]] as const)(
    "mailbox check, catch-all %s: %s", async (catchAll, outcome, channels) => {
      const all = setup();
      const [candidate] = await predict(all);
      await probe(candidate!.id, catchAll);
      expect((await complete(all.runId, { emailPagesVisited: [TEAM] })).emailDiscovery?.outcome).toBe(outcome);
      expect(emails(all.person.id)).toHaveLength(channels);
    });

  it("an existing verified address is kept, and the run doesn't claim it", async () => {
    const { person, runId } = setup({ pattern: false });
    createContactChannel({
      contactId: person.id, channelType: "email", value: "lee@old.example", isPrimary: true, isVerified: true, source: "test",
    });
    expect((await complete(runId, { emailPagesVisited: [TEAM] })).emailDiscovery?.outcome).toBe("not_found");
    expect(emails(person.id)).toEqual([expect.objectContaining({ value: "lee@old.example", isPrimary: true, isVerified: true })]);
  });

  it("no address: the run is a success, also when the agent lists email as missing", async () => {
    const { person, runId } = setup({ pattern: false });
    const answer = await complete(runId, { emailPagesVisited: [TEAM], unresolvedFields: ["email"] });
    expect(answer).toMatchObject({ status: "completed", emailDiscovery: { outcome: "not_found", pages: [TEAM] } });
    expect(await api(person.id)).toMatchObject({ status: "succeeded", unresolvedFields: ["email"] });
  });

  it("another missing field still makes the state partial", async () => {
    const { person, runId } = setup();
    await complete(runId, { unresolvedFields: ["email", "sameAs"] });
    expect(await api(person.id)).toMatchObject({ status: "partial" });
  });

  it("an invalid candidate, a former employer's and one found invalid don't count", async () => {
    const all = setup();
    const [candidate] = await predict(all);
    await invokeAgentTool("update_email_candidate", { candidateId: candidate!.id, action: "invalidate" });
    expect((await complete(all.runId, { emailPagesVisited: [TEAM] })).emailDiscovery?.outcome).toBe("not_found");
    db.update(contactEmailCandidates).set({ status: "predicted" }).run();
    expect((await complete(all.runId, { emailPagesVisited: [TEAM] })).emailDiscovery?.outcome).toBe("candidate_only");
    await invokeAgentTool("unlink_contact_from_org", { orgId: all.org.id, contactId: all.person.id, mode: "mark_former" });
    expect((await complete(all.runId, { emailPagesVisited: [TEAM] })).emailDiscovery?.outcome).toBe("not_found");
  });

  it("not attempted: nothing inspected, or the person isn't confirmed", async () => {
    const all = setup({ pattern: false });
    expect((await complete(all.runId, { profileSectionsInspected: ["linkedin_experience"] })).emailDiscovery)
      .toEqual({ outcome: "not_attempted", pages: [] });
    await observe(all.person.id);
    const ambiguous = await complete(all.runId, { ambiguous: true, verifiedProfileUrls: [], emailPagesVisited: [TEAM] });
    expect(ambiguous.emailDiscovery?.outcome).toBe("not_attempted");
    expect(await api(all.person.id)).toMatchObject({ status: "partial", ambiguous: true });
  });

  it("a stored candidate counts, also when no page was opened", async () => {
    const all = setup();
    await predict(all);
    expect((await complete(all.runId, { profileSectionsInspected: [], emailPagesVisited: [] })).emailDiscovery)
      .toEqual({ outcome: "candidate_only", pages: [] });
  });

  it("verifying a candidate keeps the primary address", async () => {
    const all = setup();
    createContactChannel({
      contactId: all.person.id, channelType: "email", value: "lee@old.example", isPrimary: true, isVerified: true, source: "test",
    });
    const [candidate] = await predict(all);
    await invokeAgentTool("update_email_candidate", { candidateId: candidate!.id, action: "verify", evidenceUrl: TEAM });
    const kept = emails(all.person.id).map(({ value, isPrimary, isVerified }) => ({ value, isPrimary, isVerified }));
    expect(kept).toHaveLength(2);
    expect(kept).toEqual(expect.arrayContaining([
      { value: "lee@old.example", isPrimary: true, isVerified: true },
      { value: "jordan@acme.example", isPrimary: false, isVerified: true },
    ]));
  });

  it("drops an outcome from the agent, and accepts pages in another form as left out", async () => {
    const { person, runId } = setup({ pattern: false });
    const answer = await complete(runId, {
      emailDiscovery: { outcome: "verified_public", pages: ["https://made-up.example"] }, emailPagesVisited: "none",
    });
    expect(answer).toMatchObject({ status: "completed", emailDiscovery: { outcome: "not_found", pages: [] } });
    expect((await api(person.id)).emailDiscovery).toEqual({ outcome: "not_found", pages: [] });
  });

  it("leaves out single entries that are no web address", async () => {
    const { person, runId } = setup();
    await observe(person.id);
    expect((await complete(runId, { emailPagesVisited: ["acme.example/contact", 5, TEAM] })).emailDiscovery)
      .toEqual({ outcome: "verified_public", pages: [TEAM] });
  });

  it("a second report is judged again, with the pages of the first", async () => {
    const { person, runId } = setup({ pattern: false });
    const other = "https://acme.example/contact";
    const first = await invokeAgentTool("complete_workflow_run", {
      runId, status: "failed", result: { ...REPORT, verifiedProfileUrls: [], profileSectionsInspected: [], visitedUrls: [] },
    }) as Answer;
    expect(first.emailDiscovery).toEqual({ outcome: "not_attempted", pages: [] });
    expect((await complete(runId, { emailPagesVisited: [TEAM] })).emailDiscovery).toEqual({ outcome: "not_found", pages: [TEAM] });
    await observe(person.id);
    const last = { outcome: "verified_public", pages: [TEAM, other] };
    expect((await complete(runId, { emailPagesVisited: [other] })).emailDiscovery).toEqual(last);
    expect((await api(person.id)).emailDiscovery).toEqual(last);
  });

  it.each([
    ["without pages", {}],
    ["with an empty list", { emailPagesVisited: [] }],
    ["about nobody confirmed", { ambiguous: true, verifiedProfileUrls: [] }],
  ])("a later report %s keeps what was found", async (_name, later) => {
    const { person, runId } = setup();
    await observe(person.id);
    const found = { outcome: "verified_public", pages: [TEAM] };
    await complete(runId, { emailPagesVisited: [TEAM] });
    expect((await complete(runId, { profileSectionsInspected: [], ...later })).emailDiscovery).toEqual(found);
    expect((await api(person.id)).emailDiscovery).toEqual(found);
  });

  it("a later report without a search follows the candidates as they are now", async () => {
    const all = setup();
    const [candidate] = await predict(all);
    const later = { profileSectionsInspected: [], ambiguous: true, verifiedProfileUrls: [] };
    expect((await complete(all.runId, { emailPagesVisited: [TEAM] })).emailDiscovery?.outcome).toBe("candidate_only");
    expect((await complete(all.runId, later)).emailDiscovery?.outcome).toBe("candidate_only");
    await invokeAgentTool("update_email_candidate", { candidateId: candidate!.id, action: "invalidate" });
    expect((await complete(all.runId, later)).emailDiscovery).toEqual({ outcome: "not_found", pages: [TEAM] });
  });

  it("three reports: the pages of the one before count, and a saved page of the email step", async () => {
    const x = { verifiedProfileUrls: ["https://x.com/jordanlee"], visitedUrls: ["https://x.com/jordanlee"] };
    const { person, runId } = setup({ pattern: false });
    await observe(person.id, "jordan@home.example", PROFILE);
    const outcomes = [];
    for (const report of [{}, x, x]) outcomes.push((await complete(runId, report)).emailDiscovery?.outcome);
    expect(outcomes).toEqual(["verified_public", "verified_public", "not_found"]);

    resetCoreTables();
    const step = setup({ pattern: false });
    await observe(step.person.id);
    for (const report of [{ emailPagesVisited: [TEAM] }, x, x]) {
      expect((await complete(step.runId, report)).emailDiscovery).toEqual({ outcome: "verified_public", pages: [TEAM] });
    }
  });

  it("goes through the route that agents call", async () => {
    const { person, runId } = setup();
    await observe(person.id);
    const response = await POST(new NextRequest("http://localhost/api/agent-tools/invoke", {
      method: "POST", headers: { "content-type": "application/json", host: "localhost" },
      body: JSON.stringify({
        tool: "complete_workflow_run", input: { runId, status: "completed", result: { ...REPORT, emailPagesVisited: [TEAM] } },
      }),
    }));
    expect(response.status).toBe(200);
    expect(JSON.stringify(await response.json())).toContain('"emailDiscovery":{"outcome":"verified_public","pages":["https://acme.example/team"]}');
  });

  it("another kind of run has no outcome", async () => {
    setup();
    const run = createWorkflowRun({ workflowType: "agent", status: "running", config: "{}" });
    expect(await complete(run.id, { emailPagesVisited: [TEAM] })).not.toHaveProperty("emailDiscovery");
    expect(JSON.parse(getWorkflowRun(run.id)!.result!)).toMatchObject({ emailPagesVisited: [TEAM] });
  });
});

describe("which stored address counts as published on a page of the run", () => {
  it.each([
    ["http instead of https", "http://acme.example/team"],
    ["www", "https://www.acme.example/team"],
    ["a slash at the end", "https://acme.example/team/"],
    ["a place on the page", "https://acme.example/team#jordan"],
    ["upper case in the host", "https://ACME.example/team"],
  ])("the same page: %s", async (_name, page) => {
    const { person, runId } = setup({ pattern: false });
    await observe(person.id);
    expect((await complete(runId, { emailPagesVisited: [page] })).emailDiscovery?.outcome).toBe("verified_public");
  });

  it.each([
    ["another path on the same host", "https://acme.example/contact"],
    ["a path below it", "https://acme.example/team/kim"],
    ["another query", "https://acme.example/team?page=2"],
    ["another host", "https://acme.example.net/team"],
    ["a page named in the fragment", "https://acme.example/team#/kim"],
  ])("another page: %s", async (_name, page) => {
    const { person, runId } = setup({ pattern: false });
    await observe(person.id);
    expect((await complete(runId, { emailPagesVisited: [page] })).emailDiscovery?.outcome).toBe("not_found");
  });

  it.each([
    "https://www.google.com/search?q=jordan", "https://duckduckgo.com/?q=jordan", "https://search.brave.com/search?q=jordan",
    "https://search.yahoo.com/search?p=jordan", "https://www.linkedin.com/authwall?x=1",
  ])(
    "a search or login page isn't evidence: %s", async (page) => {
      const { person, runId } = setup({ pattern: false });
      await observe(person.id, "jordan@acme.example", page);
      expect((await complete(runId, { emailPagesVisited: [page] })).emailDiscovery?.outcome).toBe("not_found");
    });

  it("a page named in the fragment is a page of its own", async () => {
    const { person, runId } = setup({ pattern: false });
    await observe(person.id, "jordan@acme.example", "https://acme.example/#/team");
    const other = await complete(runId, { emailPagesVisited: ["https://acme.example/#/contact"] });
    expect(other.emailDiscovery).toEqual({ outcome: "not_found", pages: ["https://acme.example/#/contact"] });
    expect((await complete(runId, { emailPagesVisited: ["https://acme.example/#/team"] })).emailDiscovery?.outcome).toBe("verified_public");
  });

  it("the verified LinkedIn profile counts without a page of the email step", async () => {
    const { person, runId } = setup({ pattern: false });
    await observe(person.id, "jordan@home.example", PROFILE.replace("www.", "vn."));
    expect((await complete(runId)).emailDiscovery).toEqual({ outcome: "verified_public", pages: [] });
  });
});

describe("private entries", () => {
  it.each([
    ["the predicted address", { value: "jordan@acme.example" }],
    ["another one", { value: "jl@acme.example" }],
    ["another one, verified", { value: "jl@acme.example", isVerified: true }],
  ])("a private address and a selected pattern give the same outcome as no address: %s", async (_name, entry) => {
    const none = setup();
    await predict(none);
    const expected = (await complete(none.runId, { emailPagesVisited: [TEAM] })).emailDiscovery;
    expect(expected?.outcome).toBe("candidate_only");

    resetCoreTables();
    const all = setup();
    createContactChannel({ contactId: all.person.id, channelType: "email", scope: "local_only", source: "test", ...entry });
    await predict(all);
    expect((await complete(all.runId, { emailPagesVisited: [TEAM] })).emailDiscovery).toEqual(expected);
  });

  it("a private address and a candidate at a private company don't count", async () => {
    const none = setup({ pattern: false });
    const nothing = (await complete(none.runId, { emailPagesVisited: [TEAM] })).emailDiscovery;
    expect(nothing?.outcome).toBe("not_found");

    resetCoreTables();
    const channel = setup({ pattern: false });
    await observe(channel.person.id);
    db.update(contactChannels).set({ scope: "local_only" }).run();
    expect((await complete(channel.runId, { emailPagesVisited: [TEAM] })).emailDiscovery).toEqual(nothing);

    resetCoreTables();
    const company = setup({ orgScope: "local_only" });
    expect(await predict(company)).toHaveLength(1);
    expect((await complete(company.runId, { emailPagesVisited: [TEAM] })).emailDiscovery).toEqual(nothing);
  });
});

describe("the stored outcome and its pages", () => {
  it("keeps only web pages, each once, without login data and without a place on the page", async () => {
    const { person, runId } = setup({ pattern: false });
    await complete(runId, { emailPagesVisited: ["mailto:jordan@acme.example", "https://me:secret@acme.example/team#top", TEAM] });
    expect((await api(person.id)).emailDiscovery.pages).toEqual([TEAM]);
  });

  it("keeps the last 20 pages", async () => {
    const { runId } = setup({ pattern: false });
    const pages = Array.from({ length: 25 }, (_, index) => `https://acme.example/${index}`);
    expect((await complete(runId, { emailPagesVisited: pages })).emailDiscovery?.pages).toEqual(pages.slice(5));
  });
});

describe("a missing email address in unresolvedFields", () => {
  const stateFor = async (unresolvedFields: string[]) => {
    const { person, runId } = setup({ pattern: false });
    await complete(runId, { emailPagesVisited: [TEAM], unresolvedFields });
    return (await api(person.id)).status;
  };

  it.each([
    "email", "Email", "e-mail", "emails", "email address", "email_addresses", "business email", "business_email", "work-email",
    "published email", "public email", "contact email", "primary email", "Email (not published)",
  ])("alone doesn't make the result partial: %s", async (field) => {
    expect(await stateFor([field])).toBe("succeeded");
  });

  it.each(["phone", "email provider", "experience (email)", "no email or phone", "emailed"])("another field does: %s", async (field) => {
    expect(await stateFor(["email", field])).toBe("partial");
  });
});

it("a run for a contact known only by its number ends without errors, as partial (#743)", async () => {
  seedTemplates();
  const person = createContact({ name: "+1 555 010 0222" });
  const run = createWorkflowRun({
    templateId: getSystemTemplateByName(CONTACT_WEB_RESEARCH_TEMPLATE_NAME)!.id,
    workflowType: "enrich", status: "running",
    config: JSON.stringify({ ...buildContactWebResearchTemplateConfig(), contactId: person.id }),
  });

  const nothingFound = { partial: true, unresolvedFields: ["sameAs"], verifiedProfileUrls: [], profileSectionsInspected: [], visitedUrls: [] };
  expect(await complete(run.id, nothingFound)).toMatchObject({ success: true, status: "completed" });

  expect(JSON.parse(getWorkflowRun(run.id)!.errors ?? "[]")).toEqual([]);
  expect(await api(person.id)).toMatchObject({ status: "partial", unresolvedFields: ["sameAs"] });
});
