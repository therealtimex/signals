/** Page numbers, filters and unknown values of the lists that the API gives (#934). */
import { beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { GET as getTimeline } from "@/app/api/contacts/[id]/timeline/route";
import { GET as getContacts } from "@/app/api/contacts/route";
import { GET as getContent } from "@/app/api/content/route";
import { GET as getGoals } from "@/app/api/goals/route";
import { GET as getMedia } from "@/app/api/media/route";
import { GET as getOrgPeople } from "@/app/api/orgs/[id]/contacts/route";
import { GET as getOrgTimeline } from "@/app/api/orgs/[id]/timeline/route";
import { GET as getOrgs } from "@/app/api/orgs/route";
import { GET as getRuns } from "@/app/api/workflows/route";
import { GET as getTemplates } from "@/app/api/workflows/templates/route";
import { db } from "@/lib/db/client";
import {
  contactEmployments, contactIdentities, interactions, contacts, contentItems, goals, graphEdges, mediaAssets, niches, orgActivities, orgs,
  workflowRuns, workflowTemplates,
} from "@/lib/db/schema";
import { DEFAULT_PAGE_SIZE, readPageParams } from "@/lib/pagination";
import { resetCoreTables } from "@/test/db";

type Answer = { rows: string[]; total: number; unknownValues?: string[]; keys: string[] };
type Row = { id: string } | { id?: undefined; contact: { id: string } };
const read = async (route: (req: NextRequest) => Promise<Response>, query: string): Promise<Answer> => {
  const response = await route(new NextRequest(`http://localhost/api/list?${query}`));
  expect(response.status, query).toBe(200);
  const body = (await response.json()) as { data?: Row[]; items?: Row[]; assets?: Row[]; total: number; unknownValues?: string[] };
  const rows = (body.data ?? body.items ?? body.assets)!.map((row) => row.id ?? row.contact.id);
  return { rows, total: body.total, unknownValues: body.unknownValues, keys: Object.keys(body) };
};
const company = (id: string, more: Partial<typeof orgs.$inferInsert> = {}) =>
  db.insert(orgs).values({ id, name: `Sample ${id}`, orgType: "company", source: "test", updatedAt: 1, ...more }).run();
const person = (id: string, more: Partial<typeof contacts.$inferInsert> = {}) =>
  db.insert(contacts).values({ id, name: `Sample ${id}`, createdAt: 1, ...more }).run();

beforeEach(() => {
  resetCoreTables();
});

it("a page or size that is negative, zero or no number counts as left out", () => {
  const pageOf = (page: string, pageSize: string) => readPageParams(new URLSearchParams({ page, pageSize }));
  for (const wrong of ["-1", "0", "-0", "abc", "", " ", "NaN", "-Infinity", "-1e3", "-99999999999999999999", "0.9"]) {
    expect(pageOf(wrong, wrong), wrong).toEqual({ page: 1, pageSize: DEFAULT_PAGE_SIZE });
  }
  expect(readPageParams(new URLSearchParams(), 50)).toEqual({ page: 1, pageSize: 50 });
  expect(pageOf("3", "100000")).toEqual({ page: 3, pageSize: 100_000 });
  expect(pageOf("2e0", "1e3")).toEqual({ page: 2, pageSize: 1000 });
  expect(pageOf("1", "Infinity").pageSize).toBe(Number.MAX_SAFE_INTEGER);
  expect(pageOf("2.9", "7 rows")).toEqual({ page: 2, pageSize: 7 });
  expect(pageOf("9".repeat(30), "9".repeat(400))).toEqual({ page: Number.MAX_SAFE_INTEGER, pageSize: Number.MAX_SAFE_INTEGER });
});

describe("each list takes the usual page for a wrong number, and any large size", () => {
  const ROWS = 60;
  const each = <T>(make: (id: string) => T) => Array.from({ length: ROWS }, (_, index) => make(`id-${String(index).padStart(2, "0")}`));
  it.each<[string, number, (req: NextRequest) => Promise<Response>, () => void]>([
    ["contacts", 25, getContacts, () => each((id) => person(id))],
    ["companies", 25, getOrgs, () => each((id) => company(id))],
    ["content", 25, getContent, () => each((id) => db.insert(contentItems).values({ id, contentType: "post" }).run())],
    ["goals", 25, getGoals, () => each((id) => db.insert(goals).values({ id, name: id, goalType: "lead_generation", targetValue: 1, unit: "x" }).run())],
    ["media", 50, getMedia, () => each((id) => db.insert(mediaAssets).values({ id, filename: id, storagePath: id, mimeType: "image/png", fileSize: 1 }).run())],
    ["runs", 25, getRuns, () => each((id) => db.insert(workflowRuns).values({ id, workflowType: "sync", status: "completed" }).run())],
    ["templates", 25, getTemplates, () => each((id) => db.insert(workflowTemplates).values({ id, name: id, templateType: "nurture" }).run())],
    ["a company's people", 25, (req) => getOrgPeople(req, { params: Promise.resolve({ id: "acme" }) }), () => {
      company("acme");
      each((id) => {
        person(id);
        db.insert(contactEmployments).values({ id: `job-${id}`, contactId: id, orgId: "acme", isCurrent: true, source: "test", scope: "shared" }).run();
      });
    }],
    ["a company's timeline", 25, (req) => getOrgTimeline(req, { params: Promise.resolve({ id: "acme" }) }), () => {
      company("acme");
      each((id) => db.insert(orgActivities).values({ id, orgId: "acme", activityType: "note", title: id, occurredAt: 1, actor: "user", source: "test", dedupeKey: id }).run());
    }],
    ["a contact's timeline", 50, (req) => getTimeline(req, { params: Promise.resolve({ id: "someone" }) }), () => {
      person("someone");
      each((id) => db.insert(interactions).values({ id, contactId: "someone", interactionType: "note", occurredAt: 1, source: "test" }).run());
    }],
  ])("%s", async (_list, usual, route, fill) => {
    fill();
    const first = await read(route, "");
    expect(first.rows).toHaveLength(usual);
    for (const query of ["pageSize=-1", "pageSize=0", "pageSize=abc", "page=-3", "page=0", "page=abc", "page=-3&pageSize=-7"]) {
      expect(await read(route, query), query).toEqual(first);
    }
    for (const size of ["1000", "1e3", "Infinity", "9".repeat(25)]) expect((await read(route, `pageSize=${size}`)).rows, size).toHaveLength(first.total);
    expect((await read(route, `page=${"9".repeat(25)}`)).rows).toEqual([]);
  });
});

describe("a value that Signals doesn't know is named, and the call isn't refused", () => {
  beforeEach(() => {
    person("one", { funnelStage: "prospect" });
    company("one", { accountStage: "prospect" });
  });

  it.each([
    ["funnelStage", "customers", 0], ["relationshipGoal", "x", 0], ["relationshipGoalStatus", "x", 0], ["platform", "myspace", 0],
    ["createdSource", "x", 0], ["minEnrichmentScore", "high", 0], ["maxEnrichmentScore", "low", 0], ["hasRelationshipGoal", "yes", 1],
    ["includeArchived", "1", 1], ["sort", "fitScore", 1], ["order", "down", 1], ["funnelStage", "Prospect", 0],
  ])("contacts: %s=%s", async (name, value, total) => {
    const answer = await read(getContacts, `${name}=${value}`);
    expect(answer).toMatchObject({ total, unknownValues: [name], keys: ["unknownValues", "data", "total"] });
    expect(JSON.stringify(answer.unknownValues)).not.toContain(value);
  });

  it.each([
    ["stage", "bogus", 0], ["followed", "yes", 1], ["includeLocalOnly", "1", 1], ["people", "many", 1], ["source", "x", 1],
    ["sort", "bogus", 1], ["nicheLink", "owner", 1], ["link", "owner", 1], ["missing", "website", 1],
  ])("companies: %s=%s", async (name, value, total) => {
    expect(await read(getOrgs, `${name}=${value}`)).toMatchObject({ total, unknownValues: [name], keys: ["unknownValues", "data", "total"] });
  });

  it("names every one of them once, and none that is known, empty or a free text", async () => {
    expect((await read(getContacts, "sort=x&platform=y&sort=z&search=q&page=-1")).unknownValues).toEqual(["platform", "sort"]);
    for (const query of [
      "", "funnelStage=&platform=&sort=", "funnelStage=prospect&platform=x&createdSource=manual&relationshipGoal=follow_back",
      "sort=name&order=desc&includeArchived=true&hasRelationshipGoal=false&minEnrichmentScore=0&maxEnrichmentScore=100", "funnelStage=prospect&funnelStage=x",
      "search=bogus&createdWorkflowRunId=bogus&nonsense=1&enrichmentTier=rich&enrichmentTier=all",
    ]) expect((await read(getContacts, query)).keys, query).toEqual(["data", "total"]);
    for (const query of [
      "", "stage=prospect&followed=false&includeLocalOnly=true&people=unlinked&source=agent&sort=people&missing=domain",
      "people=any&source=any&sort=updated", "nicheId=bogus&nicheLink=member", "tags=bogus&excludeTags=bogus&owner=bogus&tag=bogus",
    ]) expect((await read(getOrgs, query)).keys, query).toEqual(["data", "total"]);
  });

  it.each([
    [getContacts, "contacts", {
      funnelStage: contacts.funnelStage.enumValues, relationshipGoal: contacts.relationshipGoal.enumValues,
      relationshipGoalStatus: contacts.relationshipGoalStatus.enumValues, platform: contactIdentities.platform.enumValues,
      createdSource: contacts.createdSource.enumValues, sort: ["createdAt", "enrichmentScore", "name"], order: ["asc", "desc"],
      hasRelationshipGoal: ["true", "false"], includeArchived: ["true", "false"], minEnrichmentScore: ["0", "-1"], maxEnrichmentScore: ["100"],
    }],
    [getOrgs, "companies", {
      stage: orgs.accountStage.enumValues, people: ["any", "multiple", "unlinked"], source: ["any", "import", "agent"], sort: ["updated", "people", "name"],
      nicheLink: ["member", "employer"], link: ["member", "employer"], missing: ["domain"], followed: ["true", "false"], includeLocalOnly: ["true", "false"],
    }],
  ])("no value that exists is named", async (route, list, values: Record<string, readonly string[]>) => {
    for (const [name, known] of Object.entries(values)) {
      expect(known.length, name).toBeGreaterThan(0);
      for (const value of known) expect((await read(route, `${name}=${value}`)).keys, `${list}: ${name}=${value}`).toEqual(["data", "total"]);
    }
  });

  it("an unknown tier is refused", async () => {
    expect((await getContacts(new NextRequest("http://localhost/api/contacts?enrichmentTier=bogus"))).status).toBe(400);
  });
});

describe("GET /api/orgs takes the filters of the Companies page", () => {
  const job = (contactId: string, orgId: string, scope: "shared" | "local_only" = "shared") => {
    db.insert(contactEmployments).values({ id: `job-${contactId}-${orgId}`, contactId, orgId, isCurrent: true, source: "test", scope }).run();
    db.insert(graphEdges).values({ id: `edge-${contactId}-${orgId}`, srcType: "contact", srcId: contactId, dstType: "org", dstId: orgId, edgeType: "works_at", source: "test", scope }).run();
  };
  const joinNiche = (srcType: "contact" | "org", srcId: string, scope: "shared" | "local_only" = "shared") =>
    db.insert(graphEdges).values({ id: `in-${srcId}`, srcType, srcId, dstType: "niche", dstId: "fair", edgeType: "belongs_to_niche", source: "test", scope }).run();
  const found = async (query: string) => (await read(getOrgs, query)).rows.sort();

  beforeEach(() => {
    db.insert(niches).values({ id: "fair", name: "Tea fair", slug: "tea-fair" }).run();
    company("a", { name: "Zeta", updatedAt: 3, tags: '["tea","vip"]', domain: "zeta.example", createdSource: "import", createdSourceDetail: "import:sheet" });
    company("b", { name: "alpha", updatedAt: 1, tags: '["tea"]', createdSource: "agent", createdSourceDetail: "agent:create_org" });
    company("c", { name: "Émile", updatedAt: 2, tags: '["coffee"]' });
    company("hidden", { scope: "local_only", tags: '["tea"]' });
    for (const id of ["p", "q", "r"]) person(id);
    job("p", "a"); job("q", "a"); job("r", "b");
    joinNiche("org", "c"); joinNiche("contact", "r"); joinNiche("org", "hidden");
  });

  it.each([
    ["", ["a", "b", "c"]],
    ["people=multiple", ["a"]], ["people=unlinked", ["c"]], ["source=import", ["a"]], ["source=agent", ["b"]],
    ["tags=tea", ["a", "b"]], ["tags=tea&tags=vip", ["a"]], ["tags=tea&tag=vip", ["a"]], ["tags=tea,vip", []], ["tags=%20", ["a", "b", "c"]],
    ["excludeTags=vip&excludeTags=coffee", ["b"]], ["missing=domain", ["b", "c"]],
    ["nicheId=fair", ["b", "c"]], ["niche=fair", ["b", "c"]], ["nicheId=fair&nicheLink=member", ["c"]], ["niche=fair&link=employer", ["b"]],
    ["nicheId=fair&link=member", ["c"]], ["nicheId=fair&niche=nowhere", ["b", "c"]], ["nicheId=fair&nicheLink=member&link=employer", ["c"]],
    ["people=multiple&people=unlinked", ["a"]], ["people=&people=unlinked", ["a", "b", "c"]], ["tag=vip&tag=coffee", ["a"]],
    ["nicheLink=member", ["a", "b", "c"]], ["nicheId=nowhere", []], ["nicheId=any", []], ["niche=any&link=member", []], ["nicheId=fair&tags=tea&people=unlinked", []],
    ["tags=tea&includeLocalOnly=true", ["a", "b", "hidden"]], ["nicheId=fair&includeLocalOnly=true", ["b", "c", "hidden"]],
  ])("%s", async (query, ids) => {
    expect(await found(query)).toEqual(ids);
    expect((await read(getOrgs, query)).total).toBe(ids.length);
  });

  it.each([
    [getContacts, `search funnelStage relationshipGoal relationshipGoalStatus platform createdSource createdSourceDetail createdWorkflowRunId
      createdTemplateId minEnrichmentScore maxEnrichmentScore enrichmentTier hasRelationshipGoal includeArchived sort order page pageSize`],
    [getOrgs, `search stage owner tag followed includeLocalOnly people source sort tags excludeTags nicheId nicheLink niche link missing page pageSize`],
  ])("an empty value counts as left out", async (route, names) => {
    const all = await read(route, "");
    expect(all.total).toBe(3);
    for (const name of names.split(/\s+/)) expect(await read(route, `${name}=`), name).toEqual(all);
  });

  it("contacts ignores the filters that only query_contacts has, and doesn't name them", async () => {
    expect(await read(getContacts, "tags=tea&missing=email&nicheId=fair&niche=fair&fitTier=A")).toEqual(await read(getContacts, ""));
  });

  it("sort", async () => {
    expect((await read(getOrgs, "sort=name")).rows).toEqual(["b", "c", "a"]);
    expect((await read(getOrgs, "sort=people")).rows).toEqual(["a", "b", "c"]);
    for (const query of ["", "sort=updated", "sort=bogus"]) expect((await read(getOrgs, query)).rows, query).toEqual(["a", "c", "b"]);
  });

  it("a private niche answers like an unknown one without private entries", async () => {
    db.insert(niches).values({ id: "secret", name: "Secret", slug: "secret", scope: "local_only" }).run();
    db.insert(graphEdges).values({ id: "in-secret", srcType: "org", srcId: "a", dstType: "niche", dstId: "secret", edgeType: "belongs_to_niche", source: "test", scope: "shared" }).run();
    expect(await read(getOrgs, "nicheId=secret")).toEqual(await read(getOrgs, "nicheId=nowhere"));
    expect(await found("nicheId=secret&includeLocalOnly=true")).toEqual(["a"]);
  });

  it("a private job or membership counts only for a caller who asks for private entries", async () => {
    company("d", { name: "Delta" });
    person("s");
    job("s", "d", "local_only");
    joinNiche("contact", "s", "local_only");
    expect(await found("nicheId=fair")).toEqual(["b", "c"]);
    expect(await found("people=unlinked")).toEqual(["c", "d"]);
    expect(await found("nicheId=fair&nicheLink=employer&includeLocalOnly=true")).toEqual(["b", "d"]);
    expect(await found("people=unlinked&includeLocalOnly=true")).toEqual(["c", "hidden"]);
  });
});
