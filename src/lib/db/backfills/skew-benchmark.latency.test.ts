import { expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { db, sqlite } from "@/lib/db/client";
import { contacts, orgs, contactEmployments, contentItems, graphEdges, interactions } from "@/lib/db/schema";
import { resetCoreTables } from "@/test/db";
import { backfillWorksAtAtBoot } from "./works-at";
import { backfillEngagedWithEdgesAtBoot } from "./engaged-with";

/** The longest pause of the event loop in ms, on fresh rows. */
async function measureLongestPause(): Promise<number> {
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
  // The monitor counts from its first tick on: without this wait it misses a step that blocks right away.
  await new Promise<void>(resolve => setTimeout(resolve, 50));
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
  return maxBlockMs;
}

it("projects a contact with many employers and aggregates a skewed interaction group", async () => {
  // Measured at 22 to 52 ms. In one turn the works_at step alone would block for 400 ms or more.
  // A pause of the machine counts, too, so the smallest of up to three measurements decides: a step that really blocks does so in each.
  let longestPause = Infinity;
  for (let i = 0; i < 3 && longestPause >= 250; i++) longestPause = Math.min(longestPause, await measureLongestPause());
  expect(longestPause).toBeLessThan(250);
}, 60000);
