import { createRequire } from "node:module";
import { beforeEach, expect, it } from "vitest";
import { sqlite } from "@/lib/db/client";
import { runGraphIntegrityJob, runGraphIntegrityJobAtBoot } from "@/lib/db/graph-integrity";
import { resetCoreTables } from "@/test/db";
import { runGraphBackfills, runGraphBackfillsAtBoot } from "./index";
import { backfillCreationProvenance, backfillCreationProvenanceAtBoot } from "./creation-provenance";
import { backfillEmployments, backfillEmploymentsAtBoot } from "./employments";

const { seedBootParity, bootParitySnapshot } = createRequire(import.meta.url)("../../../test/boot-parity-seed.cjs") as {
  seedBootParity(db: typeof sqlite): void;
  bootParitySnapshot(db: typeof sqlite): Record<string, string[]>;
};

function synchronousStart() {
  backfillEmployments();
  runGraphBackfills();
  backfillCreationProvenance();
  runGraphIntegrityJob({ repair: true });
}

async function pagedStart() {
  await backfillEmploymentsAtBoot();
  await runGraphBackfillsAtBoot();
  await backfillCreationProvenanceAtBoot();
  await runGraphIntegrityJobAtBoot();
}

function seed() {
  resetCoreTables();
  sqlite.prepare("DELETE FROM platform_accounts").run();
  seedBootParity(sqlite);
}

const edgesOf = (contactId: string) =>
  sqlite.prepare("SELECT * FROM graph_edges WHERE src_id = ? AND edge_type = 'works_at' ORDER BY id").all(contactId);

beforeEach(seed);

it.each([
  { contact: "seed-leftover-007", edges: 1 },
  { contact: "seed-leftover-wide", edges: 40 },
])("keeps the works_at edges of $contact, which has no employment row, through two starts", async ({ contact, edges }) => {
  const before = edgesOf(contact);
  expect(before).toHaveLength(edges);
  expect(before[0]).toMatchObject({ properties: expect.stringContaining("Only here"), updated_at: 1_700_000_000, last_seen_at: 1_700_000_000 });
  for (let start = 0; start < 2; start++) {
    await pagedStart();
    // Whole rows: title, source and every time included.
    expect(edgesOf(contact)).toEqual(before);
  }
});

it("leaves the whole database as the synchronous path does, on both starts", async () => {
  const seeded = bootParitySnapshot(sqlite);
  synchronousStart();
  const first = bootParitySnapshot(sqlite);
  synchronousStart();
  const second = bootParitySnapshot(sqlite);
  // The seed gives each kind of step something to do.
  for (const table of ["graph_edges", "niches", "interactions", "content_activities", "contacts", "orgs", "embeddings"]) {
    expect(first[table], table).not.toEqual(seeded[table]);
  }

  seed();
  expect(bootParitySnapshot(sqlite)).toEqual(seeded);
  await pagedStart();
  expect(bootParitySnapshot(sqlite)).toEqual(first);
  await pagedStart();
  expect(bootParitySnapshot(sqlite)).toEqual(second);
});
