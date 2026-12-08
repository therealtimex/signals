import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { POST as invokeRoute } from "@/app/api/agent-tools/invoke/route";
import { DELETE as dashboardDelete } from "@/app/api/goals/[id]/route";
import { db, sqlite } from "@/lib/db/client";
import { contacts, goals, graphEdges, interactions } from "@/lib/db/schema";
import { archiveContact, updateContact } from "@/lib/db/queries/contacts";
import { createPlatformAccount } from "@/lib/db/queries/platform-accounts";
import { createWorkflowRun } from "@/lib/db/queries/workflows";
import { projectOwnerConnectedTo } from "@/lib/graph/relationship-edges";
import { importLinkedInCsv } from "@/lib/platforms/linkedin/csv-import";
import { syncContactsFromLinkedIn } from "@/lib/platforms/sync-linkedin-contacts";
import { listAgentToolsManifest } from "@/lib/agent-tools/registry";
import { resetCoreTables } from "@/test/db";

const linkedin = vi.hoisted(() => ({ connections: [] as Array<Record<string, unknown>> }));

vi.mock("@/lib/platforms/linkedin/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platforms/linkedin/client")>()),
  getConnections: vi.fn(async (_accountId: string, opts: { start?: number }) => ({
    elements: (opts.start ?? 0) === 0 ? linkedin.connections : [],
  })),
}));

// #620: a goal can target the people it is about, through a `targets` edge goal → contact that
// upsert_goal writes (contactIds / removeContactIds) and query_goals reads. A goal linked to exactly
// one contact is achieved when that contact's connect goal is (the Human's answer, b6981d81); every
// other goal number moves only by Add Progress or upsert_goal.currentValue (#565 option A, #613).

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

  describe("single-person goals: achieved when that person connects (Addendum 2)", () => {
    async function owner() {
      const id = await contact("Owner Self");
      updateContact(id, { isSelf: true });
      return id;
    }

    async function connectContact(name = "Ada Judge") {
      return contact(name, { relationshipGoal: "connect" });
    }

    async function goalFor(contactIds: string[], extra: object = {}) {
      return ok("upsert_goal", { ...personGoal, currentValue: 1, contactIds, ...extra });
    }

    const goalRow = (id: string) => db.select().from(goals).where(eq(goals.id, id)).get()!;
    const contactRow = (id: string) => db.select().from(contacts).where(eq(contacts.id, id)).get()!;

    function expectGoalUnchanged(goalId: string, status = "active", currentValue = 1) {
      expect(goalRow(goalId)).toMatchObject({ currentValue, targetValue: 3, status });
    }

    function expectGoalAchieved(goalId: string, currentValue = 3) {
      expect(goalRow(goalId)).toMatchObject({ status: "achieved", currentValue, targetValue: 3 });
    }

    it("(a) connection_accepted on the only linked contact achieves the goal at its target", async () => {
      const c1 = await connectContact();
      const goal = await goalFor([c1]);
      const staleUpdatedAt = 1_000;
      db.update(goals).set({ updatedAt: staleUpdatedAt }).where(eq(goals.id, goal.id)).run();
      await ok("log_interaction", { contactId: c1, interactionType: "connection_accepted" });
      expect(contactRow(c1)).toMatchObject({ relationshipGoal: "connect", relationshipGoalStatus: "achieved" });
      expectGoalAchieved(goal.id);
      expect(goalRow(goal.id).updatedAt).toBeGreaterThan(staleUpdatedAt);
      expect(await queryGoal(goal.id)).toMatchObject({ status: "achieved", currentValue: 3, progressPct: 100 });
    });

    it("(a) achieves the contact and the goal in one transaction: a failed goal write leaves both", async () => {
      const c1 = await connectContact();
      const goal = await goalFor([c1]);
      sqlite.exec(`CREATE TEMP TRIGGER fail_goal BEFORE UPDATE OF status ON goals
        BEGIN SELECT RAISE(ABORT, 'goal write failed'); END;`);
      try {
        const { body } = await invoke("log_interaction", { contactId: c1, interactionType: "connection_accepted" });
        expect(body.success).toBe(false);
      } finally {
        sqlite.exec("DROP TRIGGER IF EXISTS fail_goal");
      }
      expect(contactRow(c1).relationshipGoalStatus).toBe("not_started");
      expect(db.select().from(interactions).where(eq(interactions.contactId, c1)).all()).toHaveLength(0);
      expectGoalUnchanged(goal.id);
    });

    it("(b) a goal linked to two contacts never moves, on any achieving path", async () => {
      await owner();
      const [c1, c2, c3] = [await connectContact(), await connectContact("Bao Judge"), await connectContact("Chi Judge")];
      const goal = await goalFor([c1, c2, c3]);
      await ok("log_interaction", { contactId: c1, interactionType: "connection_accepted" });
      projectOwnerConnectedTo(c2, "sync:linkedin");
      await ok("enrich_contact", { contactId: c3, linkedinConnection: true });
      for (const id of [c1, c2, c3]) expect(contactRow(id).relationshipGoalStatus).toBe("achieved");
      expectGoalUnchanged(goal.id);
    });

    it("(c) paused, missed and already-achieved goals are left alone", async () => {
      const [c1, c2, c3] = [await connectContact(), await connectContact("Bao Judge"), await connectContact("Chi Judge")];
      const paused = await goalFor([c1], { name: "Paused goal", status: "paused" });
      const missed = await goalFor([c2], { name: "Missed goal", status: "missed" });
      const done = await goalFor([c3], { name: "Done goal", status: "achieved" });
      for (const id of [c1, c2, c3]) await ok("log_interaction", { contactId: id, interactionType: "connection_accepted" });
      expectGoalUnchanged(paused.id, "paused");
      expectGoalUnchanged(missed.id, "missed");
      expectGoalUnchanged(done.id, "achieved");
    });

    it("(d) a contact already achieved, then linked, then logged again: the goal is unchanged", async () => {
      const c1 = await connectContact();
      await ok("log_interaction", { contactId: c1, interactionType: "connection_accepted" });
      const goal = await goalFor([c1]);
      await ok("log_interaction", { contactId: c1, interactionType: "connection_accepted" });
      expectGoalUnchanged(goal.id);
    });

    it("(e) a settled run is CONFLICT and changes neither the contact nor the goal", async () => {
      const c1 = await connectContact();
      const goal = await goalFor([c1]);
      const run = createWorkflowRun({ workflowType: "agent", status: "failed", trigger: "user" });
      await fails("log_interaction", { contactId: c1, interactionType: "connection_accepted", runId: run.id }, "CONFLICT");
      await owner();
      await fails("enrich_contact", { contactId: c1, linkedinConnection: true, runId: run.id }, "CONFLICT");
      expect(contactRow(c1).relationshipGoalStatus).toBe("not_started");
      expectGoalUnchanged(goal.id);
    });

    it("(f) a LinkedIn Connections CSV import of that contact achieves the goal", async () => {
      await owner();
      const c1 = await connectContact();
      const goal = await goalFor([c1]);
      const result = importLinkedInCsv([{
        firstName: "Ada", lastName: "Judge", url: "https://www.linkedin.com/in/ada-judge",
        email: "", company: "", position: "", connectedOn: "",
      }]);
      expect(result).toMatchObject({ updated: 1, errors: [] });
      expect(contactRow(c1).relationshipGoalStatus).toBe("achieved");
      expectGoalAchieved(goal.id);
    });

    it("(f) a LinkedIn sync of that contact achieves the goal", async () => {
      await owner();
      const c1 = await connectContact();
      const goal = await goalFor([c1]);
      const account = createPlatformAccount({
        platform: "linkedin", displayName: "Owner", authType: "oauth", credentialsEncrypted: null, status: "active",
      });
      linkedin.connections = [{ id: "ada-judge", localizedFirstName: "Ada", localizedLastName: "Judge" }];
      try {
        const result = await syncContactsFromLinkedIn(account.id, { maxPages: 1 });
        expect(result).toMatchObject({ updated: 1, errors: [] });
      } finally {
        linkedin.connections = [];
      }
      expect(contactRow(c1).relationshipGoalStatus).toBe("achieved");
      expectGoalAchieved(goal.id);
    });

    it("(g) enrich_contact linkedinConnection achieves the goal", async () => {
      await owner();
      const c1 = await connectContact();
      const goal = await goalFor([c1]);
      expect((await ok("enrich_contact", { contactId: c1, linkedinConnection: true })).connectionProjected).toBe(true);
      expect(contactRow(c1).relationshipGoalStatus).toBe("achieved");
      expectGoalAchieved(goal.id);
    });

    it("(h) an agent's upsert_edge connected_to achieves neither the contact nor the goal", async () => {
      const ownerId = await owner();
      const c1 = await connectContact();
      const goal = await goalFor([c1]);
      await ok("upsert_edge", { srcType: "contact", srcId: ownerId, dstType: "contact", dstId: c1, edgeType: "connected_to" });
      expect(contactRow(c1).relationshipGoalStatus).toBe("not_started");
      expectGoalUnchanged(goal.id);
    });

    it("(i) a currentValue above targetValue is never lowered", async () => {
      const c1 = await connectContact();
      const goal = await goalFor([c1], { currentValue: 5 });
      await ok("log_interaction", { contactId: c1, interactionType: "connection_accepted" });
      expectGoalAchieved(goal.id, 5);
    });

    it("(j) a local_only link counts as the goal's one contact", async () => {
      const c1 = await connectContact();
      const goal = await ok("upsert_goal", { ...personGoal, currentValue: 1 });
      await ok("upsert_edge", {
        srcType: "goal", srcId: goal.id, dstType: "contact", dstId: c1, edgeType: "targets", scope: "local_only",
      });
      await ok("log_interaction", { contactId: c1, interactionType: "connection_accepted" });
      expectGoalAchieved(goal.id);
    });

    it("a merge is not an outcome: a two-contact goal whose contacts merge keeps its status and value", async () => {
      const [keep, dup] = [await connectContact(), await connectContact("Ada J.")];
      const goal = await goalFor([keep, dup]);
      // The duplicate connects while the goal still has two people: no change.
      await ok("log_interaction", { contactId: dup, interactionType: "connection_accepted" });
      expectGoalUnchanged(goal.id);
      await ok("merge_contacts", { primaryContactId: keep, secondaryContactIds: [dup] });
      expect((await queryGoal(goal.id)).contactIds).toEqual([keep]);
      expectGoalUnchanged(goal.id);
    });

    it("writes the goal in the caller's open transaction: rolling the import back undoes the goal too", async () => {
      await owner();
      const c1 = await connectContact();
      const goal = await goalFor([c1]);
      expect(() =>
        db.transaction(() => {
          expect(sqlite.inTransaction).toBe(true);
          projectOwnerConnectedTo(c1, "import:linkedin_csv");
          expect(goalRow(goal.id).status).toBe("achieved");
          throw new Error("import rolled back");
        }),
      ).toThrow("import rolled back");
      expect(contactRow(c1).relationshipGoalStatus).toBe("not_started");
      expectGoalUnchanged(goal.id);
      expect(db.select().from(graphEdges).where(eq(graphEdges.edgeType, "connected_to")).all()).toHaveLength(0);
    });

    it("enrich_contact linkedinConnection (nested in its transaction): a failed goal write undoes the whole call", async () => {
      await owner();
      const c1 = await connectContact();
      const goal = await goalFor([c1]);
      sqlite.exec(`CREATE TEMP TRIGGER fail_goal BEFORE UPDATE OF status ON goals
        BEGIN SELECT RAISE(ABORT, 'goal write failed'); END;`);
      try {
        const { body } = await invoke("enrich_contact", { contactId: c1, linkedinConnection: true, headline: "Judge" });
        expect(body.success).toBe(false);
      } finally {
        sqlite.exec("DROP TRIGGER IF EXISTS fail_goal");
      }
      expect(contactRow(c1).relationshipGoalStatus).toBe("not_started");
      expect(db.select().from(graphEdges).where(eq(graphEdges.edgeType, "connected_to")).all()).toHaveLength(0);
      expectGoalUnchanged(goal.id);
    });

    it("leaves a goal with no contact links alone, and a non-connect relationship goal achieves nothing", async () => {
      const plain = await ok("upsert_goal", { ...personGoal, name: "No people", currentValue: 1 });
      const c1 = await contact("Ada Judge", { relationshipGoal: "follow_back" });
      const goal = await goalFor([c1]);
      await ok("log_interaction", { contactId: c1, interactionType: "connection_accepted" });
      expectGoalUnchanged(plain.id);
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
