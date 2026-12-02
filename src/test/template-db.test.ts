import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import Database from "better-sqlite3";
import { afterAll, describe, expect, inject, it } from "vitest";
import { runMigrations } from "@/lib/db/migrate";
import { buildTemplateDb } from "./template-db-global-setup";

const work = mkdtempSync(join(tmpdir(), "signals-template-db-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

function schemaOf(path: string) {
  const sqlite = new Database(path, { readonly: true });
  try {
    return {
      objects: sqlite
        .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
        .all(),
      migrations: sqlite.prepare("SELECT hash, created_at FROM __drizzle_migrations ORDER BY id").all(),
      journalMode: sqlite.pragma("journal_mode", { simple: true }),
      userVersion: sqlite.pragma("user_version", { simple: true }),
    };
  } finally {
    sqlite.close();
  }
}

function applicationIdOf(path: string): number {
  const sqlite = new Database(path, { readonly: true });
  try {
    return sqlite.pragma("application_id", { simple: true }) as number;
  } finally {
    sqlite.close();
  }
}

describe("per-run template database", () => {
  it("has exactly the schema and migration rows that runMigrations gives a new data dir", () => {
    const templatePath = join(work, "template.db");
    buildTemplateDb(templatePath);
    expect(existsSync(`${templatePath}-wal`), "the template is one file a copy can take").toBe(false);
    const freshPath = runMigrations(join(work, "fresh"));
    expect(schemaOf(templatePath)).toEqual(schemaOf(freshPath));
  });

  it("is provided to this run from inside the run's data dir, and this file's database started from it", () => {
    const template = inject("signalsTemplateDb");
    expect(template, "the unit project's globalSetup provides a template").toBeTruthy();
    expect(existsSync(template)).toBe(true);
    const dataDir = process.env.SIGNALS_DATA_DIR!;
    // setup-env.ts puts each file in <base>/worker-<id> when SIGNALS_DATA_DIR is set for the run.
    if (/[\\/]worker-[^\\/]+$/.test(dataDir)) {
      expect(relative(dirname(dataDir), template).startsWith(".."), `${template} is inside ${dirname(dataDir)}`).toBe(false);
    }
    expect(schemaOf(join(dataDir, "data.db")).migrations).toEqual(schemaOf(template).migrations);
    // The run's template carries a marker in its header that a database migrated from zero lacks,
    // so a broken copy path, where setup.ts migrates a new database instead, fails here.
    const marker = applicationIdOf(template);
    expect(marker, "the run's template is marked").not.toBe(0);
    expect(applicationIdOf(join(dataDir, "data.db")), "this file's database is a copy of the template").toBe(marker);
    expect(applicationIdOf(runMigrations(join(work, "unmarked"))), "a database migrated from zero has no marker").toBe(0);
  });
});
