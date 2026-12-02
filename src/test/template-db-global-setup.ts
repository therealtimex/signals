/**
 * Vitest globalSetup: migrate one template database per run, so each test file's data dir starts
 * from a copy of it (src/test/setup-template-db.ts) instead of running every migration from zero.
 * Vitest gives every test file its own `worker-<id>` dir, so that was one full migration per file.
 *
 * The template lives in the run's SIGNALS_DATA_DIR (on the test farm, under $TESTFARM_RUN_DIR),
 * or in a temp dir when none is set, and teardown removes it. Files still run `runMigrations` on
 * their copy, so anything newer than the template is applied as before.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import type { TestProject } from "vitest/node";
import { migrateWithForeignKeysOff } from "../lib/db/migrate-foreign-keys-off";
import { assertNotCanonicalDataDir } from "./test-isolation";

declare module "vitest" {
  export interface ProvidedContext {
    /** Path of the run's migrated template `data.db`, or "" when there is none. */
    signalsTemplateDb: string;
  }
}

export const MIGRATIONS_DIR = fileURLToPath(new URL("../lib/db/migrations", import.meta.url));

/**
 * Marks the run's template in the database header (`PRAGMA application_id`, which Signals doesn't
 * use), so template-db.test.ts can tell a copy of it from a database migrated from zero.
 */
export const TEMPLATE_DB_APPLICATION_ID = 0x5347_5444; // "SGTD"

/**
 * A fresh database at `dbPath` with every migration applied the way `migrate.ts` applies them
 * (WAL, then migrateWithForeignKeysOff), and TEMPLATE_DB_APPLICATION_ID in its header.
 * template-db.test.ts checks it against runMigrations.
 */
export function buildTemplateDb(dbPath: string, migrationsFolder = MIGRATIONS_DIR): void {
  const sqlite = new Database(dbPath);
  try {
    sqlite.pragma("journal_mode = WAL");
    sqlite.pragma("foreign_keys = ON");
    migrateWithForeignKeysOff(sqlite, migrationsFolder);
    sqlite.pragma(`application_id = ${TEMPLATE_DB_APPLICATION_ID}`);
    sqlite.pragma("wal_checkpoint(TRUNCATE)");
  } finally {
    sqlite.close();
  }
  if (existsSync(`${dbPath}-wal`)) throw new Error(`template ${dbPath} left a WAL file behind`);
}

export default function setup(project: TestProject): () => void {
  const base = process.env.SIGNALS_DATA_DIR?.replace(/^~/, homedir());
  const parent = base ?? tmpdir();
  // Whichever parent was chosen, a SIGNALS_DATA_DIR or the OS temp dir (TMPDIR, TEMP on Windows),
  // is refused when it is ~/.signals or inside it, links resolved, before anything is created.
  assertNotCanonicalDataDir(parent, base ? "SIGNALS_DATA_DIR" : "TMPDIR");
  if (base) mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(parent, `template-${project.name || "default"}-`));
  const dbPath = join(dir, "data.db");
  buildTemplateDb(dbPath);
  project.provide("signalsTemplateDb", dbPath);
  return () => rmSync(dir, { recursive: true, force: true });
}
