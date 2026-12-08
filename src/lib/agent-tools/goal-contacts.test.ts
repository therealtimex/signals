import { beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { POST as invokeRoute } from "@/app/api/agent-tools/invoke/route";
import { DELETE as dashboardDelete } from "@/app/api/goals/[id]/route";
import { db } from "@/lib/db/client";
import { contacts, goals, graphEdges } from "@/lib/db/schema";
import { archiveContact, updateContact } from "@/lib/db/queries/contacts";
import { projectOwnerConnectedTo } from "@/lib/graph/relationship-edges";
import { listAgentToolsManifest } from "@/lib/agent-tools/registry";
import { resetCoreTables } from "@/test/db";

// #620: a goal can target the people it is about, through a `targets` edge goal → contact that
// upsert_goal writes (contactIds / removeContactIds) and query_goals reads. Link only: the edge
// never moves a goal's currentValue or status (#565 option A, #613).

async function invoke(tool: string, input: object) {
  const response = await invokeRoute(
    new NextRequest("http://localhost/api/agent-tools/invoke", {
      method: "POST",
      headers: { "Content-Type": "application/json", Host: "localhost" },
      body: JSON.stringify({ tool, input }),
    }),
  );
  return { status: response.status, body: await response.json() };
}

async function ok(tool: string, input: object) {
  const { status, body } = await invoke(tool, input);
  expect(status, `${tool}: ${JSON.stringify(body)}`).toBe(200);
  return body.result;
}

async function fails(tool: string, input: object, code: string) {
  const { status, body } = await invoke(tool, input);
  expect(body.success, JSON.stringify(body)).toBe(false);
  expect(body.code, JSON.stringify(body)).toBe(code);
  return { status, body };
}

async function contact(name: string, extra: object = {}) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return (await ok("create_contact", { name, platform: "linkedin", platformUserId: slug, ...extra })).id as string;
}

const goalRows = () => db.select().from(goals).all();
const contactEdges = (goalId?: string) =>
  db
    .select()
    .from(graphEdges)
    .where(
      and(
        eq(graphEdges.srcType, "goal"),
        eq(graphEdges.dstType, "contact"),
        ...(goalId ? [eq(graphEdges.srcId, goalId)] : []),
      ),
    )
    .all();

async function queryGoal(id: string, includeLocalOnly?: boolean) {
  const result = await ok("query_goals", includeLocalOnly === undefined ? {} : { includeLocalOnly });
  return result.goals.find((g: { id: string }) => g.id === id);
}

const personGoal = {
  name: "Connect with the HackwithBay judges",
  goalType: "pipeline_progression",
  targetValue: 3,
  unit: "connections",
};

describe("upsert_goal contactIds (#620)", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  it("links a goal to contacts on create, and query_goals lists them", async () => {
    const c1 = await contact("Ada Judge");
    const c2 = await contact("Bao Judge");
    const created = await ok("upsert_goal", { ...personGoal, contactIds: [c1, c2] });
    expect(created).toMatchObject({ created: true, contactIds: [c1, c2], nicheIds: [], launchIds: [] });
    expect(contactEdges(created.id)).toEqual([
      expect.objectContaining({ srcId: created.id, dstId: c1, edgeType: "targets", scope: "shared" }),
      expect.objectContaining({ srcId: created.id, dstId: c2, edgeType: "targets", scope: "shared" }),
    ]);
    expect((await queryGoal(created.id)).contactIds).toEqual([c1, c2]);
  });

  it("adds on retry: a natural-key retry unions the contacts, one edge per contact", async () => {
    const [c1, c2, c3] = [await contact("Ada Judge"), await contact("Bao Judge"), await contact("Chi Judge")];
    const first = await ok("upsert_goal", { ...personGoal, contactIds: [c1, c2] });
    const retry = await ok("upsert_goal", { ...personGoal, contactIds: [c2, c3, c3] });
    expect(retry).toMatchObject({ id: first.id, matchedBy: "natural_key", contactIds: [c1, c2, c3] });
    expect(contactEdges(first.id)).toHaveLength(3);
    expect(goalRows()).toHaveLength(1);
  });

  it("removeContactIds removes links; removing a contact that isn't linked, or doesn't exist, is a no-op", async () => {
    const [c1, c2, c3] = [await contact("Ada Judge"), await contact("Bao Judge"), await contact("Chi Judge")];
    const goal = await ok("upsert_goal", { ...personGoal, contactIds: [c1, c2] });
    const removed = await ok("upsert_goal", { id: goal.id, removeContactIds: [c1, c3, "no-such-contact"] });
    expect(removed.contactIds).toEqual([c2]);
    expect(contactEdges(goal.id)).toHaveLength(1);
    expect(contactEdges()).toHaveLength(1);
  });

  it("refuses an id that is both added and removed in one call, before any write", async () => {
    const c1 = await contact("Ada Judge");
    await fails("upsert_goal", { ...personGoal, contactIds: [c1], removeContactIds: [c1] }, "VALIDATION_ERROR");
    expect(goalRows()).toHaveLength(0);
    expect(contactEdges()).toHaveLength(0);
  });

  it("returns NOT_FOUND for an unknown contact and writes nothing, on create and on update", async () => {
    const c1 = await contact("Ada Judge");
    const { status } = await fails("upsert_goal", { ...personGoal, contactIds: [c1, "no-such-contact"] }, "NOT_FOUND");
    expect(status).toBe(404);
    expect(goalRows()).toHaveLength(0);
    expect(contactEdges()).toHaveLength(0);

    const goal = await ok("upsert_goal", { ...personGoal, contactIds: [c1] });
    await fails(
      "upsert_goal",
      { id: goal.id, currentValue: 2, removeContactIds: [c1], contactIds: ["no-such-contact"] },
      "NOT_FOUND",
    );
    expect(goalRows()[0]).toMatchObject({ currentValue: 0 });
    expect(contactEdges(goal.id).map((e) => e.dstId)).toEqual([c1]);
  });

  it("caps contactIds and removeContactIds at 100 ids per call", async () => {
    const ids = Array.from({ length: 101 }, (_, i) => `c${i}`);
    await fails("upsert_goal", { ...personGoal, contactIds: ids }, "VALIDATION_ERROR");
    await fails("upsert_goal", { ...personGoal, removeContactIds: ids }, "VALIDATION_ERROR");
    expect(goalRows()).toHaveLength(0);
  });

  it("reads goal → contact targets edges written with upsert_edge; local_only only with includeLocalOnly", async () => {
    const [c1, c2] = [await contact("Ada Judge"), await contact("Bao Judge")];
    const goal = await ok("upsert_goal", personGoal);
    await ok("upsert_edge", { srcType: "goal", srcId: goal.id, dstType: "contact", dstId: c1, edgeType: "targets" });
    await ok("upsert_edge", {
      srcType: "goal", srcId: goal.id, dstType: "contact", dstId: c2, edgeType: "targets", scope: "local_only",
    });
    expect((await queryGoal(goal.id)).contactIds).toEqual([c1]);
    expect((await queryGoal(goal.id, true)).contactIds).toEqual([c1, c2]);
    // The upsert_goal response reads like query_goals' default: shared links only.
    expect((await ok("upsert_goal", { id: goal.id })).contactIds).toEqual([c1]);
  });

  it("re-adding a private link keeps it private and adds no second edge; removeContactIds removes it", async () => {
    const c1 = await contact("Ada Judge");
    const goal = await ok("upsert_goal", personGoal);
    await ok("upsert_edge", {
      srcType: "goal", srcId: goal.id, dstType: "contact", dstId: c1, edgeType: "targets", scope: "local_only",
    });
    await ok("upsert_goal", { id: goal.id, contactIds: [c1] });
    expect(contactEdges(goal.id)).toEqual([expect.objectContaining({ dstId: c1, scope: "local_only" })]);
    await ok("upsert_goal", { id: goal.id, removeContactIds: [c1] });
    expect(contactEdges(goal.id)).toHaveLength(0);
  });

  it("deleting the goal removes its contact links", async () => {
    const c1 = await contact("Ada Judge");
    const goal = await ok("upsert_goal", { ...personGoal, contactIds: [c1] });
    const response = await dashboardDelete(new NextRequest(`http://localhost/api/goals/${goal.id}`, { method: "DELETE" }), {
      params: Promise.resolve({ id: goal.id }),
    });
    expect(response.status).toBe(200);
    expect(contactEdges()).toHaveLength(0);
    expect(db.select().from(contacts).where(eq(contacts.id, c1)).get()).toBeTruthy();
  });

  it("merging contacts moves the link to the survivor", async () => {
    const [keep, dup, other] = [await contact("Ada Judge"), await contact("Ada J."), await contact("Bao Judge")];
    const one = await ok("upsert_goal", { ...personGoal, contactIds: [dup] });
    const both = await ok("upsert_goal", { ...personGoal, name: "Second goal", contactIds: [keep, dup, other] });
    await ok("merge_contacts", { primaryContactId: keep, secondaryContactIds: [dup] });
    expect((await queryGoal(one.id)).contactIds).toEqual([keep]);
    expect([...(await queryGoal(both.id)).contactIds].sort()).toEqual([keep, other].sort());
    // Both duplicates were linked to the second goal: exactly one link, to the survivor, is left.
    expect(contactEdges(both.id).filter((e) => e.dstId === keep)).toHaveLength(1);
    expect(contactEdges(both.id)).toHaveLength(2);
    expect(contactEdges().filter((e) => e.dstId === dup)).toHaveLength(0);
  });

  it("merging when both duplicates are linked keeps one link, private if either link was", async () => {
    const edge = (goalId: string, contactId: string, scope: "shared" | "local_only") =>
      ok("upsert_edge", { srcType: "goal", srcId: goalId, dstType: "contact", dstId: contactId, edgeType: "targets", scope });
    const [keep, dup] = [await contact("Ada Judge"), await contact("Ada J.")];
    const [keep2, dup2] = [await contact("Bao Judge"), await contact("Bao J.")];
    const g1 = await ok("upsert_goal", personGoal);
    const g2 = await ok("upsert_goal", { ...personGoal, name: "Second goal" });
    await edge(g1.id, keep, "shared");
    await edge(g1.id, dup, "local_only");
    await edge(g2.id, keep2, "local_only");
    await edge(g2.id, dup2, "shared");
    await ok("merge_contacts", { primaryContactId: keep, secondaryContactIds: [dup] });
    await ok("merge_contacts", { primaryContactId: keep2, secondaryContactIds: [dup2] });
    expect(contactEdges(g1.id)).toEqual([expect.objectContaining({ dstId: keep, scope: "local_only" })]);
    expect(contactEdges(g2.id)).toEqual([expect.objectContaining({ dstId: keep2, scope: "local_only" })]);
    expect((await queryGoal(g1.id)).contactIds).toEqual([]);
    expect((await queryGoal(g1.id, true)).contactIds).toEqual([keep]);
  });

  it("refuses an archived or merged-away contact with NOT_FOUND before any write", async () => {
    const [keep, dup, gone] = [await contact("Ada Judge"), await contact("Ada J."), await contact("Gone Judge")];
    await ok("merge_contacts", { primaryContactId: keep, secondaryContactIds: [dup] });
    archiveContact(gone, "test");

    const merged = await fails("upsert_goal", { ...personGoal, contactIds: [dup] }, "NOT_FOUND");
    expect(merged.status).toBe(404);
    expect(merged.body.details).toMatchObject({ contactId: dup, archived: true, mergedIntoContactId: keep });
    const archived = await fails("upsert_goal", { ...personGoal, contactIds: [keep, gone] }, "NOT_FOUND");
    expect(archived.body.details).toEqual({ contactId: gone, archived: true });
    expect(goalRows()).toHaveLength(0);
    expect(contactEdges()).toHaveLength(0);
  });

  it("archiving a linked contact drops its goal link", async () => {
    const [c1, c2] = [await contact("Ada Judge"), await contact("Bao Judge")];
    const goal = await ok("upsert_goal", { ...personGoal, contactIds: [c1, c2] });
    archiveContact(c1, "test");
    expect((await queryGoal(goal.id)).contactIds).toEqual([c2]);
    expect((await queryGoal(goal.id, true)).contactIds).toEqual([c2]);
    // Removing an id that is no longer linked (here, an archived contact) is a no-op, not an error.
    expect((await ok("upsert_goal", { id: goal.id, removeContactIds: [c1] })).contactIds).toEqual([c2]);
  });

  describe("link only: outcomes never move the goal", () => {
    async function linkedConnectGoal() {
      const c1 = await contact("Ada Judge", { relationshipGoal: "connect" });
      const goal = await ok("upsert_goal", { ...personGoal, currentValue: 1, contactIds: [c1] });
      return { c1, goal };
    }

    function expectGoalUnchanged(goalId: string) {
      expect(db.select().from(goals).where(eq(goals.id, goalId)).get()).toMatchObject({
        currentValue: 1,
        targetValue: 3,
        status: "active",
      });
    }

    it("log_interaction connection_accepted achieves the contact's goal and leaves the linked goal alone", async () => {
      const { c1, goal } = await linkedConnectGoal();
      await ok("log_interaction", { contactId: c1, interactionType: "connection_accepted" });
      expect(db.select().from(contacts).where(eq(contacts.id, c1)).get()).toMatchObject({
        relationshipGoal: "connect",
        relationshipGoalStatus: "achieved",
      });
      expectGoalUnchanged(goal.id);
      expect(await queryGoal(goal.id)).toMatchObject({ currentValue: 1, status: "active", progressPct: 33, contactIds: [c1] });
    });

    it("the canonical owner connected_to writer achieves the contact's goal and leaves the linked goal alone", async () => {
      const owner = await contact("Owner Self");
      updateContact(owner, { isSelf: true });
      const { c1, goal } = await linkedConnectGoal();
      projectOwnerConnectedTo(c1, "sync:linkedin");
      expect(db.select().from(contacts).where(eq(contacts.id, c1)).get()).toMatchObject({
        relationshipGoalStatus: "achieved",
      });
      expectGoalUnchanged(goal.id);
    });

    it("enrich_contact linkedinConnection achieves the contact's goal and leaves the linked goal alone", async () => {
      const owner = await contact("Owner Self");
      updateContact(owner, { isSelf: true });
      const { c1, goal } = await linkedConnectGoal();
      const result = await ok("enrich_contact", { contactId: c1, linkedinConnection: true });
      expect(result.connectionProjected).toBe(true);
      expect(db.select().from(contacts).where(eq(contacts.id, c1)).get()).toMatchObject({
        relationshipGoalStatus: "achieved",
      });
      expectGoalUnchanged(goal.id);
    });
  });

  describe("manifest", () => {
    it("advertises contactIds and removeContactIds as optional id arrays and states the 100-id cap", () => {
      // The manifest converter carries no array bounds (json-schema.ts), so the cap is in the text.
      const tool = listAgentToolsManifest().tools.find((t) => t.name === "upsert_goal")!;
      const params = tool.parameters as { properties: Record<string, Record<string, unknown>>; required?: string[] };
      for (const key of ["contactIds", "removeContactIds"]) {
        expect(params.properties[key]).toMatchObject({ type: "array", items: { type: "string" } });
        expect(params.properties[key]!.description).toContain("At most 100 per call");
        expect(params.required ?? []).not.toContain(key);
      }
      expect((tool.parameters as { anyOf: unknown[] }).anyOf).toEqual([
        { required: ["id"] },
        { required: ["name", "goalType"] },
      ]);
    });
  });
});
