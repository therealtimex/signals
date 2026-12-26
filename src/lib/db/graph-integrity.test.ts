import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { archiveContact, createContact, deleteContact } from "@/lib/db/queries/contacts";
import { logInteraction } from "@/lib/db/queries/interactions";
import { upsertGraphEdge } from "@/lib/db/queries/graph";
import {
  auditGraphIntegrity,
  deleteEdgesTouchingContact,
  repairGraphIntegrity,
  runGraphIntegrityJob,
  runGraphIntegrityJobAtBoot,
} from "@/lib/db/graph-integrity";
import { db, sqlite } from "@/lib/db/client";
import { contacts, embeddings, graphEdges, niches } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";

describe("graph integrity", () => {
  beforeEach(() => {
    resetCoreTables();
  });

  it("detects edges with missing endpoints", () => {
    db.insert(graphEdges)
      .values({
        id: "orphan-edge",
        srcType: "contact",
        srcId: "missing-contact",
        dstType: "org",
        dstId: "missing-org",
        edgeType: "works_at",
        scope: "shared",
      })
      .run();

    const report = auditGraphIntegrity();
    expect(report.issueCount).toBe(1);
    expect(report.issues[0]?.reason).toBe("missing_endpoint");
  });

  it("repairs missing endpoints in the yielding boot audit", async () => {
    db.insert(graphEdges).values({ id: "boot-orphan", srcType: "contact", srcId: "missing",
      dstType: "org", dstId: "missing", edgeType: "works_at", scope: "shared" }).run();
    const result = await runGraphIntegrityJobAtBoot();
    expect(result.repairedCount).toBe(1);
    expect(db.select().from(graphEdges).all()).toHaveLength(0);
  });

  it("re-reads pages after a request adds, edits and deletes an edge", async () => {
    const contact = createContact({ name: "Survivor" });
    for (let i = 0; i < 25; i++) db.insert(graphEdges).values({ id: `a-${i}`,
      srcType: "contact", srcId: `missing-${i}`, dstType: "contact", dstId: contact.id,
      edgeType: `test-${i}`, scope: "shared" }).run();
    for (const id of ["z-edit", "z-delete"]) db.insert(graphEdges).values({ id,
      srcType: "contact", srcId: `missing-${id}`, dstType: "contact", dstId: contact.id,
      edgeType: `test-${id}`, scope: "shared" }).run();
    let transactionOpenAtRequest = true;
    setImmediate(() => {
      transactionOpenAtRequest = sqlite.inTransaction;
      db.update(graphEdges).set({ srcId: contact.id }).where(eq(graphEdges.id, "z-edit")).run();
      db.delete(graphEdges).where(eq(graphEdges.id, "z-delete")).run();
      db.insert(graphEdges).values({ id: "z-new", srcType: "contact", srcId: contact.id,
        dstType: "contact", dstId: contact.id, edgeType: "test-new", scope: "shared" }).run();
    });
    const result = await runGraphIntegrityJobAtBoot();
    expect(transactionOpenAtRequest).toBe(false);
    expect(result.repairedCount).toBe(25);
    expect(db.select().from(graphEdges).where(eq(graphEdges.id, "z-edit")).get()?.srcId).toBe(contact.id);
    expect(db.select().from(graphEdges).where(eq(graphEdges.id, "z-delete")).get()).toBeUndefined();
    expect(db.select().from(graphEdges).where(eq(graphEdges.id, "z-new")).get()).toBeDefined();
  });

  it("repairs orphaned and archived-contact edges", () => {
    const alice = createContact({ name: "Alice", platform: "x", platformUserId: "a1" });
    const bob = createContact({ name: "Bob", platform: "x", platformUserId: "b1" });

    upsertGraphEdge({
      srcType: "contact",
      srcId: alice.id,
      dstType: "contact",
      dstId: bob.id,
      edgeType: "follows",
    });

    archiveContact(bob.id, "test prune");

    db.insert(graphEdges)
      .values({
        id: "bad-edge",
        srcType: "contact",
        srcId: "ghost",
        dstType: "contact",
        dstId: "also-ghost",
        edgeType: "relationship",
        scope: "local_only",
      })
      .run();

    const repaired = runGraphIntegrityJob({ repair: true });
    expect(repaired.repairedCount).toBe(1);
    expect(db.select().from(graphEdges).all()).toHaveLength(0);
  });

  it("deleteEdgesTouchingContact removes contact edges on archive path", () => {
    const alice = createContact({ name: "Alice", platform: "x", platformUserId: "a2" });
    const bob = createContact({ name: "Bob", platform: "x", platformUserId: "b2" });

    upsertGraphEdge({
      srcType: "contact",
      srcId: alice.id,
      dstType: "contact",
      dstId: bob.id,
      edgeType: "connected_to",
    });

    const removed = deleteEdgesTouchingContact(bob.id);
    expect(removed).toBe(1);
    expect(db.select().from(graphEdges).all()).toHaveLength(0);
  });

  it("deleting a contact removes its edges in both directions and no others", () => {
    const alice = createContact({ name: "Alice" });
    const bob = createContact({ name: "Bob" });
    const carol = createContact({ name: "Carol" });
    const edge = { srcType: "contact", dstType: "contact", edgeType: "follows" } as const;
    upsertGraphEdge({ ...edge, srcId: alice.id, dstId: bob.id });
    upsertGraphEdge({ ...edge, srcId: bob.id, dstId: alice.id });
    const other = upsertGraphEdge({ ...edge, srcId: alice.id, dstId: carol.id });

    expect(deleteContact(bob.id)).toBe(true);
    expect(db.select().from(graphEdges).all().map((row) => row.id)).toEqual([other.id]);
    expect(deleteContact("missing")).toBe(false);
  });

  it("repairGraphIntegrity is idempotent", () => {
    db.insert(graphEdges)
      .values({
        id: "solo-orphan",
        srcType: "contact",
        srcId: "nope",
        dstType: "contact",
        dstId: "nope2",
        edgeType: "follows",
        scope: "shared",
      })
      .run();

    const first = repairGraphIntegrity();
    const second = repairGraphIntegrity();

    expect(first.repairedCount).toBe(1);
    expect(second.repairedCount).toBe(0);
    expect(second.issueCount).toBe(0);
  });

  it("treats interaction endpoints as valid when the row exists", () => {
    const contact = createContact({ name: "Alice", platform: "x", platformUserId: "a3" });
    const interaction = logInteraction({
      contactId: contact.id,
      interactionType: "call",
      scope: "shared",
    });

    upsertGraphEdge({
      srcType: "contact",
      srcId: contact.id,
      dstType: "interaction",
      dstId: interaction.id,
      edgeType: "had_interaction",
    });

    const report = auditGraphIntegrity();
    expect(report.issueCount).toBe(0);
  });

  it("flags belongs_to_niche edges pointing at merged niches", () => {
    const contact = createContact({ name: "Niche Member", platform: "x", platformUserId: "nm1" });
    const nicheId = "merged-niche";
    db.insert(niches)
      .values({
        id: nicheId,
        name: "Old Cluster",
        slug: "old-cluster",
        status: "merged",
        scope: "shared",
      })
      .run();

    upsertGraphEdge({
      srcType: "contact",
      srcId: contact.id,
      dstType: "niche",
      dstId: nicheId,
      edgeType: "belongs_to_niche",
    });

    const report = auditGraphIntegrity();
    expect(report.issues.some((issue) => issue.reason === "stale_niche_membership")).toBe(true);
  });

  it("detects orphaned embeddings when the target node is missing", () => {
    db.insert(embeddings)
      .values({
        id: "orphan-embedding",
        nodeType: "contact",
        nodeId: "missing-contact",
        kind: "profile",
        model: "native:default",
        dims: 4,
        vector: Buffer.alloc(16),
        contentHash: "orphan",
        scope: "shared",
      })
      .run();

    const report = auditGraphIntegrity();
    expect(report.embeddingIssues).toHaveLength(1);
    expect(report.embeddingIssues[0]?.reason).toBe("missing_endpoint");
    expect(report.issueCount).toBe(1);
  });
});
