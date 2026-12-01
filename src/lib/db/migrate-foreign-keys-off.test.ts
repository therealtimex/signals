import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  foreignKeyViolations,
  migrationsFolderWithExtras,
  readJournal,
  rowCounts,
  runMigrationsFrom,
  runMigrationsThrough,
  seedEveryTable,
} from "@/test/migration-chain";

const work = mkdtempSync(join(process.env.SIGNALS_DATA_DIR ?? tmpdir(), "migrate-foreign-keys-off-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const entries = readJournal().entries;
const lastIdx = entries[entries.length - 1].idx;
const latestDir = join(work, "latest");
let copies = 0;

beforeAll(() => {
  runMigrationsThrough(latestDir, work, lastIdx);
});

/** A copy of the fully migrated, unseeded database, in a dir of its own. */
function copyOfLatest(): string {
  const dir = join(work, `copy-${(copies += 1)}`);
  mkdirSync(dir, { recursive: true });
  copyFileSync(join(latestDir, "data.db"), join(dir, "data.db"));
  return dir;
}

function open(dir: string): Database.Database {
  const sqlite = new Database(join(dir, "data.db"));
  sqlite.pragma("foreign_keys = ON");
  return sqlite;
}

function appliedMigrations(dir: string): number {
  const sqlite = open(dir);
  try {
    return (sqlite.prepare("SELECT COUNT(*) AS n FROM __drizzle_migrations").get() as { n: number }).n;
  } finally {
    sqlite.close();
  }
}

/**
 * The migration drizzle-kit generates to rebuild `table` (as 0021 did for media_assets):
 * `PRAGMA foreign_keys=OFF`, create `__new_<table>`, copy the rows, DROP TABLE, rename,
 * `PRAGMA foreign_keys=ON`, then the table's indexes again. `copyRows: false` leaves the copy out.
 */
function rebuildMigration(sqlite: Database.Database, table: string, { copyRows = true } = {}): string {
  const createSql = (sqlite.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as {
    sql: string;
  }).sql;
  const newCreate = createSql.replace(/^CREATE TABLE [`"]?\w+[`"]?/, `CREATE TABLE \`__new_${table}\``);
  if (newCreate === createSql) throw new Error(`can't rename ${table} in: ${createSql.slice(0, 80)}`);
  const columns = (sqlite.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[])
    .map((column) => `"${column.name}"`)
    .join(", ");
  const indexes = (
    sqlite
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL")
      .all(table) as { sql: string }[]
  ).map((row) => row.sql);
  return [
    "PRAGMA foreign_keys=OFF;",
    `${newCreate};`,
    ...(copyRows ? [`INSERT INTO \`__new_${table}\`(${columns}) SELECT ${columns} FROM \`${table}\`;`] : []),
    `DROP TABLE \`${table}\`;`,
    `ALTER TABLE \`__new_${table}\` RENAME TO \`${table}\`;`,
    "PRAGMA foreign_keys=ON;",
    ...indexes.map((sql) => `${sql};`),
  ].join("--> statement-breakpoint\n");
}

function childTablesOf(sqlite: Database.Database, parent: string): string[] {
  return (sqlite.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as { name: string }[])
    .map((row) => row.name)
    .filter((name) =>
      (sqlite.prepare(`PRAGMA foreign_key_list("${name}")`).all() as { table: string }[]).some((fk) => fk.table === parent),
    );
}

describe("runMigrations runs migrations with foreign keys off, and rolls back new dangling references", () => {
  it.each(["contacts", "media_assets"])("a drizzle-kit rebuild of %s keeps every child row", (table) => {
    const dir = copyOfLatest();
    const sqlite = open(dir);
    seedEveryTable(sqlite);
    const children = childTablesOf(sqlite, table);
    expect(children.length, `${table} has child tables`).toBeGreaterThan(0);
    const before = rowCounts(sqlite);
    const sql = rebuildMigration(sqlite, table);
    sqlite.close();

    const folder = migrationsFolderWithExtras(work, lastIdx, `rebuild-${table}`, [{ tag: `9001_rebuild_${table}`, sql }]);
    runMigrationsFrom(dir, folder);

    const upgraded = open(dir);
    expect(foreignKeyViolations(upgraded)).toEqual([]);
    expect(rowCounts(upgraded)).toEqual(before);
    upgraded.close();
    expect(appliedMigrations(dir)).toBe(entries.length + 1);
  });

  it("rolls every pending migration back when one leaves foreign keys pointing at missing rows", () => {
    const dir = copyOfLatest();
    const sqlite = open(dir);
    seedEveryTable(sqlite);
    const before = rowCounts(sqlite);
    const dropContacts = rebuildMigration(sqlite, "contacts", { copyRows: false });
    sqlite.close();

    const folder = migrationsFolderWithExtras(work, lastIdx, "dangling", [
      { tag: "9001_add_table", sql: "CREATE TABLE `t9001` (`id` text PRIMARY KEY NOT NULL);" },
      { tag: "9002_lose_contacts", sql: dropContacts },
    ]);
    expect(() => runMigrationsFrom(dir, folder)).toThrow(
      /Migration 9002_lose_contacts left foreign keys pointing at missing rows: .*-> contacts \(\+1\).*Every pending migration was rolled back/,
    );

    const after = open(dir);
    expect(rowCounts(after), "every row is still there, and 9001's table was rolled back too").toEqual(before);
    expect(foreignKeyViolations(after)).toEqual([]);
    after.close();
    expect(appliedMigrations(dir)).toBe(entries.length);
  });

  it("upgrades a database that already has a dangling reference, and keeps it as it was", () => {
    const dir = join(work, "pre-existing");
    runMigrationsThrough(dir, work, lastIdx - 1);
    const sqlite = new Database(join(dir, "data.db"));
    seedEveryTable(sqlite);
    sqlite.pragma("foreign_keys = OFF");
    sqlite.prepare("UPDATE contact_channels SET contact_id = 'gone'").run();
    const violationsBefore = foreignKeyViolations(sqlite);
    expect(violationsBefore.map((violation) => violation.table)).toEqual(["contact_channels"]);
    const before = rowCounts(sqlite);
    sqlite.close();

    runMigrationsThrough(dir, work, lastIdx);

    const upgraded = new Database(join(dir, "data.db"));
    expect(foreignKeyViolations(upgraded)).toEqual(violationsBefore);
    const after = rowCounts(upgraded);
    upgraded.close();
    for (const [table, count] of Object.entries(before)) expect(after[table], table).toBe(count);
    expect(appliedMigrations(dir)).toBe(entries.length);
  });

  it("still fails a migration that adds a new dangling reference to a database that already had one", () => {
    const dir = copyOfLatest();
    const sqlite = open(dir);
    seedEveryTable(sqlite);
    sqlite.pragma("foreign_keys = OFF");
    sqlite.prepare("UPDATE contact_channels SET contact_id = 'gone'").run();
    sqlite.close();

    const folder = migrationsFolderWithExtras(work, lastIdx, "dangling-on-dangling", [
      { tag: "9001_orphan_identity", sql: "UPDATE `contact_identities` SET `contact_id` = 'also-gone';" },
    ]);
    expect(() => runMigrationsFrom(dir, folder)).toThrow(/9001_orphan_identity left .*contact_identities -> contacts \(\+1\)/);

    const after = open(dir);
    expect(foreignKeyViolations(after).map((violation) => violation.table)).toEqual(["contact_channels"]);
    after.close();
  });
});

describe("every migration as a start point upgrades straight to the latest in one runMigrations call", () => {
  const chainDir = join(work, "every-start-chain");

  // A database at migration S takes every migration after it in one drizzle transaction. Every
  // migration is a start point, a superset of the released versions.
  it.each(entries.slice(0, -1).map((entry) => [entry.tag, entry.idx] as const))("from %s", (tag, idx) => {
    runMigrationsThrough(chainDir, work, idx);
    const dir = join(work, `from-${tag}`);
    mkdirSync(dir, { recursive: true });
    copyFileSync(join(chainDir, "data.db"), join(dir, "data.db"));
    const sqlite = open(dir);
    seedEveryTable(sqlite);
    const before = rowCounts(sqlite);
    sqlite.close();

    runMigrationsThrough(dir, work, lastIdx);

    const upgraded = open(dir);
    const violations = foreignKeyViolations(upgraded);
    const after = rowCounts(upgraded);
    upgraded.close();
    rmSync(dir, { recursive: true, force: true });
    expect(violations, `${tag} -> latest leaves no dangling foreign key`).toEqual([]);
    const changed = Object.keys(before)
      .filter((table) => table in after && after[table] !== before[table])
      .map((table) => `${table} ${before[table]} -> ${after[table]}`);
    expect(changed, `${tag} -> latest keeps the row count of every table that still exists`).toEqual([]);
  });
});
