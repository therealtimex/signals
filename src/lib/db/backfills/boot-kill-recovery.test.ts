import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { sqlite } from "@/lib/db/client";
import { resetCoreTables } from "@/test/db";
import { runGraphIntegrityJobAtBoot } from "@/lib/db/graph-integrity";
import { backfillCreationProvenanceAtBoot } from "./creation-provenance";
import { backfillEngagedWithEdgesAtBoot } from "./engaged-with";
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
const edgeRows = () => sqlite.prepare("SELECT * FROM graph_edges ORDER BY id").all() as { id: string }[];
const edgeCount = (type: string) => count(`SELECT count(*) AS count FROM graph_edges WHERE edge_type = '${type}'`);

beforeEach(() => {
  resetCoreTables();
  const id = (prefix: string, i: number) => `${prefix}-${String(i).padStart(3, "0")}`;
  const contact = sqlite.prepare("INSERT INTO contacts (id, name, created_source) VALUES (?, ?, 'manual')");
  const org = sqlite.prepare("INSERT INTO orgs (id, name, source) VALUES (?, ?, 'ui')");
  const employment = sqlite.prepare("INSERT INTO contact_employments (id, contact_id, org_id, source) VALUES (?, ?, ?, 'fixture')");
  const content = sqlite.prepare("INSERT INTO content_items (id, content_type) VALUES (?, 'post')");
  const interaction = sqlite.prepare("INSERT INTO interactions (id, contact_id, interaction_type, occurred_at, scope, source, content_item_id) VALUES (?, ?, 'like', 1700000000, 'shared', 'fixture', ?)");
  const orphan = sqlite.prepare("INSERT INTO graph_edges (id, src_type, src_id, dst_type, dst_id, edge_type) VALUES (?, 'contact', ?, 'org', 'missing', 'orphan')");
  sqlite.transaction(() => {
    for (let i = 0; i < TOTAL; i++) {
      contact.run(id("contact", i), `Contact ${i}`);
      org.run(id("org", i), `Org ${i}`);
      employment.run(id("employment", i), id("contact", i), id("org", i));
      content.run(id("content", i));
      interaction.run(id("interaction", i), id("contact", i), id("content", i));
      orphan.run(id("orphan", i), id("missing", i));
    }
  })();
});

const orphansLeft = () => edgeCount("orphan");
const stampedOrgs = () => count("SELECT count(*) AS count FROM orgs WHERE created_source IS NOT NULL");

it.each([
  { step: "employment edges", killAtYield: PAGES_BEFORE_KILL, done: () => edgeCount("works_at"), restart: backfillWorksAtAtBoot },
  { step: "engagement edges", killAtYield: PAGES_BEFORE_KILL, done: () => edgeCount("engaged_with"), restart: backfillEngagedWithEdgesAtBoot },
  // The first organization rule reads all five pages without a match; the second one stamps them.
  { step: "creation provenance", killAtYield: 5 + PAGES_BEFORE_KILL, done: stampedOrgs, restart: backfillCreationProvenanceAtBoot },
  { step: "graph integrity", killAtYield: PAGES_BEFORE_KILL, done: () => TOTAL - orphansLeft(), restart: runGraphIntegrityJobAtBoot },
])("keeps whole pages of $step after a kill and finishes on the next start", async ({ step, killAtYield, done, restart }) => {
  expect(done()).toBe(0);
  const killed = await killDuringStep(step, killAtYield);
  expect(killed.output).not.toContain("FINISHED");
  // Windows has no signals: a killed process reports exit code 1 there.
  if (process.platform !== "win32") expect(killed.signal, killed.output).toBe("SIGKILL");

  expect(sqlite.pragma("integrity_check", { simple: true })).toBe("ok");
  expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  expect(done(), killed.output).toBe(DONE_BEFORE_KILL);
  const edgesAfterKill = edgeRows();

  await restart();
  expect(done()).toBe(TOTAL);
  if (step.endsWith("edges")) {
    // The restart adds what was missing and leaves the finished edges exactly as they were.
    const now = new Map(edgeRows().map(row => [row.id, row]));
    expect(edgesAfterKill.map(row => now.get(row.id))).toEqual(edgesAfterKill);
  }
}, 60_000);
