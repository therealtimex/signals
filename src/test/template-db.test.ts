import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import Database from "better-sqlite3";
import { afterAll, describe, expect, inject, it } from "vitest";
import type { TestProject } from "vitest/node";
import { runMigrations } from "@/lib/db/migrate";
import setupTemplate, { buildTemplateDb, MIGRATIONS_DIR } from "./template-db-global-setup";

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

function columnsOf(path: string, table: string): string[] {
  const sqlite = new Database(path, { readonly: true });
  try {
    return (sqlite.pragma(`table_info(${table})`) as { name: string }[]).map((column) => column.name);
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

  it("follows a migration that is added, edited, broken or taken away while Vitest watches", () => {
    const migrations = join(work, "migrations");
    const journalPath = join(migrations, "meta", "_journal.json");
    const newMigration = join(migrations, "9999_new.sql");
    cpSync(MIGRATIONS_DIR, migrations, { recursive: true });
    const journalAtStart = readFileSync(journalPath, "utf8");

    // What Vitest gives to a globalSetup, as far as it is used there.
    let template = "";
    let rerun = () => {};
    const project = {
      name: "watch",
      provide: (_key: string, path: string) => (template = path),
      onTestsRerun: (hook: () => void) => (rerun = hook),
    } as unknown as TestProject;
    const teardown = setupTemplate(project, migrations);
    const atStart = schemaOf(template);
    const columnsAfter = (sql: string) => {
      writeFileSync(newMigration, sql);
      rerun();
      expect(existsSync(`${template}-wal`), "the template is one file a copy can take").toBe(false);
      return columnsOf(template, "new_since");
    };

    const journal = JSON.parse(journalAtStart) as { entries: { idx: number; when: number; tag: string }[] };
    const last = journal.entries.at(-1)!;
    journal.entries.push({ ...last, idx: last.idx + 1, when: last.when + 1000, tag: "9999_new" });
    writeFileSync(journalPath, JSON.stringify(journal));
    expect(columnsAfter("CREATE TABLE new_since (id text);")).toEqual(["id"]);
    expect(columnsAfter("CREATE TABLE new_since (id text, extra text);")).toEqual(["id", "extra"]);

    writeFileSync(newMigration, "CREATE TABL new_since (id text);");
    rerun();
    expect(template, "no template, and no error that ends Vitest").toBe("");
    expect(columnsAfter("CREATE TABLE new_since (other text);")).toEqual(["other"]);

    writeFileSync(journalPath, journalAtStart);
    rerun();
    expect(schemaOf(template)).toEqual(atStart);
    teardown();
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
