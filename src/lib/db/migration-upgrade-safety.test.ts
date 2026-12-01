import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, describe, expect, it } from "vitest";
import {
  foreignKeyViolations,
  readJournal,
  rowCounts,
  runMigrationsThrough,
  seedEveryTable,
} from "@/test/migration-chain";

/**
 * Every migration N, on data: a database at N-1 with one row in every table (every FK edge
 * populated) is upgraded to N through `runMigrations`, the production path. Afterwards no foreign
 * key may dangle, and every table that exists before and after keeps its row count.
 *
 * What that covers is the migrating: the connection `runMigrations` opens, foreign keys off, the
 * dangling-reference check and drizzle's bookkeeping. `runMigrations` runs the four legacy pre-drop
 * backfills (migrate-*-pre-drop.ts) first, but each acts only on the DB client's own database, and
 * every step database here is another file, so here they return at once. Their copying has its own
 * tests (src/lib/db/backfills/).
 *
 * A migration that changes a row count on purpose is listed here with the table, the counts and
 * why. An entry is exact: if the change stops happening, the test fails until the entry goes.
 */
export const EXPECTED_ROW_COUNT_CHANGES: Record<string, { table: string; before: number; after: number; reason: string }[]> = {
  // With foreign keys on, 0021 deleted media_attachments on a database at 0020 that had any. No released
  // database did: 0020 and 0021 first shipped together in v0.1.10, the first Signals release.
  // runMigrations now migrates with them off (migrate-foreign-keys-off.ts), and 0021 keeps every row.
};

const work = mkdtempSync(join(process.env.SIGNALS_DATA_DIR ?? tmpdir(), "migration-upgrade-safety-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const entries = readJournal().entries;
const chainDir = join(work, "chain");
const started = performance.now();

describe("every migration keeps every row and every foreign key (through runMigrations)", () => {
  it("builds the chain at the first migration", () => {
    runMigrationsThrough(chainDir, work, entries[0].idx);
    expect(existsSync(join(chainDir, "data.db"))).toBe(true);
  });

  it.each(entries.slice(1).map((entry) => [entry.tag, entry.idx] as const))("%s", (tag, idx) => {
    try {
      const stepDir = join(work, `step-${tag}`);
      mkdirSync(stepDir, { recursive: true });
      expect(existsSync(join(chainDir, "data.db-wal")), "the chain database was closed cleanly").toBe(false);
      copyFileSync(join(chainDir, "data.db"), join(stepDir, "data.db"));

      const seededDb = new Database(join(stepDir, "data.db"));
      seededDb.pragma("foreign_keys = ON");
      seedEveryTable(seededDb);
      expect(foreignKeyViolations(seededDb), "the seed is consistent").toEqual([]);
      const before = rowCounts(seededDb);
      seededDb.close();
      expect(
        Object.entries(before).filter(([, count]) => count < 1),
        "every table has a row before the upgrade",
      ).toEqual([]);

      runMigrationsThrough(stepDir, work, idx);

      const upgraded = new Database(join(stepDir, "data.db"));
      const violations = foreignKeyViolations(upgraded);
      const after = rowCounts(upgraded);
      upgraded.close();
      rmSync(stepDir, { recursive: true, force: true });

      expect(violations, `${tag} leaves no dangling foreign key`).toEqual([]);
      const changed = Object.keys(before)
        .filter((table) => table in after && after[table] !== before[table])
        .map((table) => ({ table, before: before[table], after: after[table] }));
      const expected = (EXPECTED_ROW_COUNT_CHANGES[tag] ?? []).map(({ table, before: b, after: a }) => ({
        table,
        before: b,
        after: a,
      }));
      expect(changed, `${tag} keeps every table's row count, apart from EXPECTED_ROW_COUNT_CHANGES`).toEqual(expected);
    } finally {
      runMigrationsThrough(chainDir, work, idx);
    }
  });

  it("names only real migrations in EXPECTED_ROW_COUNT_CHANGES, and every entry has a reason", () => {
    const tags = new Set(entries.map((entry) => entry.tag));
    for (const [tag, changes] of Object.entries(EXPECTED_ROW_COUNT_CHANGES)) {
      expect(tags.has(tag), tag).toBe(true);
      for (const change of changes) expect(change.reason.length, `${tag} ${change.table}`).toBeGreaterThan(20);
    }
    console.info(`migration-upgrade-safety: ${entries.length} migrations in ${((performance.now() - started) / 1000).toFixed(2)} s`);
  });
});
