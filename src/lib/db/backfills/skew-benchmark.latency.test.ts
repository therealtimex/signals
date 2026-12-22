import { expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { db, sqlite } from "@/lib/db/client";
import { contacts, orgs, contactEmployments, contentItems, graphEdges, interactions } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";
import { backfillWorksAtAtBoot } from "./works-at";
import { backfillEngagedWithEdgesAtBoot } from "./engaged-with";

it("projects a contact with many employers and aggregates a skewed interaction group", async () => {
  resetCoreTables();
  sqlite.transaction(() => {
    db.insert(contacts).values({ id: "skew-contact", name: "Skew" }).run();
    db.insert(contentItems).values({ id: "skew-content", contentType: "post" }).run();
    for (let i = 0; i < 1000; i++) {
      db.insert(orgs).values({ id: `skew-org-${i}`, name: `Skew Org ${i}` }).run();
      db.insert(contactEmployments).values({ id: `skew-employment-${i}`, contactId: "skew-contact",
        orgId: `skew-org-${i}`, source: "fixture" }).run();
      db.insert(interactions).values({ id: `skew-interaction-${i}`, contactId: "skew-contact",
        interactionType: "like", occurredAt: 1700000000, scope: "shared", source: "fixture",
        contentItemId: "skew-content" }).run();
    }
    for (let i = 1000; i < 10000; i++) {
      db.insert(interactions).values({ id: `skew-interaction-${i}`, contactId: "skew-contact",
        interactionType: "like", occurredAt: 1700000000, scope: "shared", source: "fixture",
        contentItemId: "skew-content" }).run();
    }
  })();
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  const start = performance.now();
  await backfillWorksAtAtBoot();
  const works = performance.now();
  await backfillEngagedWithEdgesAtBoot();
  await new Promise<void>(resolve => setImmediate(resolve));
  delay.disable();
  const maxBlockMs = delay.max / 1e6;
  expect(sqlite.inTransaction).toBe(false);
  expect(db.select().from(graphEdges).where(eq(graphEdges.edgeType, "works_at")).all()).toHaveLength(1000);
  const engagement = db.select().from(graphEdges).where(eq(graphEdges.edgeType, "engaged_with")).get();
  expect(JSON.parse(engagement?.properties ?? "{}").count).toBe(10000);
  console.log(`[skew-benchmark] works_at_ms=${Math.round(works-start)} engaged_with_ms=${Math.round(performance.now()-works)} max_block_ms=${Math.round(maxBlockMs)}`);
  // Measured at 22 to 52 ms. In one turn the works_at step alone would block for 400 ms or more.
  expect(maxBlockMs).toBeLessThan(250);
}, 60000);
