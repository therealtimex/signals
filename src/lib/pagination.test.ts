import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it } from "vitest";
import { GET as contentRoute } from "@/app/api/content/route";
import { GET as timelineRoute } from "@/app/api/contacts/[id]/timeline/route";
import { GET as contactsRoute } from "@/app/api/contacts/route";
import { GET as goalsRoute } from "@/app/api/goals/route";
import { GET as launchesRoute } from "@/app/api/launches/route";
import { GET as mediaRoute } from "@/app/api/media/route";
import { GET as orgPeopleRoute } from "@/app/api/orgs/[id]/contacts/route";
import { GET as orgTimelineRoute } from "@/app/api/orgs/[id]/timeline/route";
import { GET as orgsRoute } from "@/app/api/orgs/route";
import { GET as simulationsRoute } from "@/app/api/simulations/route";
import { GET as runsRoute } from "@/app/api/workflows/route";
import { GET as templatesRoute } from "@/app/api/workflows/templates/route";
import ContactsPage from "@/app/dashboard/contacts/page";
import ContentPage from "@/app/dashboard/content/page";
import EventsPage from "@/app/dashboard/events/page";
import GoalsPage from "@/app/dashboard/goals/page";
import LaunchesPage from "@/app/dashboard/launches/page";
import OrganizationsPage from "@/app/dashboard/organizations/page";
import QuarantinePage from "@/app/dashboard/quarantine/page";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { createContact, listContacts } from "@/lib/db/queries/contacts";
import { listInteractions } from "@/lib/db/queries/interactions";
import { listOrgIdentities } from "@/lib/db/queries/org-identities";
import { createOrg } from "@/lib/db/queries/orgs";
import { listNiches } from "@/lib/db/queries/niches";
import { listSimulationRuns } from "@/lib/db/queries/simulations";
import { listSnowballCandidates } from "@/lib/workflows/snowball-candidates";
import { resetCoreTables } from "@/test/db";

/** More digits than a whole number in SQLite can have. */
const FAR = "99999999999999999999";
const PAST_THE_END = "1000";

type Route = (request: NextRequest, context: { params: Promise<{ id: string }> }) => Promise<Response>;

const ROUTES: Record<string, Route> = {
  contacts: contactsRoute, "contacts/[id]/timeline": timelineRoute, content: contentRoute, goals: goalsRoute, launches: launchesRoute,
  media: mediaRoute, orgs: orgsRoute, "orgs/[id]/contacts": orgPeopleRoute, "orgs/[id]/timeline": orgTimelineRoute,
  simulations: simulationsRoute, workflows: runsRoute, "workflows/templates": templatesRoute,
} as Record<string, Route>;

const PAGES = {
  contacts: ContactsPage, content: ContentPage, events: EventsPage, goals: GoalsPage, launches: LaunchesPage,
  organizations: OrganizationsPage, quarantine: QuarantinePage,
} as unknown as Record<string, (props: { searchParams: Promise<{ page: string }> }) => Promise<unknown>>;

let ids: { contact: string; org: string };

beforeEach(() => {
  resetCoreTables();
  for (let index = 0; index < 30; index++) createContact({ name: `Person ${index}` });
  ids = { contact: createContact({ name: "Ada" }).id, org: createOrg({ name: "Acme" }).id };
});

describe("a page far past the end of a list (#864)", () => {
  it.each(Object.keys(ROUTES))("GET /api/%s answers as any page past the end does", async (path) => {
    const id = path.startsWith("orgs") ? ids.org : ids.contact;
    const get = async (page: string) => {
      const response = await ROUTES[path]!(new NextRequest(`http://localhost/api/${path.replace("[id]", id)}?page=${page}`), { params: Promise.resolve({ id }) });
      // A timeline repeats the page number that it was asked for.
      const { page: _asked, ...answer } = await response.json() as Record<string, unknown>;
      return [response.status, answer];
    };
    const far = await get(FAR);
    expect(far).toEqual(await get(PAST_THE_END));
    expect(far[0]).toBe(200);
  });

  it.each(Object.keys(PAGES))("the page %s opens", async (name) => {
    await expect(PAGES[name]!({ searchParams: Promise.resolve({ page: FAR }) })).resolves.toBeTruthy();
  });

  it.each(["query_contacts", "query_orgs", "query_niches", "query_events", "query_goals", "query_launches"])("%s answers as any page past the end does", async (tool) => {
    expect(await invokeAgentTool(tool, { page: Number(FAR) })).toEqual(await invokeAgentTool(tool, { page: Number(PAST_THE_END) }));
  });

  it("holds for the lists that no route above has", () => {
    const ofLaunch = ({ page }: { page: number }) => listSimulationRuns({ launchId: "launch", page });
    for (const list of [listNiches, listOrgIdentities, listSnowballCandidates, ofLaunch]) expect(list({ page: Number(FAR) }).data).toEqual([]);
    expect(listInteractions({ contactId: ids.contact, page: Number(FAR) })).toEqual({ total: 0, interactions: [] });
  });

  it.each(["-1", `-${FAR}`])("the routes answer page %s with the first page", async (page) => {
    for (const path of ["contacts", "content", "goals", "media", "orgs"]) {
      const get = async (asked: string) => (await ROUTES[path]!(new NextRequest(`http://localhost/api/${path}?page=${asked}`), { params: Promise.resolve({ id: "" }) })).json();
      expect(await get(page)).toEqual(await get("1"));
    }
  });

  it("leaves every page up to the end as it is", () => {
    const pages = [1, 2, 3].map((page) => listContacts({ page, pageSize: 15 }));
    expect(pages.map(({ data }) => data.length)).toEqual([15, 15, 1]);
    expect(new Set(pages.flatMap(({ data }) => data.map(({ id }) => id))).size).toBe(31);
    expect(listContacts({ page: Number(FAR), pageSize: 15 })).toEqual({ ...pages[0], data: [] });
  });

  it("every list that is paged in the database asks one helper where a page begins", () => {
    const sources = readdirSync("src", { recursive: true, encoding: "utf8" }).filter((file) => /\.tsx?$/.test(file) && !file.includes(".test."));
    const offsets = sources.flatMap((file) => readFileSync(join("src", file), "utf8").match(/\.offset\([^\n]*/g) ?? []);
    expect(offsets.length).toBeGreaterThan(10);
    expect(offsets.filter((offset) => !offset.startsWith(".offset(pageOffset(page, pageSize))"))).toEqual([]);
  });
});
