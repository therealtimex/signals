import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, describe, expect, it } from "vitest";
import {
  foreignKeyViolations,
  journalIdxOf,
  readJournal,
  rowCounts,
  runMigrationsThrough,
  seedEveryTable,
} from "@/test/migration-chain";
import { spawnSync } from "../../../scripts/lib/child-with-limit.mjs";

/**
 * `npm run db:migrate` feeds `check:build`, the integration and e2e servers and the release
 * artifact build. It used to be `drizzle-kit migrate`, which opens SQLite with foreign keys ON:
 * 0021's DROP TABLE media_assets then cascade-deletes media_attachments on a database that has
 * them, which runMigrations no longer does. Drive the real npm script against a seeded database at 0020.
 */

const work = mkdtempSync(join(process.env.SIGNALS_DATA_DIR ?? tmpdir(), "db-migrate-script-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** The caller's environment without Vitest's markers, as a shell running `npm run` has it. */
function scriptEnv(dataDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, SIGNALS_DATA_DIR: dataDir };
  for (const key of Object.keys(env)) {
    if (key === "VITEST" || key.startsWith("VITEST_") || key === "SIGNALS_MIGRATIONS_DIR") delete env[key];
  }
  return env;
}

describe("npm run db:migrate", () => {
  it("upgrades a seeded database at 0020 to the latest like the app: every row and foreign key kept, the legacy media backfilled", () => {
    const dataDir = join(work, "from-0020");
    const dbPath = runMigrationsThrough(dataDir, join(work, "chain"), journalIdxOf("0020"));

    const seeded = new Database(dbPath);
    let before: Record<string, number>;
    try {
      seedEveryTable(seeded);
      expect(foreignKeyViolations(seeded)).toEqual([]);
      before = rowCounts(seeded);
      expect(before.media_attachments).toBe(1);
    } finally {
      seeded.close();
    }

    const result = spawnSync("npm", ["run", "db:migrate"], {
      cwd: process.cwd(),
      env: scriptEnv(dataDir),
      encoding: "utf8",
      timeout: 120_000,
    });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);

    const migrated = new Database(dbPath, { readonly: true });
    try {
      const applied = migrated.prepare("SELECT COUNT(*) AS n FROM __drizzle_migrations").get() as { n: number };
      expect(applied.n).toBe(readJournal().entries.length);
      expect(foreignKeyViolations(migrated)).toEqual([]);
      const after = rowCounts(migrated);
      const changed = Object.entries(before)
        .filter(([table, count]) => table in after && after[table] !== count)
        .map(([table, count]) => `${table} ${count} -> ${after[table]}`);
      // Like the app at boot, runMigrations backfills the seeded media_assets row's legacy
      // content_item_id into an attachment before 0021 drops that column (migrate-media-pre-drop.ts):
      // one row gained, none lost. drizzle-kit skipped that backfill and lost the existing row.
      expect(changed).toEqual(["media_attachments 1 -> 2"]);
    } finally {
      migrated.close();
    }
  }, 180_000);
});
