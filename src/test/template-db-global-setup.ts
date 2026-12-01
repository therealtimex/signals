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
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    /** Path of the run's migrated template `data.db`, or "" when there is none. */
    signalsTemplateDb: string;
  }
}

export const MIGRATIONS_DIR = fileURLToPath(new URL("../lib/db/migrations", import.meta.url));

/**
 * A fresh database at `dbPath` with every migration applied, in WAL mode like `migrate.ts`'s. It uses
 * drizzle's migrate with foreign keys on, not migrateWithForeignKeysOff: on an empty database the two
 * are the same (no rows to keep, and the guard skips a new database). template-db.test.ts checks it.
 */
export function buildTemplateDb(dbPath: string, migrationsFolder = MIGRATIONS_DIR): void {
  const sqlite = new Database(dbPath);
  try {
    sqlite.pragma("journal_mode = WAL");
    sqlite.pragma("foreign_keys = ON");
    migrate(drizzle(sqlite), { migrationsFolder });
    sqlite.pragma("wal_checkpoint(TRUNCATE)");
  } finally {
    sqlite.close();
  }
  if (existsSync(`${dbPath}-wal`)) throw new Error(`template ${dbPath} left a WAL file behind`);
}

export default function setup(project: TestProject): () => void {
  const base = process.env.SIGNALS_DATA_DIR?.replace(/^~/, homedir());
  if (base) mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base ?? tmpdir(), `template-${project.name || "default"}-`));
  const dbPath = join(dir, "data.db");
  buildTemplateDb(dbPath);
  project.provide("signalsTemplateDb", dbPath);
  return () => rmSync(dir, { recursive: true, force: true });
}
