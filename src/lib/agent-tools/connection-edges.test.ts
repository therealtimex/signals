import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/lib/db/client";
import { graphEdges } from "@/lib/db/schema";
import { createContact, getContactById, updateContact } from "@/lib/db/queries/contacts";
import { findOwnerConnection } from "@/lib/db/queries/connect-goal";
import { queryGraphEdges, upsertGraphEdge } from "@/lib/db/queries/graph";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { importLinkedInCsv } from "@/lib/platforms/linkedin/csv-import";
import { resetCoreTables } from "@/test/db";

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
    expect(queryGraphEdges({ srcId: min, dstId: max, edgeTypes: ["connected_to"] }))
      .toEqual([expect.objectContaining({ source: "agent:upsert_edge" })]);
    expect(findOwnerConnection(contact.id)).toEqual({ source: "agent:upsert_edge" });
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
    expect(queryGraphEdges({ srcId: min, dstId: max })).toHaveLength(1);
  });

  it("already reads a legacy reverse private connection without rewriting it", () => {
    const { contact, min, max } = pair();
    upsertGraphEdge({ srcType: "contact", srcId: max, dstType: "contact", dstId: min,
      edgeType: "connected_to", scope: "local_only", source: "agent" });
    expect(findOwnerConnection(contact.id)).toEqual({ source: "agent" });
    expect(db.select().from(graphEdges).get()).toMatchObject({ srcId: max, dstId: min, scope: "local_only" });
  });

  it("gives the CLI import signal the same edge and goal effects as the dashboard import", async () => {
    const { contact, min, max } = pair();
    await invokeAgentTool("enrich_contact", { contactId: contact.id, linkedinConnection: true });
    expect(queryGraphEdges({ srcId: min, dstId: max })).toEqual([
      expect.objectContaining({ edgeType: "connected_to", source: "import:linkedin_csv", scope: "shared" }),
    ]);
    expect(getContactById(contact.id)?.relationshipGoalStatus).toBe("achieved");
    const result = importLinkedInCsv([{ firstName: "Dashboard", lastName: "Peer", email: "",
      url: "https://www.linkedin.com/in/dashboard-peer", company: "", position: "", connectedOn: "01 Dec 2026" }]);
    expect(result.errors).toHaveLength(0);
    expect(db.select().from(graphEdges).all().filter(e => e.edgeType === "connected_to"))
      .toHaveLength(2);
  });
});
