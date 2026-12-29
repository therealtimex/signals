import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { db } from "@/lib/db/client";
import { auditGraphIntegrity } from "@/lib/db/graph-integrity";
import { archiveContact, deleteContact } from "@/lib/db/queries/contacts";
import { deleteGoal } from "@/lib/db/queries/goals";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import { graphEdges, orgs } from "@/lib/db/schema";
import { mergeOrgs } from "@/lib/orgs/dedupe/merge";
import { resetCoreTables } from "@/test/db";
import { edgesTo, linkMember, listMembers, makePrivate, org, person, tender, type Ref } from "@/test/goal-members";

/** What happens to a goal's members when records are merged, archived or deleted (#628). */

let goalId: string;
beforeEach(() => {
  resetCoreTables();
  goalId = tender();
});

const link = (member: Ref, ...rest: [Record<string, unknown>?, Parameters<typeof linkMember>[3]?]) => linkMember(goalId, member, ...rest);
const list = () => listMembers(goalId);
const all = () => listMembers(goalId, { includeLocalOnly: true });
const mergeCompanies = (kept: Ref, gone: Ref) =>
  mergeOrgs({ primaryOrgId: kept.id, secondaryOrgIds: [gone.id], options: { force: true } });

describe("a goal's members", () => {
  it("merged contacts leave one member with the survivor's values, private if either was", async () => {
    const [kept, gone, lone] = [person("Ann Lee"), person("Ann Lee"), person("Ann Lee")];
    link(kept, { status: "confirmed" });
    link(gone, { status: "asked" }, { scope: "local_only", propertiesPrivate: { fee: 9 } });
    mergeContacts({ primaryContactId: kept.id, secondaryContactIds: [gone.id] });
    expect((await all()).members).toMatchObject([
      { id: kept.id, status: "confirmed", scope: "local_only", links: [{ propertiesPrivate: { fee: 9 } }] },
    ]);
    mergeContacts({ primaryContactId: lone.id, secondaryContactIds: [kept.id] });
    expect((await all()).members).toMatchObject([{ id: lone.id, status: "confirmed", scope: "local_only" }]);
    expect((await list()).total).toBe(0);
  });

  it("merged companies do the same, and a survivor without values takes those of the other", async () => {
    const [kept, gone] = [org("Alder"), org("Alder Ltd")];
    link(kept);
    link(gone, { status: "asked" }, { scope: "local_only" });
    mergeCompanies(kept, gone);
    expect((await all()).members).toMatchObject([{ id: kept.id, status: "asked", scope: "local_only" }]);
  });

  it("each value that the survivor lacks comes from the other one, and its own role stays", async () => {
    const [kept, gone] = [org("Alder"), org("Alder Ltd")];
    link(kept, { tier: 1, proposedRole: "local partner", contactedBy: "" }, { propertiesPrivate: { fee: 9 } });
    link(gone, { tier: 2, role: "lead partner", status: "asked", contactedBy: "Kim" }, { propertiesPrivate: { fee: 5, margin: 3 } });
    mergeCompanies(kept, gone);
    expect((await all()).members).toMatchObject([{ id: kept.id, role: "local partner", status: "asked", scope: "shared" }]);
    const [edge] = edgesTo(kept);
    expect(JSON.parse(edge!.properties!)).toEqual({ tier: 1, proposedRole: "local partner", status: "asked", contactedBy: "Kim" });
    expect(JSON.parse(edge!.propertiesPrivate!)).toEqual({ fee: 9, margin: 3 });
  });

  it.each([
    ["companies", () => [org("Alder"), org("Alder Ltd"), org("Alder Inc")], mergeCompanies],
    ["people", () => [person("Ann Lee"), person("Ann Lee"), person("Ann Lee")],
      (kept: Ref, gone: Ref) => mergeContacts({ primaryContactId: kept.id, secondaryContactIds: [gone.id] })],
  ])("merged %s: a missing weight comes from the other one, and text that can't be read stays", (_kind, create, merge) => {
    const [kept, gone, last] = create() as [Ref, Ref, Ref];
    const change = ({ id }: Ref, fields: Partial<typeof graphEdges.$inferInsert>) =>
      db.update(graphEdges).set(fields).where(eq(graphEdges.dstId, id)).run();
    for (const member of [kept, gone, last]) link(member, { status: "asked" });
    change(kept, { properties: "{broken" });
    change(gone, { weight: 0.8 });
    change(last, { weight: 0.3 });
    merge(kept, gone);
    merge(kept, last);
    expect(edgesTo(kept)).toMatchObject([{ weight: 0.8, properties: "{broken" }]);
  });

  it("a private note that a person typed stays as it is, and fills a link without one", () => {
    const [kept, gone, last] = [org("Alder"), org("Alder Ltd"), org("Alder Inc")];
    link(kept);
    for (const member of [gone, last]) link(member, {}, { propertiesPrivate: { fee: 5 } });
    db.update(graphEdges).set({ propertiesPrivate: "Met at the fair" }).where(eq(graphEdges.dstId, gone.id)).run();
    mergeCompanies(kept, gone);
    mergeCompanies(kept, last);
    expect(edgesTo(kept).map((edge) => edge.propertiesPrivate)).toEqual(["Met at the fair"]);
  });

  it("the link of a private company stays private when it moves to a shared one", async () => {
    const [kept, gone] = [org("Alder"), org("Alder Ltd")];
    link(gone, { status: "asked" });
    makePrivate(gone);
    mergeCompanies(kept, gone);
    expect((await list()).total).toBe(0);
    expect((await all()).members).toMatchObject([{ id: kept.id, status: "asked", scope: "local_only" }]);
  });

  it("it stays private, too, when the shared company was a member already", async () => {
    const [kept, gone] = [org("Alder"), org("Alder Ltd")];
    link(kept, { status: "confirmed" });
    link(gone, { status: "asked" });
    makePrivate(gone);
    mergeCompanies(kept, gone);
    expect((await all()).members).toMatchObject([{ id: kept.id, status: "confirmed", scope: "local_only" }]);
  });

  it("a shared link becomes private when it moves to a private company", async () => {
    const [kept, gone] = [org("Alder"), org("Alder Ltd")];
    link(gone);
    makePrivate(kept);
    mergeCompanies(kept, gone);
    expect(edgesTo(kept).map((edge) => edge.scope)).toEqual(["local_only"]);
  });

  it("other links of a private company keep their scope in a merge", () => {
    const [kept, gone, ada] = [org("Alder"), org("Alder Ltd"), person("Ada")];
    upsertGraphEdge({ srcType: "contact", srcId: ada.id, dstType: "org", dstId: gone.id, edgeType: "advisor_of" });
    makePrivate(gone);
    mergeCompanies(kept, gone);
    expect(edgesTo(kept).map((edge) => edge.scope)).toEqual(["shared"]);
  });

  it("an archived or deleted contact and a deleted goal leave no link behind", async () => {
    const [ada, bo, alder] = [person("Ada"), person("Bo"), org("Alder")];
    for (const member of [ada, bo, alder]) link(member);
    archiveContact(ada.id, "test");
    deleteContact(bo.id);
    expect((await all()).members).toMatchObject([{ id: alder.id }]);
    deleteGoal(goalId);
    expect(db.select().from(graphEdges).all()).toEqual([]);
    expect(db.select().from(orgs).all()).toHaveLength(1);
    expect(auditGraphIntegrity().issues).toEqual([]);
  });
});
