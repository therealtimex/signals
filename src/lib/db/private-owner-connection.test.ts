import { and, eq, or } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invokeAgentTool } from "@/lib/agent-tools/invoke";
import { mergeContacts } from "@/lib/contacts/dedupe/merge";
import { db, sqlite } from "@/lib/db/client";
import { getGraphIntegritySummary, runGraphIntegrityJob, runGraphIntegrityJobAtBoot } from "@/lib/db/graph-integrity";
import { findOwnerConnection, isConnectGoalFromPrivateRecord } from "@/lib/db/queries/connect-goal";
import { getContactExploreCard } from "@/lib/db/queries/contact-explore";
import {
  archiveContact, createContact, deleteContact, getContactById, restoreContact, restoreContactsByWorkflowRun, updateContact,
} from "@/lib/db/queries/contacts";
import { getExploreMap } from "@/lib/db/queries/explore-map";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import { listOrgPeople } from "@/lib/db/queries/org-people";
import { getOrgRelationshipSummary } from "@/lib/db/queries/org-relationships";
import { graphEdges, workflowRuns } from "@/lib/db/schema";
import { projectOwnerConnectedTo } from "@/lib/graph/relationship-edges";
import { preflightGoalTacticDispatch } from "@/lib/workflows/dispatch-goal-tactic";
import { resetCoreTables } from "@/test/db";

let owner = "", ada = "", bea = "", org = "";
const links = (id = ada) =>
  db.select().from(graphEdges).where(or(eq(graphEdges.srcId, id), eq(graphEdges.dstId, id))).all()
    .map(({ edgeType, scope }) => `${edgeType} ${scope}`).sort();
const link = (srcId: string, dstId: string, edgeType = "connected_to", scope: "shared" | "local_only" = "local_only") =>
  upsertGraphEdge({ srcType: "contact", srcId, dstType: "contact", dstId, edgeType, scope, source: "import:linkedin_csv" });
const importAgain = (id = ada) => projectOwnerConnectedTo(id, "import:linkedin_csv");
const isGoalPrivate = () => isConnectGoalFromPrivateRecord(getContactById(ada)!);
const PRIVATE = ["connected_to local_only"];

beforeEach(() => {
  resetCoreTables();
  owner = createContact({ name: "Owner", isSelf: true }).id;
  ada = createContact({ name: "Ada Example", company: "Example Robotics", title: "Engineer" }).id;
  bea = createContact({ name: "Bea Example", company: "Example Robotics", title: "Designer" }).id;
  org = getContactById(ada)!.currentEmployment!.orgId;
});

describe("archiving a contact", () => {
  it.each<[string, () => unknown]>([
    ["", () => {}],
    [", with a start", runGraphIntegrityJobAtBoot],
    [", with a repair", () => runGraphIntegrityJob({ repair: true })],
  ])("keeps a private connection with the owner until the next import%s", async (_name, meanwhile) => {
    updateContact(ada, { relationshipGoal: "connect", relationshipGoalStatus: "in_progress" });
    projectOwnerConnectedTo(ada, "import:linkedin_csv", "local_only");
    expect(isGoalPrivate()).toBe(true);
    archiveContact(ada, "not a fit");
    await meanwhile();
    importAgain();
    expect([links(), isGoalPrivate()]).toEqual([PRIVATE, true]);
    restoreContact(ada);
    importAgain();
    expect(links()).toEqual([...PRIVATE, "works_at shared"]);
    expect(isGoalPrivate()).toBe(true);
  });

  it("keeps it for everybody whom a run archived", () => {
    db.insert(workflowRuns).values({ id: "prune", workflowType: "agent", status: "completed" }).run();
    for (const id of [ada, bea]) {
      link(id, owner);
      archiveContact(id, "not a fit", "prune");
    }
    expect(restoreContactsByWorkflowRun("prune")).toBe(2);
    for (const id of [ada, bea]) {
      importAgain(id);
      expect(links(id)).toEqual([...PRIVATE, "works_at shared"]);
    }
  });

  it("removes every other link, also at the next start", async () => {
    const others = () => {
      link(ada, owner, "connected_to", "shared");
      link(ada, bea);
      link(ada, owner, "follows");
      link(owner, ada, "relationship");
    };
    others();
    archiveContact(ada, "not a fit");
    expect(links()).toEqual([]);
    others();
    await runGraphIntegrityJobAtBoot();
    expect(links()).toEqual([]);
  });

  it("removes the links of the owner", () => {
    link(ada, owner);
    archiveContact(owner, "a mistake");
    expect(links(owner)).toEqual([]);
  });

  it("does nothing by halves", () => {
    link(ada, owner, "follows", "shared");
    sqlite.exec("CREATE TEMP TRIGGER refuse BEFORE DELETE ON graph_edges BEGIN SELECT RAISE(ABORT, 'no'); END");
    expect(() => archiveContact(ada, "not a fit")).toThrow();
    sqlite.exec("DROP TRIGGER refuse");
    expect(getContactById(ada)!.metadata).not.toContain("archived");
  });

  it("isn't deleting it: that removes every link", () => {
    link(ada, owner);
    archiveContact(ada, "not a fit");
    deleteContact(ada);
    expect(db.select().from(graphEdges).where(eq(graphEdges.edgeType, "connected_to")).all()).toEqual([]);
  });
});

describe("a private connection of an archived contact", () => {
  /** What is answered now, with everything that it writes taken back. */
  async function answered(ask: () => unknown) {
    sqlite.exec("BEGIN");
    try { return await ask(); } finally { sqlite.exec("ROLLBACK"); }
  }
  const query = (tool: string, input: object) => () => invokeAgentTool(tool, input);
  const preflight = () => preflightGoalTacticDispatch(
    { platform: "linkedin", goal: "connect", contact: { id: ada, name: "Ada Example", showPrivateConnection: true } },
    { resolveTarget: () => null } as never,
  );
  const READERS: [string, () => unknown][] = [
    ["query_graph of the owner", () => query("query_graph", { nodeType: "contact", nodeId: owner })()],
    ["query_graph of the owner, private entries too", () => query("query_graph", { nodeType: "contact", nodeId: owner, includeLocalOnly: true })()],
    ["query_graph of the contact", () => query("query_graph", { nodeType: "contact", nodeId: ada })()],
    ["the company", () => getOrgRelationshipSummary(org)],
    ["the company, private entries too", () => getOrgRelationshipSummary(org, { includeLocalOnly: true })],
    ["the people of the company, private entries too", () => listOrgPeople(org, { includeLocalOnly: true })],
    ["the map", () => getExploreMap()],
    ["the card on the map", () => getContactExploreCard(ada)],
    ["query_contacts", () => query("query_contacts", { includeArchived: true })()],
    ["get_contact, private entries too", () => query("get_contact", { contactId: ada, includeLocalOnly: true })()],
    ["the check before a goal is started", preflight],
    ["the owner's connection", () => findOwnerConnection(ada)],
    ["enrich_contact", () => query("enrich_contact", { contactId: ada, linkedinConnection: true })()],
    ["merge_contacts", () => query("merge_contacts", { primaryContactId: bea, secondaryContactIds: [ada] })()],
    ["merge_contacts, when the other one is connected", () => {
      // In the same direction as the other one, so that the merge drops one of the two.
      link(bea, owner, "connected_to", "shared");
      return query("merge_contacts", { primaryContactId: bea, secondaryContactIds: [ada] })();
    }],
  ];
  it.each(READERS)("changes nothing in %s", async (_name, ask) => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 0, 12) });
    try {
      link(ada, owner);
      const alive = await answered(ask);
      archiveContact(ada, "not a fit");
      expect(links()).toEqual(PRIVATE);
      const kept = await answered(ask);
      db.delete(graphEdges).where(and(eq(graphEdges.edgeType, "connected_to"), eq(graphEdges.srcId, ada))).run();
      expect(kept).toEqual(await answered(ask));
      if (_name.includes("query_graph of the owner, private")) expect(alive).not.toEqual(kept);
    } finally { vi.useRealTimers(); }
  });

  it("doesn't lead to a colleague", () => {
    link(ada, owner);
    link(ada, bea, "follows", "shared");
    const paths = () => getOrgRelationshipSummary(org, { includeLocalOnly: true }).paths.map((path) => JSON.stringify(path)).join();
    expect(paths()).toContain("Ada Example");
    archiveContact(ada, "not a fit");
    expect(paths()).not.toContain("connected to Ada Example");
  });

  it("is an answer to the question for its own links, with private entries", async () => {
    link(ada, owner);
    archiveContact(ada, "not a fit");
    expect(await invokeAgentTool("query_graph", { nodeType: "contact", nodeId: ada, includeLocalOnly: true }))
      .toMatchObject({ edgeCount: 1, edges: [{ edgeType: "connected_to", scope: "local_only" }] });
  });

  it("isn't an issue of the graph", () => {
    link(ada, owner);
    archiveContact(ada, "not a fit");
    expect(getGraphIntegritySummary()).toMatchObject({ issueCount: 0, sampleIssues: [] });
  });

  it("moves with a merge", () => {
    link(ada, owner);
    archiveContact(ada, "not a fit");
    mergeContacts({ primaryContactId: bea, secondaryContactIds: [ada] });
    importAgain(bea);
    expect(links(bea)).toEqual([...PRIVATE, "works_at shared"]);
    expect(links()).toEqual([]);
  });
});
