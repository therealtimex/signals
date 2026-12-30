import { beforeEach, describe, expect, it } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { archiveContact } from "@/lib/db/queries/contacts";
import { addGoalContacts } from "@/lib/db/queries/goals";
import { mergeOrgs } from "@/lib/orgs/dedupe/merge";
import { resetCoreTables } from "@/test/db";
import { linkMember, listMembers, makePrivate, org, person, tender, type Ref } from "@/test/goal-members";

/** query_goal_members: the companies and people of a goal (#628, gap 1), and their counts (part of gap 2). */

let goalId: string;
beforeEach(() => {
  resetCoreTables();
  goalId = tender();
});

const link = (member: Ref, ...rest: [Record<string, unknown>?, Parameters<typeof linkMember>[3]?]) => linkMember(goalId, member, ...rest);
const list = (input: Record<string, unknown> = {}) => listMembers(goalId, input);
const all = () => list({ includeLocalOnly: true });

describe("query_goal_members", () => {
  it("lists companies and people by name, with role, status and links, and counts them", async () => {
    const [birch, alder, ada] = [org("Birch"), org("Alder"), person("Ada")];
    link(birch, { tier: 1, proposedRole: "local partner", status: "invited" });
    link(alder, { role: "lead partner", proposedRole: "local partner", status: "invited" }, { edgeType: "has_member" });
    link(ada);

    const found = await list();
    expect(found.total).toBe(3);
    expect(found.members).toEqual([
      { ...ada, name: "Ada", role: null, status: null, scope: "shared", links: [{ edgeType: "tender_partner_candidate", scope: "shared", properties: {} }] },
      {
        ...alder, name: "Alder", role: "lead partner", status: "invited", scope: "shared",
        links: [{ edgeType: "has_member", scope: "shared", properties: { role: "lead partner", proposedRole: "local partner", status: "invited" } }],
      },
      {
        ...birch, name: "Birch", role: "local partner", status: "invited", scope: "shared",
        links: [{ edgeType: "tender_partner_candidate", scope: "shared", properties: { tier: 1, proposedRole: "local partner", status: "invited" } }],
      },
    ]);
    expect(found.counts).toEqual({
      members: 3, orgs: 2, contacts: 1,
      byRole: [{ role: "lead partner", count: 1 }, { role: "local partner", count: 1 }, { role: null, count: 1 }],
      byStatus: [{ status: "invited", count: 2 }, { status: null, count: 1 }],
    });
  });

  it("filters by kind, role and status, in pages, while the counts stay those of the goal", async () => {
    for (let index = 0; index < 5; index += 1) link(org(`Firm ${index}`), index < 3 ? { status: "asked" } : {});
    link(person("Ada"), { role: "adviser" });

    expect(await list({ memberType: "contact" })).toMatchObject({ total: 1, members: [{ name: "Ada" }], counts: { members: 6 } });
    expect(await list({ role: "adviser" })).toMatchObject({ total: 1, members: [{ name: "Ada" }] });
    expect((await list({ role: null })).total).toBe(5);
    expect((await list({ status: null })).total).toBe(3);
    const page = await list({ status: "asked", page: 2, pageSize: 2 });
    expect(page.total).toBe(3);
    expect(page.members.map((member) => member.name)).toEqual(["Firm 2"]);
  });

  it("lists people of one name once each, page by page, always in the same order", async () => {
    const twins = Array.from({ length: 12 }, () => person("Ann Lee"));
    for (const twin of twins) link(twin);
    const ids = [];
    for (let page = 1; page <= twins.length; page += 1) ids.push((await list({ page, pageSize: 1 })).members[0]!.id);
    expect(ids).toEqual(twins.map((twin) => twin.id).sort((a, b) => a.localeCompare(b)));
  });

  it("counts one with two links once, and reads the values of has_member first", async () => {
    const alder = org("Alder");
    link(alder, { role: "local partner", status: "old" });
    link(alder, { status: "asked" }, { edgeType: "has_member" });
    expect(await list()).toMatchObject({ total: 1, members: [{ role: "local partner", status: "asked" }], counts: { members: 1 } });
  });

  it("shows a role or status only when it is a text", async () => {
    link(org("Alder"), { role: 5, proposedRole: " ", status: { a: 1 } });
    expect((await list()).members[0]).toMatchObject({ role: null, status: null });
  });

  it("leaves out the people that the goal is about", async () => {
    addGoalContacts(goalId, [person("Ada").id]);
    expect(await all()).toMatchObject({ total: 0, counts: { members: 0 } });
  });

  it("leaves out an archived contact and a merged company that were linked by hand", async () => {
    const [kept, gone, ada] = [org("Alder"), org("Alder Ltd"), person("Ada")];
    mergeOrgs({ primaryOrgId: kept.id, secondaryOrgIds: [gone.id], options: { force: true } });
    archiveContact(ada.id, "test");
    link(gone);
    link(ada);
    expect(await all()).toMatchObject({ total: 0, counts: { members: 0 } });
  });

  it("answers for an unknown goal with NOT_FOUND", async () => {
    await expect(list({ goalId: "no-such-goal" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("without includeLocalOnly", () => {
  it("private links and private companies are in no list and no count, and the answer is the same as without them", async () => {
    link(org("Alder"), { status: "asked" });
    const before = await list();
    const hidden = org("Hidden firm");
    link(hidden, { status: "asked" });
    makePrivate(hidden);
    link(person("Bo"), { status: "asked" }, { scope: "local_only" });

    expect(await list()).toEqual(before);
    expect(before.note).toContain("Private links and private companies are left out");
    const found = await all();
    expect(found.members.map(({ name, scope }) => [name, scope])).toEqual([
      ["Alder", "shared"], ["Bo", "local_only"], ["Hidden firm", "local_only"],
    ]);
    expect(found.counts).toMatchObject({ members: 3, byStatus: [{ status: "asked", count: 3 }] });
    expect(found).not.toHaveProperty("note");
  });

  it("private properties of a shared link are not shown", async () => {
    link(org("Alder"), { tier: 1 }, { propertiesPrivate: { fee: 9 } });
    expect(JSON.stringify(await list())).not.toContain("fee");
    expect((await all()).members[0]!.links[0]).toMatchObject({ propertiesPrivate: { fee: 9 } });
  });

  it("only the shared one of two links is read", async () => {
    const alder = org("Alder");
    link(alder, { role: "secret role", status: "secret status" }, { scope: "local_only" });
    link(alder, {}, { edgeType: "has_member" });
    expect((await list()).members[0]).toMatchObject({ role: null, status: null, scope: "shared" });
    expect((await all()).members[0]).toMatchObject({ role: "secret role", status: "secret status", scope: "local_only" });
  });

  it("query_graph hides links from a goal to private companies, whatever their type, and keeps the others", async () => {
    const [alder, birch, open] = [org("Alder"), org("Birch"), org("Open")];
    link(alder, {}, { edgeType: "has_member" });
    link(birch, { status: "asked" });
    link(open);
    makePrivate(alder);
    makePrivate(birch);
    const graph = (input = {}) => invokeAgentTool("query_graph", { nodeType: "goal", nodeId: goalId, ...input }) as Promise<{ edges: { dstId: string }[] }>;
    expect((await graph()).edges.map((edge) => edge.dstId)).toEqual([open.id]);
    expect((await graph({ includeLocalOnly: true })).edges).toHaveLength(3);
  });
});
