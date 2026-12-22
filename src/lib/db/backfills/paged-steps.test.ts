import { afterEach, beforeEach, expect, it } from "vitest";
import { sqlite } from "@/lib/db/client";
import { createOrg } from "@/lib/db/queries/orgs";
import { resetCoreTables } from "@/test/db";
import { backfillInteractionReadParityAtBoot } from "./interaction-read-parity";
import { backfillInteractionsAtBoot } from "./interactions";
import { backfillNichesFromInterestsAtBoot } from "./niches-from-interests";
import { backfillOrgsAtBoot } from "./orgs";
import { backfillWorksAtAtBoot } from "./works-at";

const pad = (i: number) => String(i).padStart(3, "0");
const totalChanges = () => sqlite.prepare("SELECT total_changes()").pluck().get() as number;
const addContact = (id: string) => sqlite.prepare("INSERT INTO contacts (id, name) VALUES (?, ?)").run(id, id);

beforeEach(resetCoreTables);

const hasLegacyColumn = () =>
  sqlite.prepare("SELECT name FROM pragma_table_info('contacts')").pluck().all().includes("company");
afterEach(() => { if (hasLegacyColumn()) sqlite.exec("ALTER TABLE contacts DROP COLUMN company"); });

it("does not duplicate a company that a request adds between pages of the organization step", async () => {
  sqlite.exec("ALTER TABLE contacts ADD COLUMN company TEXT");
  const contact = sqlite.prepare("INSERT INTO contacts (id, name, company) VALUES (?, ?, ?)");
  for (let i = 0; i < 60; i++) contact.run(`contact-${pad(i)}`, `Contact ${i}`, `Company ${i % 55}`);
  let requestRan = false;
  setImmediate(() => {
    requestRan = true;
    expect(sqlite.prepare("SELECT count(*) FROM orgs WHERE name = 'Company 50'").pluck().get()).toBe(0);
    createOrg({ name: "company  50", source: "ui" });
  });
  const result = await backfillOrgsAtBoot();
  expect(requestRan).toBe(true);
  expect(result.inserted).toBe(54);
  const names = (sqlite.prepare("SELECT name FROM orgs").pluck().all() as string[]).map(name => name.replace(/\s+/g, " ").toLowerCase());
  expect(names).toHaveLength(55);
  expect(new Set(names).size).toBe(55);
  expect((await backfillOrgsAtBoot()).inserted).toBe(0);
});

it("routes every engagement once across pages", async () => {
  addContact("known");
  const engagement = sqlite.prepare("INSERT INTO engagements (id, contact_id, engagement_type, direction) VALUES (?, ?, 'like', 'inbound')");
  for (let i = 0; i < 80; i++) engagement.run(`engagement-${pad(i)}`, i % 2 ? "known" : null);
  expect(await backfillInteractionsAtBoot()).toEqual({ inserted: 80, skipped: 0 });
  const routed = (table: string) => sqlite.prepare(`SELECT engagement_id FROM ${table} ORDER BY engagement_id`).pluck().all();
  const expected = (odd: number) => Array.from({ length: 80 }, (_, i) => i).filter(i => i % 2 === odd).map(i => `engagement-${pad(i)}`);
  expect(routed("interactions")).toEqual(expected(1));
  expect(routed("content_activities")).toEqual(expected(0));
  const before = totalChanges();
  expect(await backfillInteractionsAtBoot()).toEqual({ inserted: 0, skipped: 80 });
  expect(totalChanges() - before).toBe(0);
});

it("copies missing engagement columns once and then writes nothing", async () => {
  addContact("known");
  const engagement = sqlite.prepare("INSERT INTO engagements (id, contact_id, engagement_type, direction, platform) VALUES (?, 'known', 'like', 'inbound', ?)");
  const interaction = sqlite.prepare("INSERT INTO interactions (id, contact_id, interaction_type, occurred_at, source, engagement_id, platform) VALUES (?, 'known', 'like', 1700000000, 'fixture', ?, ?)");
  // None has a content post; a third already match, a third lack the platform, a third have another.
  for (let i = 0; i < 90; i++) {
    engagement.run(`engagement-${pad(i)}`, i % 3 ? "x" : null);
    interaction.run(`interaction-${pad(i)}`, `engagement-${pad(i)}`, i % 3 === 2 ? "linkedin" : null);
  }
  expect(await backfillInteractionReadParityAtBoot()).toEqual({ updated: 60 });
  expect(sqlite.prepare("SELECT count(*) FROM interactions i JOIN engagements e ON e.id = i.engagement_id WHERE i.platform IS NOT e.platform").pluck().get()).toBe(0);
  const before = totalChanges();
  expect(await backfillInteractionReadParityAtBoot()).toEqual({ updated: 0 });
  expect(totalChanges() - before).toBe(0);
});

it("keeps the personas before one that cannot be projected, and still reports the failure", async () => {
  const persona = sqlite.prepare("INSERT INTO contact_personas (id, contact_id, interests) VALUES (?, ?, ?)");
  for (let i = 0; i < 40; i++) {
    addContact(`contact-${pad(i)}`);
    persona.run(`persona-${pad(i)}`, `contact-${pad(i)}`, i === 30 ? "{}" : JSON.stringify([`Topic ${i}`]));
  }
  const members = () => sqlite.prepare("SELECT src_id FROM graph_edges WHERE edge_type = 'belongs_to_niche' ORDER BY src_id").pluck().all();
  await expect(backfillNichesFromInterestsAtBoot()).rejects.toThrow(TypeError);
  expect(sqlite.inTransaction).toBe(false);
  // 25 from the first page and the five before the broken one in the second.
  expect(members()).toEqual(Array.from({ length: 30 }, (_, i) => `contact-${pad(i)}`));
  sqlite.prepare("UPDATE contact_personas SET interests = '[]' WHERE id = 'persona-030'").run();
  await backfillNichesFromInterestsAtBoot();
  expect(members()).toHaveLength(39);
});

it("reports how many employment edges it changed", async () => {
  sqlite.prepare("INSERT INTO orgs (id, name) VALUES ('org-stale', 'Stale')").run();
  const edge = sqlite.prepare("INSERT INTO graph_edges (id, src_type, src_id, dst_type, dst_id, edge_type) VALUES (?, 'contact', ?, 'org', 'org-stale', 'works_at')");
  // A narrow contact with 2 employers and a wide one with 30, each with a stale edge as well.
  for (const [id, employers] of [["narrow", 2], ["wide", 30]] as const) {
    addContact(id);
    for (let i = 0; i < employers; i++) {
      sqlite.prepare("INSERT OR IGNORE INTO orgs (id, name) VALUES (?, ?)").run(`org-${pad(i)}`, `Org ${i}`);
      sqlite.prepare("INSERT INTO contact_employments (id, contact_id, org_id, source) VALUES (?, ?, ?, 'fixture')").run(`${id}-${pad(i)}`, id, `org-${pad(i)}`);
    }
    edge.run(`edge-${id}`, id);
  }
  expect(await backfillWorksAtAtBoot()).toEqual({ upserted: 34, skipped: 0 });
  expect(await backfillWorksAtAtBoot()).toEqual({ upserted: 0, skipped: 2 });
});
