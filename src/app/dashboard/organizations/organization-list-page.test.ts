import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { db, sqlite } from "@/lib/db/client";
import { createContact } from "@/lib/db/queries/contacts";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import { upsertNiche } from "@/lib/db/queries/niches";
import { createOrg } from "@/lib/db/queries/orgs";
import { contactEmployments } from "@/lib/db/schema";
import { setOrgArchived } from "@/lib/orgs/archive";
import { mergeOrgs } from "@/lib/orgs/dedupe/merge";
import type { OrgListFilters, OrgListParams } from "@/lib/orgs/org-list-filters";
import { resetCoreTables } from "@/test/db";

const shown = vi.hoisted(() => ({ props: undefined as unknown }));
vi.mock("./organization-list-client", () => ({
  OrganizationListClient: (props: unknown) => {
    shown.props = props;
    return createElement("div");
  },
}));
const { default: OrganizationsPage } = await import("@/app/dashboard/organizations/page");

type Props = {
  orgs: { id: string; name: string }[]; total: number; nicheName?: string; tagOptions: string[]; nicheOptions: { name: string }[]; filters: OrgListFilters; isAllArchived: boolean;
};
async function open(params: OrgListParams = {}) {
  renderToStaticMarkup((await OrganizationsPage({ searchParams: Promise.resolve(params) })) as ReactElement);
  const props = shown.props as Props;
  expect(props.orgs).toHaveLength(Math.min(props.total, 25));
  return { ...props, names: props.orgs.map(({ name }) => name).sort() };
}
const join = (srcType: "org" | "contact", srcId: string, dstId: string) =>
  upsertGraphEdge({ srcType, srcId, dstType: "niche", dstId, edgeType: "belongs_to_niche" });
const hide = (table: "orgs" | "niches", id: string) => sqlite.prepare(`update ${table} set scope = 'local_only' where id = ?`).run(id);

describe("filters of the Companies page (#864)", () => {
  let fair: string;
  let quiet: string;

  beforeEach(() => {
    resetCoreTables();
    fair = upsertNiche({ name: "Tea fair" }).id;
    quiet = upsertNiche({ name: "Quiet fair" }).id;
    hide("niches", quiet);
    const company = (name: string, tags: string[]) => createOrg({ name, tags }).id;
    const open = company("Open", ["checked", "tea"]);
    for (const id of [open, company("Written to", ["checked", "contacted"]), company("Unchecked", ["tea", " "])]) join("org", id, fair);
    company("Elsewhere", ["checked", " contacted "]);
    const employer = company("Employer", ["checked"]);
    const ann = createContact({ name: "Ann" }).id;
    join("contact", ann, fair);
    db.insert(contactEmployments).values({ id: "job", contactId: ann, orgId: employer, isCurrent: true, source: "test" }).run();
    join("org", open, quiet);
    const secret = company("Secret", ["checked", "hidden-tag"]);
    hide("orgs", secret);
    join("org", secret, fair);
    const merged = company("Merged away", ["checked"]);
    mergeOrgs({ primaryOrgId: open, secondaryOrgIds: [merged] });
    sqlite.prepare("update orgs set tags = ? where id = ?").run('["checked","merged-tag"]', merged);
    sqlite.prepare("update niches set status = 'archived' where id = ?").run(upsertNiche({ name: "Old fair" }).id);
  });

  it("lists by several tags, tags left out and a niche, together and with the search", async () => {
    expect((await open()).names).toEqual(["Elsewhere", "Employer", "Open", "Unchecked", "Written to"]);
    expect((await open({ tags: "checked" })).names).toEqual(["Elsewhere", "Employer", "Open", "Written to"]);
    expect((await open({ tags: ["checked", "tea"] })).names).toEqual(["Open"]);
    expect((await open({ excludeTags: "contacted" })).names).toEqual(["Employer", "Open", "Unchecked"]);
    expect((await open({ niche: fair })).names).toEqual(["Employer", "Open", "Unchecked", "Written to"]);
    const call = { niche: fair, tags: "checked", excludeTags: ["contacted", "nobody has this"] };
    expect((await open(call)).names).toEqual(["Employer", "Open"]);
    expect((await open({ ...call, search: "Emp" })).names).toEqual(["Employer"]);
  });

  it("lists the same companies as query_orgs", async () => {
    for (const [params, input] of [
      [{ tags: "checked", excludeTags: "contacted" }, { tags: ["checked"], excludeTags: ["contacted"] }],
      [{ niche: fair, tags: "checked" }, { nicheId: fair, tags: ["checked"] }],
      [{ niche: quiet }, { nicheId: quiet }],
    ] as const) {
      const answer = (await invokeAgentTool("query_orgs", input)) as { orgs: { id: string }[]; total: number };
      const page = await open(params);
      expect([page.total, page.orgs.map(({ id }) => id)]).toEqual([answer.total, answer.orgs.map(({ id }) => id)]);
    }
  });

  it("offers the tags and niches of what it shows, and a tag finds the companies that it is stored at with spaces, too", async () => {
    upsertNiche({ name: "Apple fair" });
    const { tagOptions, nicheOptions } = await open();
    expect(tagOptions).toEqual(["checked", "contacted", "tea"]);
    expect(nicheOptions.map(({ name }) => name)).toEqual(["Apple fair", "Tea fair"]);
    for (const tags of ["contacted", " contacted "]) expect((await open({ tags })).names).toEqual(["Elsewhere", "Written to"]);
    expect((await open({ excludeTags: " contacted " })).names).toEqual(["Employer", "Open", "Unchecked"]);
    // As they are offered, so that the menu ticks them.
    const { filters } = await open({ tags: [" contacted ", "contacted"], excludeTags: " tea " });
    expect([filters.tags, filters.excludeTags]).toEqual([["contacted"], ["tea"]]);
  });

  it("lists the companies without a domain, together with the other filters (#748)", async () => {
    sqlite.prepare("update orgs set domain = 'open.example' where name = 'Open'").run();
    sqlite.prepare("update orgs set domain = '  ' where name = 'Unchecked'").run();
    expect((await open({ missing: "domain" })).names).toEqual(["Elsewhere", "Employer", "Unchecked", "Written to"]);
    expect((await open({ missing: "domain", niche: fair, tags: "checked" })).names).toEqual(["Employer", "Written to"]);
    const { total, filters } = await open({ missing: "shoes" });
    expect([total, filters.missing]).toEqual([5, undefined]);
  });

  it("lists the companies that belong to a niche, or those where a member works; one can be both (#748)", async () => {
    const ben = createContact({ name: "Ben" }).id;
    join("contact", ben, fair);
    const { id: orgId } = sqlite.prepare("select id from orgs where name = 'Open'").get() as { id: string };
    db.insert(contactEmployments).values({ id: "job-2", contactId: ben, orgId, isCurrent: true, source: "test" }).run();
    expect((await open({ niche: fair, link: "member" })).names).toEqual(["Open", "Unchecked", "Written to"]);
    expect((await open({ niche: fair, link: "employer" })).names).toEqual(["Employer", "Open"]);
    expect((await open({ niche: fair, link: "guest" })).total).toBe(4);
    // Without a niche there is nothing to be linked to.
    const { total, filters } = await open({ link: "employer" });
    expect([total, filters.link]).toEqual([5, undefined]);
    expect((await open({ niche: quiet, link: "member" })).total).toBe(0);
  });

  it("takes any, the word of the niche menu, as no filter (#935)", async () => {
    for (const params of [{ niche: "any" }, { niche: "any", link: "member" }, { niche: ["any", fair] }]) {
      const { total, filters } = await open(params);
      expect([total, filters.nicheId, filters.link]).toEqual([5, undefined, undefined]);
    }
    expect((await open({ niche: "ANY" })).total).toBe(0);
    expect((await open({ niche: "any", tags: "checked", excludeTags: "contacted" })).names).toEqual(["Employer", "Open"]);
  });

  it("shows a private niche like an unknown one", async () => {
    const [secret, unknown] = [await open({ niche: quiet }), await open({ niche: "no-such-id" })];
    expect([secret.total, secret.nicheName]).toEqual([0, undefined]);
    expect([unknown.total, unknown.nicheName]).toEqual([0, undefined]);
    expect((await open({ niche: fair })).nicheName).toBe("Tea fair");
  });

  it("shows each page of a filtered list, and the last one for a page after it", async () => {
    for (let i = 0; i < 27; i++) createOrg({ name: `Row ${String(i).padStart(2, "0")}`, tags: ["row"] });
    const pageOf = async (params: OrgListParams) => {
      renderToStaticMarkup((await OrganizationsPage({ searchParams: Promise.resolve({ tags: "row", sort: "name", ...params }) })) as ReactElement);
      const { orgs, total, page } = shown.props as Props & { page: number };
      return [page, total, orgs.length, orgs[0]?.name];
    };
    expect(await pageOf({})).toEqual([1, 27, 25, "Row 00"]);
    for (const page of ["2", ["2", "1"], "9"]) expect(await pageOf({ page })).toEqual([2, 27, 2, "Row 25"]);
    expect(await pageOf({ page: "9", tags: "nobody" })).toEqual([1, 0, 0, undefined]);
  });

  it("says under the heading how many it lists, of how many (#935)", async () => {
    const said = async (params: OrgListParams = {}) =>
      /<h1[^>]*>Companies<\/h1><p[^>]*>([^<]*)<\/p>/.exec(renderToStaticMarkup((await OrganizationsPage({ searchParams: Promise.resolve(params) })) as ReactElement))?.[1];
    expect(await said()).toBe("5 companies");
    expect(await said({ sort: "name" })).toBe("5 companies");
    expect(await said({ tags: "tea" })).toBe("2 of 5 companies");
    expect(await said({ search: "nobody" })).toBe("0 of 5 companies");
    expect(await said({ niche: quiet })).toBe("0 of 5 companies");
    // A filter that every company passes.
    expect(await said({ missing: "domain" })).toBe("5 companies");
    const { id } = createOrg({ name: "Put away" });
    setOrgArchived(id, { archived: true, showPrivate: true }, { source: "manual:update_org" });
    expect([await said(), await said({ archived: "true" }), await said({ archived: "true", tags: "tea" })]).toEqual(["5 companies", "6 companies", "2 of 6 companies"]);
    for (let i = 0; i < 1200; i++) createOrg({ name: `Row ${i}`, tags: ["row"] });
    expect(await said({ tags: "row", page: "2" })).toBe("1,200 of 1,205 companies");
    resetCoreTables();
    expect(await said()).toBe("0 companies");
    createOrg({ name: "Only one" });
    expect(await said()).toBe("1 company");
  });

  describe("with the archived companies (#747)", () => {
    const archive = (name: string, tags: string[] = []) => {
      const { id } = createOrg({ name, tags, domain: `${name.toLowerCase()}.example` });
      setOrgArchived(id, { archived: true, showPrivate: true }, { source: "manual:update_org" });
      return id;
    };

    it("lists them only when asked for, never a merged one, and together with every filter", async () => {
      join("org", archive("Put", ["checked", "old"]), fair);
      hide("orgs", archive("Hush"));
      const before = await open();
      expect([before.names, before.tagOptions]).toEqual([["Elsewhere", "Employer", "Open", "Unchecked", "Written to"], ["checked", "contacted", "tea"]]);
      expect((await open({ niche: fair })).names).not.toContain("Put");
      const on = await open({ archived: "true" });
      expect([on.names, on.total]).toEqual([["Elsewhere", "Employer", "Open", "Put", "Unchecked", "Written to"], 6]);
      expect(on.tagOptions).toEqual(["checked", "contacted", "old", "tea"]);
      for (const [params, names] of [
        [{ search: "put.ex" }, ["Put"]], [{ search: "Merged" }, []], [{ tags: "old" }, ["Put"]], [{ tags: "merged-tag" }, []],
        [{ excludeTags: "checked" }, ["Unchecked"]], [{ niche: fair, link: "member" }, ["Open", "Put", "Unchecked", "Written to"]],
        [{ missing: "domain" }, ["Elsewhere", "Employer", "Open", "Unchecked", "Written to"]], [{ people: "multiple" }, []],
      ] as const) expect((await open({ ...params, archived: "true" })).names, JSON.stringify(params)).toEqual(names.toSorted());
      expect((await open({ archived: "true", sort: "name" })).orgs.map(({ name }) => name)).toEqual(on.names);
      for (const archived of ["false", "1", ""]) expect((await open({ archived })).total).toBe(5);
    });

    it("shows each page with them", async () => {
      for (let i = 0; i < 26; i++) archive(`Row${String(i).padStart(2, "0")}`, ["row"]);
      const { total, orgs } = await open({ tags: "row", sort: "name", archived: "true" });
      expect([total, orgs.length, orgs[0]?.name]).toEqual([26, 25, "Row00"]);
      renderToStaticMarkup((await OrganizationsPage({ searchParams: Promise.resolve({ tags: "row", sort: "name", archived: "true", page: "2" }) })) as ReactElement);
      expect((shown.props as Props).orgs.map(({ name }) => name)).toEqual(["Row25"]);
    });

    it("says when all are archived", async () => {
      resetCoreTables();
      expect((await open()).isAllArchived).toBe(false);
      const [kept, merged] = [createOrg({ name: "Kept" }).id, createOrg({ name: "Kept twice" }).id];
      mergeOrgs({ primaryOrgId: kept, secondaryOrgIds: [merged] });
      expect((await open()).isAllArchived).toBe(false);
      setOrgArchived(kept, { archived: true, showPrivate: true }, { source: "manual:update_org" });
      expect((await open()).isAllArchived).toBe(true);
      expect((await open({ search: "nobody" })).isAllArchived).toBe(false);
      expect(await open({ archived: "true" })).toMatchObject({ isAllArchived: false, total: 1 });
    });
  });

  it("keeps the filters for people and source and the sorting", async () => {
    createOrg({ name: "By agent" });
    sqlite.prepare("update orgs set created_source_detail = 'agent:test' where name = 'By agent'").run();
    sqlite.prepare("update orgs set created_source_detail = 'import:test' where name = 'Open'").run();
    expect((await open({ source: "agent" })).names).toEqual(["By agent"]);
    expect((await open({ source: "import" })).names).toEqual(["Open"]);
    expect((await open({ people: "multiple" })).names).toEqual([]);
    expect((await open({ sort: "name" })).orgs.map(({ name }) => name)).toEqual(["By agent", "Elsewhere", "Employer", "Open", "Unchecked", "Written to"]);
  });
});
