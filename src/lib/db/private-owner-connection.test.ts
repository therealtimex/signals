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

let owner = "", ada = "", bea = "", cleo = "", org = "";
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
  cleo = createContact({ name: "Cleo Example" }).id;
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

  const markOwner = (id: string) => void updateContact(id, { isSelf: true });
  it.each<[string, () => unknown]>([
    ["somebody else is the owner at a start", async () => {
      archiveContact(ada, "not a fit");
      markOwner(bea);
      await runGraphIntegrityJobAtBoot();
      markOwner(owner);
      restoreContact(ada);
    }],
    ["somebody else is the owner at that time", async () => {
      markOwner(bea);
      archiveContact(ada, "not a fit");
      markOwner(owner);
      await runGraphIntegrityJobAtBoot();
      restoreContact(ada);
    }],
    ["the owner is archived and restored", async () => {
      archiveContact(owner, "a mistake");
      await runGraphIntegrityJobAtBoot();
      restoreContact(owner);
      markOwner(owner);
    }],
  ])("keeps a private connection when %s", async (_name, change) => {
    link(ada, owner);
    importAgain(cleo);
    await change();
    importAgain();
    importAgain(cleo);
    expect(links().filter((one) => one.startsWith("connected_to"))).toEqual(PRIVATE);
    expect(links(cleo)).toEqual(["connected_to shared"]);
  });

  it("removes every other link, also at the next start", async () => {
    const others = () => {
      link(ada, owner, "connected_to", "shared");
      link(ada, bea, "follows");
      upsertGraphEdge({ srcType: "contact", srcId: ada, dstType: "org", dstId: org, edgeType: "connected_to", scope: "local_only" });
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
    link(ada, owner, "connected_to", "shared");
    link(owner, bea, "follows");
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
  async function answered<T>(ask: () => T) {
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
    ["query_graph of a colleague, private entries too", () => query("query_graph", { nodeType: "contact", nodeId: bea, includeLocalOnly: true })()],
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
  it.each(READERS.flatMap(([name, ask]) => [[name, "the owner", ask], [name, "a colleague", ask]] as const))("changes nothing in %s: one with %s", async (_name, who, ask) => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 0, 12) });
    try {
      link(ada, who === "the owner" ? owner : bea);
      const alive = await answered(ask);
      archiveContact(ada, "not a fit");
      expect(links()).toEqual(PRIVATE);
      const kept = await answered(ask);
      db.delete(graphEdges).where(and(eq(graphEdges.edgeType, "connected_to"), eq(graphEdges.srcId, ada))).run();
      expect(kept).toEqual(await answered(ask));
      if (_name.includes(`query_graph of ${who}, private`)) expect(alive).not.toEqual(kept);
    } finally { vi.useRealTimers(); }
  });

  it.each<[string, () => [string, string[]], number | undefined]>([
    ["with a connected one", () => [cleo, [ada, bea]], undefined],
    ["with a connected one before it", () => [cleo, [bea, ada]], undefined],
    ["as the one that stays", () => [ada, [bea]], undefined],
    ["as the one that stays, with two connected ones", () => {
      link(cleo, owner, "connected_to", "shared");
      return [ada, [bea, cleo]];
    }, 1],
    ["into the owner", () => [owner, [ada, bea]], 1],
  ])("changes no number of merge_contacts, %s", async (_name, choose, dropped) => {
    link(ada, owner);
    link(bea, owner, "connected_to", "shared");
    archiveContact(ada, "not a fit");
    const [primaryContactId, secondaryContactIds] = choose();
    const merge = (dryRun: boolean) =>
      answered(() => mergeContacts({ primaryContactId, secondaryContactIds, options: { dryRun } }));
    const numbers = async () => [await merge(true), await merge(false)];
    const kept = await numbers();
    db.delete(graphEdges).where(and(eq(graphEdges.edgeType, "connected_to"), eq(graphEdges.srcId, ada))).run();
    expect(kept).toEqual(await numbers());
    expect(kept[1].dropped.graphEdges).toBe(dropped);
  });

  it("is the only link that the numbers of merge_contacts leave out", () => {
    archiveContact(ada, "not a fit");
    link(ada, owner);
    link(ada, bea);
    link(ada, bea, "follows");
    expect(mergeContacts({ primaryContactId: cleo, secondaryContactIds: [ada] }).moved.graphEdges).toBe(1);
  });

  it("is one of a living contact when its metadata says `archived: true`", async () => {
    link(ada, owner);
    await invokeAgentTool("enrich_contact", { contactId: ada, metadata: { archived: true } });
    expect(await invokeAgentTool("query_graph", { nodeType: "contact", nodeId: owner, includeLocalOnly: true }))
      .toMatchObject({ edgeCount: 1 });
    expect(findOwnerConnection(ada)).not.toBeNull();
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
