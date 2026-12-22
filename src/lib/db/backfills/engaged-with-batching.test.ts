import { expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db, sqlite } from "@/lib/db/client";
import { graphEdges } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";
import { backfillEngagedWithEdgesAtBoot } from "./engaged-with";

it("commits wide engaged_with contacts in fresh group pages before yielding", async () => {
  resetCoreTables();
  const content = sqlite.prepare("INSERT INTO content_items (id, content_type) VALUES (?, 'post')");
  const interaction = sqlite.prepare("INSERT INTO interactions (id, contact_id, interaction_type, occurred_at, scope, source, content_item_id) VALUES (?, 'wide-contact', 'like', 1700000000, 'shared', 'fixture', ?)");
  sqlite.transaction(() => {
    sqlite.prepare("INSERT INTO contacts (id, name) VALUES ('wide-contact', 'Wide')").run();
    for (let i = 0; i < 2000; i++) {
      const id = "content-" + String(i).padStart(4, "0");
      content.run(id);
      interaction.run("interaction-" + i, id);
    }
  })();

  let requestSawTransaction = true;
  const request = new Promise<void>((resolve, reject) => setImmediate(() => {
    try {
      requestSawTransaction = sqlite.inTransaction;
      // Rows of a later page: both changes belong in this start's edges.
      interaction.run("interaction-added", "content-1000");
      sqlite.prepare("DELETE FROM interactions WHERE id = 'interaction-1001'").run();
      content.run("content-z-new");
      interaction.run("interaction-new", "content-z-new");
      // Rows of the first page, which is already committed: the next start counts these.
      sqlite.prepare("UPDATE interactions SET content_item_id = 'content-0002' WHERE id = 'interaction-1'").run();
      sqlite.prepare("DELETE FROM interactions WHERE id = 'interaction-3'").run();
      resolve();
    } catch (error) {
      reject(error);
    }
  }));
  const transactions = vi.spyOn(sqlite, "transaction");
  let transactionCount = 0;
  try {
    await backfillEngagedWithEdgesAtBoot();
    transactionCount = transactions.mock.calls.length;
  } finally {
    transactions.mockRestore();
  }
  await request;

  expect(requestSawTransaction).toBe(false);
  // 2,000 groups in pages of 25, plus the short page and the empty read that end the scan.
  expect(transactionCount).toBeGreaterThanOrEqual(80);
  expect(transactionCount).toBeLessThanOrEqual(84);
  const engagedEdges = () => db.select().from(graphEdges).where(eq(graphEdges.edgeType, "engaged_with")).all();
  const edges = engagedEdges();
  expect(edges).toHaveLength(2000);
  expect(edges.find(edge => edge.dstId === "content-1001")).toBeUndefined();
  expect(edges.find(edge => edge.dstId === "content-z-new")).toBeDefined();
  expect(JSON.parse(edges.find(edge => edge.dstId === "content-1000")?.properties ?? "{}").count).toBe(2);

  const countOf = (rows: typeof edges, id: string) => JSON.parse(rows.find(edge => edge.dstId === id)?.properties ?? "{}").count;
  expect([1, 2, 3].map(i => countOf(edges, `content-000${i}`))).toEqual([1, 1, 1]);
  expect(sqlite.prepare("SELECT content_item_id FROM interactions WHERE id = 'interaction-1'").pluck().get()).toBe("content-0002");
  expect(sqlite.prepare("SELECT id FROM interactions WHERE id = 'interaction-3'").get()).toBeUndefined();
  await backfillEngagedWithEdgesAtBoot();
  // An edge whose last interaction is gone stays as it was: this step only adds and updates.
  expect([1, 2, 3].map(i => countOf(engagedEdges(), `content-000${i}`))).toEqual([1, 2, 1]);
});
