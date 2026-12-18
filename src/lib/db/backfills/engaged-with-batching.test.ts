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
      interaction.run("interaction-edited", "content-1000");
      sqlite.prepare("DELETE FROM interactions WHERE id = 'interaction-1001'").run();
      content.run("content-z-new");
      interaction.run("interaction-new", "content-z-new");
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
  expect(transactionCount).toBeGreaterThanOrEqual(80);
  const edges = db.select().from(graphEdges).where(eq(graphEdges.edgeType, "engaged_with")).all();
  expect(edges).toHaveLength(2000);
  expect(edges.find(edge => edge.dstId === "content-1001")).toBeUndefined();
  expect(edges.find(edge => edge.dstId === "content-z-new")).toBeDefined();
  expect(JSON.parse(edges.find(edge => edge.dstId === "content-1000")?.properties ?? "{}").count).toBe(2);
});
