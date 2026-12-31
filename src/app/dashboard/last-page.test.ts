import type { ReactElement } from "react";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/lib/db/client";
import { createContact } from "@/lib/db/queries/contacts";
import { createOrg } from "@/lib/db/queries/orgs";
import { contentItems, events, goals, launches, simulationRuns, snowballCandidates, variants, workflowRuns } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";
import ContactsPage from "./contacts/page";
import ContentPage from "./content/page";
import EventsPage from "./events/page";
import GoalsPage from "./goals/page";
import LaunchesPage from "./launches/page";
import VariantPage from "./launches/[id]/variants/[variantId]/page";
import OrganizationsPage from "./organizations/page";
import QuarantinePage from "./quarantine/page";

type Props = Record<string, unknown> & { children?: unknown };
type Page = (props: { params: Promise<{ id: string; variantId: string }>; searchParams: Promise<Record<string, string | string[]>> }) => Promise<ReactElement>;

const ROWS = 45;
const name = (index: number) => `Row ${String(index).padStart(2, "0")}`;
const rows = <T>(row: (index: number) => T) => Array.from({ length: ROWS }, (_, index) => row(index));

/** The list a page shows, with the names of its properties, and what fills the list. */
const PAGES: Record<string, { page: unknown; list: string; total?: string; shown?: string; fill: () => unknown }> = {
  contacts: { page: ContactsPage, list: "contacts", fill: () => rows((index) => createContact({ name: name(index) })) },
  organizations: { page: OrganizationsPage, list: "orgs", fill: () => rows((index) => createOrg({ name: name(index) })) },
  content: { page: ContentPage, list: "content", fill: () => db.insert(contentItems).values(rows((index) => ({ id: `c${index}`, title: name(index), contentType: index < 10 ? "article" as const : "post" as const }))).run() },
  events: { page: EventsPage, list: "events", fill: () => db.insert(events).values(rows((index) => ({ id: `e${index}`, name: name(index) }))).run() },
  goals: { page: GoalsPage, list: "goals", fill: () => db.insert(goals).values(rows((index) => ({ id: `g${index}`, name: name(index), goalType: index < 10 ? "audience_growth" as const : "lead_generation" as const, targetValue: 1, unit: "contacts" }))).run() },
  launches: { page: LaunchesPage, list: "launches", fill: () => db.insert(launches).values(rows((index) => ({ id: `l${index}`, name: name(index) }))).run() },
  quarantine: {
    page: QuarantinePage, list: "candidates",
    fill: () => {
      db.insert(workflowRuns).values({ id: "run", workflowType: "agent" }).run();
      db.insert(snowballCandidates).values(rows((index) => ({
        id: `q${index}`, workflowRunId: "run", platform: "linkedin" as const, profileUrl: `https://www.linkedin.com/in/row-${index}`, profileKey: `row-${index}`,
        proposedName: name(index), proposedNameKey: name(index), failureReason: "name_mismatch", failureMessage: "Another name", lastAttemptAt: 1,
      }))).run();
    },
  },
  "runs of a variant": {
    page: VariantPage, list: "runs", total: "runsTotal", shown: "runsPage",
    fill: () => {
      db.insert(launches).values({ id: "launch", name: "Launch" }).run();
      db.insert(variants).values({ id: "variant", launchId: "launch" }).run();
      db.insert(simulationRuns).values(rows((index) => ({ id: `s${index}`, variantId: "variant" }))).run();
    },
  },
};

const FILTERS: Record<string, Record<string, string>> = {
  contacts: { search: "Row 1" }, orgs: { search: "Row 1" }, events: { search: "Row 1" }, launches: { search: "Row 1" }, candidates: { search: "Row 1" },
  content: { type: "article" }, goals: { goalType: "audience_growth" },
};

function findProps(element: unknown, list: string): Props | undefined {
  if (Array.isArray(element)) return element.map((child) => findProps(child, list)).find(Boolean);
  const props = (element as ReactElement<Props> | null)?.props;
  return !props || typeof props !== "object" ? undefined : list in props ? props : findProps(props.children, list);
}

describe.each(Object.entries(PAGES))("the list of %s (#864)", (_name, { page, list, total = "total", shown = "page", fill }) => {
  beforeEach(resetCoreTables);

  const open = async (asked: string | string[], filter: Record<string, string> = {}) => {
    const props = findProps(await (page as Page)({ params: Promise.resolve({ id: "launch", variantId: "variant" }), searchParams: Promise.resolve({ ...filter, page: asked }) }), list)!;
    return { page: props[shown], total: props[total], ids: (props[list] as { id: string }[]).map(({ id }) => id) };
  };

  it("shows its last page for every page number after it, and any other page as asked", async () => {
    fill();
    const first = await open("1");
    const last = Math.ceil(ROWS / first.ids.length);
    const pages = [];
    for (let asked = 1; asked <= last; asked++) pages.push(await open(String(asked)));
    expect(pages.map((shownPage) => [shownPage.page, shownPage.total])).toEqual(pages.map((_, index) => [index + 1, ROWS]));
    expect(new Set(pages.flatMap(({ ids }) => ids)).size).toBe(ROWS);
    expect(last).toBeGreaterThan(1);
    for (const asked of [String(last + 1), "1000", "99999999999999999999"]) expect(await open(asked)).toEqual(pages.at(-1));
  });

  // FILTERS has one for each list that can be filtered: 10 of its rows, so one page.
  it.runIf(list in FILTERS)("keeps the filter on its last page", async () => {
    fill();
    const found = await open("7", FILTERS[list]);
    expect([found.page, found.total, found.ids.length]).toEqual([1, 10, 10]);
  });

  it.runIf(["orgs", "events"].includes(list))("takes the first of two page numbers in the address", async () => {
    fill();
    expect((await open(["2", "1"])).page).toBe(2);
    expect(await open(["1000", "1"])).toEqual(await open("1000"));
  });

  it("shows page 1 when it is empty", async () => {
    if (list === "runs") {
      db.insert(launches).values({ id: "launch", name: "Launch" }).run();
      db.insert(variants).values({ id: "variant", launchId: "launch" }).run();
    }
    expect(await open("7")).toEqual({ page: 1, total: 0, ids: [] });
  });
});
