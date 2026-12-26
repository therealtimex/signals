import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  foreignKeyViolations,
  journalIdxOf,
  runMigrationsThrough,
  seedEveryTable,
  userTables,
} from "@/test/migration-chain";

// #733 Phase 2: 0046 only adds contact_runbooks and runbook_jobs. A database at 0045 with a row in
// every table takes it, through the production path, with every existing row and table unchanged.

const NEW_TABLES = ["contact_runbooks", "runbook_jobs"];
const work = mkdtempSync(join(process.env.SIGNALS_DATA_DIR ?? tmpdir(), "migrate-contact-runbooks-"));
const dataDir = join(work, "data");
afterAll(() => rmSync(work, { recursive: true, force: true }));

function open(): Database.Database {
  const sqlite = new Database(join(dataDir, "data.db"));
  sqlite.pragma("foreign_keys = ON");
  return sqlite;
}

/** Every row of every table that isn't new, and the DDL of those tables and their indexes. */
function existingContent(sqlite: Database.Database) {
  const tables = userTables(sqlite).filter((name) => !NEW_TABLES.includes(name));
  return {
    rows: Object.fromEntries(tables.map((name) => [name, sqlite.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()])),
    ddl: sqlite
      .prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`)
      .all()
      .filter((entry) => !NEW_TABLES.includes((entry as { tbl_name: string }).tbl_name)),
  };
}

describe("contact runbooks migration", () => {
  let before: ReturnType<typeof existingContent>;

  beforeAll(() => {
    const target = journalIdxOf("0046_");
    runMigrationsThrough(dataDir, work, target - 1);
    const seeded = open();
    seedEveryTable(seeded);
    before = existingContent(seeded);
    seeded.close();
    runMigrationsThrough(dataDir, work, target);
  });

  it("adds exactly two empty tables and leaves every existing row and table as it was", () => {
    const sqlite = open();
    expect(Object.values(before.rows).every((rows) => rows.length > 0)).toBe(true);
    expect(existingContent(sqlite)).toEqual(before);
    expect(userTables(sqlite).filter((name) => !(name in before.rows))).toEqual(NEW_TABLES);
    for (const table of NEW_TABLES) {
      expect(sqlite.prepare(`SELECT COUNT(*) FROM "${table}"`).pluck().get(), table).toBe(0);
    }
    expect(foreignKeyViolations(sqlite)).toEqual([]);
    sqlite.close();
  });

  it("the database itself allows one open job and one active runbook per contact and goal", () => {
    const sqlite = open();
    sqlite.exec(`
      INSERT INTO contacts (id, name) VALUES ('rb-1', 'Ann'), ('rb-2', 'Bob');
      INSERT INTO workflow_runs (id, workflow_type) VALUES ('rb-run', 'runbook');
    `);
    const job = sqlite.prepare(`INSERT INTO runbook_jobs
      (id, contact_id, goal, status, trigger, prompt_version, evidence_hash, evidence, provenance, workflow_run_id, deadline_at)
      VALUES (?, ?, ?, ?, 'user', 1, 'h', '{}', '{}', 'rb-run', 1)`);
    job.run("j1", "rb-1", "connect", "queued");
    expect(() => job.run("j2", "rb-1", "connect", "running")).toThrow(/UNIQUE/);
    expect(() => job.run("j3", "rb-1", null, "queued")).toThrow(/NOT NULL/);
    job.run("j4", "rb-1", "partnership", "queued");
    job.run("j5", "rb-2", "connect", "queued");
    for (const [id, status] of [["j6", "completed"], ["j7", "failed"], ["j8", "timeout"], ["j9", "superseded"]]) {
      job.run(id, "rb-1", "connect", status);
    }

    const runbook = sqlite.prepare(`INSERT INTO contact_runbooks
      (id, contact_id, goal, status, archetype, recommended_channel, headline, strategy, confidence, evidence_hash, expires_at)
      VALUES (?, ?, ?, ?, 'other', 'x', 'h', 's', 0.4, 'h', 1)`);
    runbook.run("r1", "rb-1", "connect", "active");
    expect(() => runbook.run("r2", "rb-1", "connect", "active")).toThrow(/UNIQUE/);
    expect(() => runbook.run("r3", "rb-1", null, "active")).toThrow(/NOT NULL/);
    runbook.run("r4", "rb-1", "connect", "superseded");
    runbook.run("r5", "rb-1", "connect", "superseded");
    runbook.run("r6", "rb-2", "connect", "active");
    // A runbook is private unless the writer says otherwise.
    expect(sqlite.prepare(`SELECT scope FROM contact_runbooks WHERE id = 'r1'`).pluck().get()).toBe("local_only");
    sqlite.close();
  });

  it("an older version finds nothing to migrate, and deleting a contact removes its rows in both tables", () => {
    // What the previous release does at boot on this database: its own migrations, none pending.
    runMigrationsThrough(dataDir, work, journalIdxOf("0046_") - 1);
    const sqlite = open();
    expect(sqlite.prepare(`SELECT COUNT(*) FROM contact_runbooks WHERE contact_id = 'rb-1'`).pluck().get()).toBe(3);
    sqlite.exec(`DELETE FROM contacts WHERE id = 'rb-1'`);
    expect(sqlite.prepare(`SELECT DISTINCT contact_id FROM runbook_jobs`).pluck().all()).toEqual(["rb-2"]);
    expect(sqlite.prepare(`SELECT DISTINCT contact_id FROM contact_runbooks`).pluck().all()).toEqual(["rb-2"]);
    expect(foreignKeyViolations(sqlite)).toEqual([]);
    sqlite.close();
  });
});
