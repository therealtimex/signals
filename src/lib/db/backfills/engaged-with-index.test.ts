import { expect, it, vi } from "vitest";
import { sqlite } from "@/lib/db/client";
import { resetCoreTables } from "@/test/db";
import { backfillEngagedWithEdgesAtBoot } from "./engaged-with";

it("uses an indexed contact range for each engaged_with boot page", async () => {
  resetCoreTables();
  const prepare = vi.spyOn(sqlite, "prepare");
  let statements: string[] = [];
  try {
    await backfillEngagedWithEdgesAtBoot();
    statements = prepare.mock.calls.map(([sql]) => String(sql));
  } finally {
    prepare.mockRestore();
  }

  const pageSql = statements
    .find(sql => sql.includes("FROM interactions") && sql.includes("LIMIT 25"));
  expect(pageSql).toBeDefined();
  const parameters = Array((pageSql?.match(/\?/g) ?? []).length).fill("");
  const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${pageSql}`).all(...parameters) as { detail: string }[];
  expect(plan.some(row => /SEARCH interactions USING INDEX idx_interactions_contact_time/.test(row.detail))).toBe(true);
  expect(plan.some(row => /SCAN interactions/.test(row.detail))).toBe(false);

  const wideSql = statements.find(sql => sql.includes("content_item_id > ?") && sql.includes("LIMIT 25"));
  expect(wideSql).toBeDefined();
  const widePlan = sqlite.prepare(`EXPLAIN QUERY PLAN ${wideSql}`).all("wide-contact", "") as { detail: string }[];
  expect(widePlan.some(row => /SEARCH interactions USING INDEX idx_interactions_contact_time/.test(row.detail))).toBe(true);
  expect(widePlan.some(row => /SCAN interactions/.test(row.detail))).toBe(false);
});
