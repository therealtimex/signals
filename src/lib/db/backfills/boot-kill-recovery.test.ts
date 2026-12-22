import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sqlite } from "@/lib/db/client";
import { resetCoreTables } from "@/test/db";
import { runGraphIntegrityJobAtBoot } from "@/lib/db/graph-integrity";
import { backfillCreationProvenanceAtBoot } from "./creation-provenance";
import { backfillEmploymentsAtBoot } from "./employments";
import { backfillEngagedWithEdgesAtBoot } from "./engaged-with";
import { backfillInteractionsAtBoot } from "./interactions";
import { backfillNichesFromInterestsAtBoot } from "./niches-from-interests";
import { backfillWorksAtAtBoot } from "./works-at";

const TOTAL = 120;
const PAGES_BEFORE_KILL = 3;
const DONE_BEFORE_KILL = PAGES_BEFORE_KILL * 25;

async function killDuringStep(step: string, killAtYield: number) {
  const child = spawn(process.execPath, [
    resolve("node_modules/vite-node/vite-node.mjs"), "--config", "vitest.config.ts",
    "src/test/boot-step-kill-child.ts", step, String(killAtYield),
  ], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  const [code, signal] = await once(child, "close") as [number | null, string | null];
  return { code, signal, output };
}

const count = (sql: string) => (sqlite.prepare(sql).get() as { count: number }).count;
const rowsOf = (table: string) => sqlite.prepare(`SELECT * FROM ${table} ORDER BY id`).all() as { id: string }[];
const edgeCount = (type: string) => count(`SELECT count(*) AS count FROM graph_edges WHERE edge_type = '${type}'`);

beforeEach(() => {
  resetCoreTables();
  const id = (prefix: string, i: number) => `${prefix}-${String(i).padStart(3, "0")}`;
  const contact = sqlite.prepare("INSERT INTO contacts (id, name, created_source) VALUES (?, ?, 'manual')");
  const org = sqlite.prepare("INSERT INTO orgs (id, name, source) VALUES (?, ?, 'ui')");
  const employment = sqlite.prepare("INSERT INTO contact_employments (id, contact_id, org_id, source) VALUES (?, ?, ?, 'fixture')");
  const content = sqlite.prepare("INSERT INTO content_items (id, content_type) VALUES (?, 'post')");
  const interaction = sqlite.prepare("INSERT INTO interactions (id, contact_id, interaction_type, occurred_at, scope, source, content_item_id) VALUES (?, ?, 'like', 1700000000, 'shared', 'fixture', ?)");
  const persona = sqlite.prepare("INSERT INTO contact_personas (id, contact_id, interests) VALUES (?, ?, ?)");
  const engagement = sqlite.prepare("INSERT INTO engagements (id, contact_id, engagement_type, direction) VALUES (?, ?, 'like', 'inbound')");
  const orphan = sqlite.prepare("INSERT INTO graph_edges (id, src_type, src_id, dst_type, dst_id, edge_type) VALUES (?, 'contact', ?, 'org', 'missing', 'orphan')");
  sqlite.transaction(() => {
    for (let i = 0; i < TOTAL; i++) {
      contact.run(id("contact", i), `Contact ${i}`);
      org.run(id("org", i), `Org ${i}`);
      employment.run(id("employment", i), id("contact", i), id("org", i));
      content.run(id("content", i));
      interaction.run(id("interaction", i), id("contact", i), id("content", i));
      persona.run(id("persona", i), id("contact", i), JSON.stringify([`Topic ${i}`]));
      engagement.run(id("engagement", i), id("contact", i));
      orphan.run(id("orphan", i), id("missing", i));
    }
  })();
});

// Only databases from before the column was dropped have legacy companies to migrate.
function addLegacyCompanies() {
  sqlite.exec("ALTER TABLE contacts ADD COLUMN company TEXT; ALTER TABLE contacts ADD COLUMN title TEXT");
  sqlite.exec("DELETE FROM contact_employments; UPDATE contacts SET company = replace(name, 'Contact', 'Org'), title = 'Role'");
}
afterEach(() => {
  const columns = sqlite.prepare("SELECT name FROM pragma_table_info('contacts')").pluck().all();
  if (columns.includes("company")) sqlite.exec("ALTER TABLE contacts DROP COLUMN company; ALTER TABLE contacts DROP COLUMN title");
});

const orphansLeft = () => edgeCount("orphan");
const stampedOrgs = () => count("SELECT count(*) AS count FROM orgs WHERE created_source IS NOT NULL");

interface Case {
  step: string;
  killAtYield?: number;
  prepare?: () => void;
  done: () => number;
  restart: () => Promise<unknown>;
  /** The table this step adds rows to, when it only adds. */
  adds?: string;
}
const cases: Case[] = [
  { step: "legacy employments", prepare: addLegacyCompanies, done: () => count("SELECT count(*) AS count FROM contact_employments"), restart: backfillEmploymentsAtBoot, adds: "contact_employments" },
  { step: "employment edges", done: () => edgeCount("works_at"), restart: backfillWorksAtAtBoot, adds: "graph_edges" },
  { step: "copied engagements", done: () => count("SELECT count(DISTINCT engagement_id) AS count FROM interactions"), restart: backfillInteractionsAtBoot, adds: "interactions" },
  { step: "engagement edges", done: () => edgeCount("engaged_with"), restart: backfillEngagedWithEdgesAtBoot, adds: "graph_edges" },
  { step: "niche edges", done: () => edgeCount("belongs_to_niche"), restart: backfillNichesFromInterestsAtBoot, adds: "graph_edges" },
  // The first organization rule reads all five pages without a match; the second one stamps them.
  { step: "creation provenance", killAtYield: 5 + PAGES_BEFORE_KILL, done: stampedOrgs, restart: backfillCreationProvenanceAtBoot },
  { step: "graph integrity", done: () => TOTAL - orphansLeft(), restart: runGraphIntegrityJobAtBoot },
];

it.each(cases)("keeps whole pages of $step after a kill and finishes on the next start", async ({ step, killAtYield = PAGES_BEFORE_KILL, prepare, done, restart, adds }) => {
  prepare?.();
  expect(done()).toBe(0);
  const killed = await killDuringStep(step, killAtYield);
  expect(killed.output).not.toContain("FINISHED");
  // Windows has no signals: a killed process reports exit code 1 there.
  if (process.platform !== "win32") expect(killed.signal, killed.output).toBe("SIGKILL");

  expect(sqlite.pragma("integrity_check", { simple: true })).toBe("ok");
  expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  expect(done(), killed.output).toBe(DONE_BEFORE_KILL);
  const afterKill = adds ? rowsOf(adds) : [];

  await restart();
  expect(done()).toBe(TOTAL);
  if (adds) {
    // The restart adds what was missing, once, and leaves the finished rows exactly as they were.
    const now = new Map(rowsOf(adds).map(row => [row.id, row]));
    expect(afterKill.map(row => now.get(row.id))).toEqual(afterKill);
    expect(now.size).toBe(afterKill.length + TOTAL - DONE_BEFORE_KILL);
  }
}, 60_000);
