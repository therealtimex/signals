import { beforeEach, describe, expect, it } from "vitest";
import { db, sqlite } from "@/lib/db/client";
import { graphEdges } from "@/lib/db/schema";
import { createContact, getContactById, updateContact } from "@/lib/db/queries/contacts";
import { findOwnerConnection } from "@/lib/db/queries/connect-goal";
import { queryGraphEdges, upsertGraphEdge } from "@/lib/db/queries/graph";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { importLinkedInCsv } from "@/lib/platforms/linkedin/csv-import";
import { resetCoreTables } from "@/test/db";
import { createWorkflowRun } from "@/lib/db/queries/workflows";
import { deriveRelationship } from "@/lib/db/queries/contact-explore";

beforeEach(() => resetCoreTables());

function pair() {
  const owner = createContact({ name: "Owner" });
  updateContact(owner.id, { isSelf: true });
  const contact = createContact({ name: "Connection", relationshipGoal: "connect" });
  const [min, max] = [owner.id, contact.id].sort();
  return { owner, contact, min, max };
}

describe("connection writes (#617)", () => {
  it("normalizes an agent's reverse connection for endpoint-keyed readers", async () => {
    const { contact, min, max } = pair();
    await invokeAgentTool("upsert_edge", {
      srcType: "contact", srcId: max, dstType: "contact", dstId: min,
      edgeType: "connected_to", source: "sync:linkedin",
    });
    expect(db.select().from(graphEdges).get()).toMatchObject({ srcId: min, dstId: max });
    expect(queryGraphEdges({ srcId: min, dstId: max, edgeTypes: ["connected_to"] }))
      .toEqual([expect.objectContaining({ source: "agent:upsert_edge" })]);
    expect(findOwnerConnection(contact.id)).toMatchObject({ source: "agent:upsert_edge" });
    expect(getContactById(contact.id)?.relationshipGoalStatus).toBe("not_started");
  });

  it("keeps private scope on a reverse write and a later scope-less write", async () => {
    const { contact, min, max } = pair();
    const input = { srcType: "contact", srcId: max, dstType: "contact", dstId: min, edgeType: "connected_to" };
    await invokeAgentTool("upsert_edge", { ...input, scope: "local_only" });
    await invokeAgentTool("upsert_edge", input);
    expect(queryGraphEdges({ srcId: min, dstId: max })).toHaveLength(0);
    expect(queryGraphEdges({ srcId: min, dstId: max, includeLocalOnly: true }))
      .toEqual([expect.objectContaining({ scope: "local_only" })]);
    expect(findOwnerConnection(contact.id)).not.toBeNull();
    expect(getContactById(contact.id)?.relationshipGoalStatus).toBe("not_started");
    await invokeAgentTool("upsert_edge", { ...input, scope: "shared" });
    expect(queryGraphEdges({ srcId: min, dstId: max })).toHaveLength(0);
    await invokeAgentTool("upsert_edge", { ...input, scope: "shared", includeLocalOnly: true });
    expect(queryGraphEdges({ srcId: min, dstId: max })).toHaveLength(1);
  });

  it.each([false, true])(
    "narrows every stored orientation when explicitly made private (canonical exists: %s)",
    async (canonicalExists) => {
      const { contact, min, max } = pair();
      const reverse = upsertGraphEdge({
        srcType: "contact", srcId: max, dstType: "contact", dstId: min,
        edgeType: "connected_to", scope: "shared", source: "legacy", weight: 0.4,
      });
      const canonical = canonicalExists ? upsertGraphEdge({
        srcType: "contact", srcId: min, dstType: "contact", dstId: max,
        edgeType: "connected_to", scope: "shared",
      }) : undefined;
      const follows = upsertGraphEdge({
        srcType: "contact", srcId: max, dstType: "contact", dstId: min,
        edgeType: "follows", scope: "shared",
      });

      await invokeAgentTool("upsert_edge", {
        srcType: "contact", srcId: max, dstType: "contact", dstId: min,
        edgeType: "connected_to", scope: "local_only",
      });

      expect(queryGraphEdges({ srcId: min, dstId: max, edgeTypes: ["connected_to"] })).toEqual([]);
      const stored = queryGraphEdges({
        srcId: min, dstId: max, edgeTypes: ["connected_to"], includeLocalOnly: true,
      });
      expect(stored).toHaveLength(2);
      expect(stored.every(edge => edge.scope === "local_only")).toBe(true);
      expect(stored).toContainEqual(expect.objectContaining({
        id: reverse.id, srcId: max, dstId: min, source: "legacy", weight: 0.4,
      }));
      if (canonical) expect(stored).toContainEqual(expect.objectContaining({ id: canonical.id }));
      expect(queryGraphEdges({ edgeTypes: ["follows"] }))
        .toEqual([expect.objectContaining({ id: follows.id, scope: "shared" })]);
      expect(getContactById(contact.id)?.relationshipGoalStatus).toBe("not_started");
    },
  );

  it.each([["min", "max"], ["max", "min"]] as const)("stores the values of the call that makes a shared connection private (%s to %s)", async (from, to) => {
    const ids = pair();
    const edge = { srcType: "contact", srcId: ids[from], dstType: "contact", dstId: ids[to], edgeType: "connected_to" } as const;
    await invokeAgentTool("upsert_edge", { ...edge, weight: 1 });
    const narrowed = await invokeAgentTool("upsert_edge", { ...edge, weight: 5, properties: { a: 1 }, scope: "local_only" });
    expect(narrowed).toMatchObject({ scope: "local_only" });
    expect(narrowed).not.toHaveProperty("kept");
    expect(db.select().from(graphEdges).all()).toMatchObject([{ weight: 5, properties: '{"a":1}', scope: "local_only" }]);
    expect(await invokeAgentTool("upsert_edge", { ...edge, weight: 9, scope: "local_only" })).toMatchObject({ kept: ["weight"] });
    expect(db.select().from(graphEdges).all()).toMatchObject([{ weight: 5 }]);
  });

  it("already reads a legacy reverse private connection without rewriting it", () => {
    const { contact, min, max } = pair();
    upsertGraphEdge({ srcType: "contact", srcId: max, dstType: "contact", dstId: min,
      edgeType: "connected_to", scope: "local_only", source: "agent" });
    expect(findOwnerConnection(contact.id)).toMatchObject({ source: "agent" });
    expect(queryGraphEdges({ srcId: min, dstId: max, edgeTypes: ["connected_to"] })).toHaveLength(0);
    expect(queryGraphEdges({ srcId: min, dstId: max, edgeTypes: ["connected_to"], includeLocalOnly: true }))
      .toEqual([expect.objectContaining({ srcId: max, dstId: min, scope: "local_only" })]);
    expect(db.select().from(graphEdges).get()).toMatchObject({ srcId: max, dstId: min, scope: "local_only" });
    expect(deriveRelationship(contact.id, min === contact.id ? max : min)).toBeNull();
  });

  it("rolls reverse-row narrowing back when the canonical private write fails", async () => {
    const { min, max } = pair();
    const reverse = upsertGraphEdge({
      srcType: "contact", srcId: max, dstType: "contact", dstId: min,
      edgeType: "connected_to", scope: "shared", source: "legacy",
    });
    sqlite.exec("CREATE TEMP TRIGGER reject_private_connection BEFORE INSERT ON graph_edges WHEN NEW.edge_type = 'connected_to' BEGIN SELECT RAISE(ABORT, 'test rejects private connection'); END");
    try {
      await expect(invokeAgentTool("upsert_edge", {
        srcType: "contact", srcId: min, dstType: "contact", dstId: max,
        edgeType: "connected_to", scope: "local_only",
      })).rejects.toThrow("test rejects private connection");
      expect(db.select().from(graphEdges).all()).toEqual([
        expect.objectContaining({ id: reverse.id, srcId: max, dstId: min, scope: "shared" }),
      ]);
    } finally {
      sqlite.exec("DROP TRIGGER reject_private_connection");
    }
  });

  it("canonicalizes non-owner pairs and preserves directed follows and their origin", async () => {
    const a = createContact({ name: "A" });
    const b = createContact({ name: "B" });
    const [min, max] = [a.id, b.id].sort();
    for (const [srcId, dstId] of [[max, min], [min, max]]) {
      await invokeAgentTool("upsert_edge", { srcType: "contact", srcId, dstType: "contact", dstId, edgeType: "connected_to", weight: 0.8 });
    }
    expect(queryGraphEdges({ edgeTypes: ["connected_to"] })).toEqual([
      expect.objectContaining({ srcId: min, dstId: max, weight: 0.8 }),
    ]);
    await invokeAgentTool("upsert_edge", { srcType: "contact", srcId: max, dstType: "contact", dstId: min,
      edgeType: "follows", source: "sync:linkedin" });
    expect(queryGraphEdges({ edgeTypes: ["follows"] })).toEqual([
      expect.objectContaining({ srcId: max, dstId: min, source: "agent:upsert_edge" }),
    ]);
  });

  it("does not widen a legacy private edge when a canonical write omits scope", async () => {
    const { min, max } = pair();
    upsertGraphEdge({ srcType: "contact", srcId: max, dstType: "contact", dstId: min,
      edgeType: "connected_to", scope: "local_only" });
    await invokeAgentTool("upsert_edge", { srcType: "contact", srcId: min, dstType: "contact", dstId: max, edgeType: "connected_to" });
    expect(queryGraphEdges({ edgeTypes: ["connected_to"] })).toHaveLength(0);
    expect(queryGraphEdges({ srcId: min, dstId: max, edgeTypes: ["connected_to"], includeLocalOnly: true })).toEqual([
      expect.objectContaining({ srcId: max, dstId: min, scope: "local_only" }),
    ]);
  });

  it("reads a legacy shared reverse edge in preflight and contact Explore", () => {
    const { owner, contact, min, max } = pair();
    upsertGraphEdge({ srcType: "contact", srcId: max, dstType: "contact", dstId: min,
      edgeType: "connected_to", source: "agent" });
    expect(findOwnerConnection(contact.id)).not.toBeNull();
    expect(queryGraphEdges({ srcId: min, dstId: max, edgeTypes: ["connected_to"] }))
      .toEqual([expect.objectContaining({ srcId: max, dstId: min })]);
    expect(deriveRelationship(contact.id, owner.id)).toEqual({ label: "Connected", edgeType: "connected_to" });
    upsertGraphEdge({ srcType: "contact", srcId: max, dstType: "contact", dstId: min, edgeType: "follows" });
    expect(queryGraphEdges({ srcId: min, dstId: max, edgeTypes: ["follows"] })).toHaveLength(0);
    expect(queryGraphEdges({ srcId: min, dstId: max, edgeTypes: ["connected_to", "follows"] }))
      .toEqual([expect.objectContaining({ edgeType: "connected_to" })]);
  });

  it("cannot achieve a goal through upsert_edge, even with a spoofed import source and settled run", async () => {
    const { contact, min, max } = pair();
    const run = createWorkflowRun({ workflowType: "import", status: "failed", trigger: "user" });
    await invokeAgentTool("upsert_edge", { srcType: "contact", srcId: max, dstType: "contact", dstId: min,
      edgeType: "connected_to", source: "import:linkedin_csv", runId: run.id });
    expect(getContactById(contact.id)?.relationshipGoalStatus).toBe("not_started");
    expect(findOwnerConnection(contact.id)).toMatchObject({ source: "agent:upsert_edge" });
  });

  it("refuses an import goal write from a settled run before enrichment or edge writes", async () => {
    const { contact } = pair();
    const run = createWorkflowRun({ workflowType: "import", status: "failed", trigger: "user" });
    await expect(invokeAgentTool("enrich_contact", {
      contactId: contact.id, linkedinConnection: true, runId: run.id, company: "Must not be stored",
    })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(getContactById(contact.id)).toMatchObject({ company: null, relationshipGoalStatus: "not_started" });
    expect(queryGraphEdges({ edgeTypes: ["connected_to"], includeLocalOnly: true })).toHaveLength(0);
  });

  it("gives the CLI import signal the same edge and goal effects as the dashboard import", async () => {
    const { contact, min, max } = pair();
    const run = createWorkflowRun({ workflowType: "import", status: "running", trigger: "user" });
    await invokeAgentTool("enrich_contact", { contactId: contact.id, linkedinConnection: true, runId: run.id });
    const cliEdges = queryGraphEdges({ srcId: min, dstId: max });
    expect(cliEdges).toEqual([
      expect.objectContaining({ edgeType: "connected_to", source: "import:linkedin_csv", scope: "shared" }),
    ]);
    expect(getContactById(contact.id)?.relationshipGoalStatus).toBe("achieved");
    const result = importLinkedInCsv([{ firstName: "Dashboard", lastName: "Peer", email: "",
      url: "https://www.linkedin.com/in/dashboard-peer", company: "", position: "", connectedOn: "01 Dec 2026" }]);
    expect(result.errors).toHaveLength(0);
    const edges = db.select().from(graphEdges).all().filter(e => e.edgeType === "connected_to");
    expect(edges).toHaveLength(2);
    const dashboardEdge = edges.find(edge => edge.id !== cliEdges[0].id);
    expect(dashboardEdge).toMatchObject({ source: cliEdges[0].source, scope: cliEdges[0].scope });
  });

  it.each(["canonical", "legacy reverse"] as const)(
    "keeps an existing %s private connection when the CLI import signal achieves a goal",
    async (direction) => {
      const { contact, min, max } = pair();
      const [srcId, dstId] = direction === "canonical" ? [min, max] : [max, min];
      const existing = upsertGraphEdge({
        srcType: "contact", srcId, dstType: "contact", dstId,
        edgeType: "connected_to", scope: "local_only", source: "agent:upsert_edge",
      });
      const run = createWorkflowRun({ workflowType: "import", status: "running", trigger: "user" });

      await expect(invokeAgentTool("enrich_contact", {
        contactId: contact.id, linkedinConnection: true, runId: run.id, company: "Imported company",
      })).resolves.toMatchObject({ connectionProjected: true });

      expect(getContactById(contact.id)).toMatchObject({
        company: "Imported company", relationshipGoalStatus: "achieved",
      });
      const connections = db.select().from(graphEdges).all().filter(e => e.edgeType === "connected_to");
      expect(connections.filter(e => e.scope === "shared")).toEqual([]);
      expect(connections).toEqual([
        expect.objectContaining({ id: existing.id, srcId, dstId, scope: "local_only" }),
      ]);
    },
  );

  it("rolls enrichment and goal changes back when the import edge cannot be stored", async () => {
    const { contact } = pair();
    sqlite.exec("CREATE TEMP TRIGGER reject_connection BEFORE INSERT ON graph_edges WHEN NEW.edge_type = 'connected_to' BEGIN SELECT RAISE(ABORT, 'test rejects connection'); END");
    try {
      await expect(invokeAgentTool("enrich_contact", { contactId: contact.id, linkedinConnection: true, company: "Must roll back" }))
        .rejects.toThrow("test rejects connection");
      expect(getContactById(contact.id)).toMatchObject({ company: null, relationshipGoalStatus: "not_started" });
    } finally {
      sqlite.exec("DROP TRIGGER reject_connection");
    }
  });

  it("reports no projection without an owner and leaves the goal unchanged", async () => {
    const contact = createContact({ name: "No owner", relationshipGoal: "connect" });
    await expect(invokeAgentTool("enrich_contact", { contactId: contact.id, linkedinConnection: true }))
      .resolves.toMatchObject({ connectionProjected: false });
    expect(getContactById(contact.id)?.relationshipGoalStatus).toBe("not_started");
    expect(queryGraphEdges({ edgeTypes: ["connected_to"] })).toHaveLength(0);
  });
});
