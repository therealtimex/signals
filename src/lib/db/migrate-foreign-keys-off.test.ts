import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  foreignKeyViolations,
  migrationsFolderThrough,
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

/** `contact_channels` rows by id, with every column. */
function channelRows(sqlite: Database.Database): Record<string, unknown>[] {
  return sqlite.prepare("SELECT * FROM contact_channels ORDER BY id").all() as Record<string, unknown>[];
}

/** SQL that inserts a copy of `contact_channels` row `fromId` as `newId`, pointing at `contactId`. */
function copyChannelSql(sqlite: Database.Database, fromId: string, newId: string, contactId: string): string {
  const columns = (sqlite.prepare(`PRAGMA table_info("contact_channels")`).all() as { name: string }[]).map((c) => c.name);
  const select = columns.map((name) =>
    name === "id" ? `'${newId}'` : name === "contact_id" ? `'${contactId}'` : name === "value" ? `'${newId}@example.test'` : `"${name}"`,
  );
  return `INSERT INTO \`contact_channels\` (${columns.map((name) => `"${name}"`).join(", ")}) SELECT ${select.join(", ")} FROM \`contact_channels\` WHERE "id" = '${fromId}';`;
}

describe("the dangling-reference check compares each reference, not a count per table pair", () => {
  it("fails a migration that mends an existing dangling reference and adds a new one in the same tables", () => {
    const dir = copyOfLatest();
    const sqlite = open(dir);
    const seeded = seedEveryTable(sqlite);
    sqlite.pragma("foreign_keys = OFF");
    const channelId = String(seeded.contact_channels.id);
    const contactId = String(seeded.contacts.id);
    sqlite.prepare("UPDATE contact_channels SET contact_id = 'gone' WHERE id = ?").run(channelId);
    const violationsBefore = foreignKeyViolations(sqlite);
    expect(violationsBefore.map((violation) => violation.table)).toEqual(["contact_channels"]);
    const swap = [
      `UPDATE \`contact_channels\` SET \`contact_id\` = '${contactId}' WHERE \`id\` = '${channelId}';`,
      copyChannelSql(sqlite, channelId, "swapped-in", "also-gone"),
    ].join("--> statement-breakpoint\n");
    const before = channelRows(sqlite);
    sqlite.close();

    const folder = migrationsFolderWithExtras(work, lastIdx, "swap", [{ tag: "9001_swap_orphan", sql: swap }]);
    expect(() => runMigrationsFrom(dir, folder)).toThrow(
      /Migration 9001_swap_orphan left foreign keys pointing at missing rows: contact_channels -> contacts \(\+1\)\. Every pending migration was rolled back/,
    );

    const after = open(dir);
    expect(channelRows(after), "the swap was rolled back").toEqual(before);
    expect(foreignKeyViolations(after)).toEqual(violationsBefore);
    after.close();
    expect(appliedMigrations(dir)).toBe(entries.length);
  });

  it("upgrades a database whose existing dangling reference is in a table the migration rebuilds, though its rowid changes", () => {
    const dir = copyOfLatest();
    const sqlite = open(dir);
    const seeded = seedEveryTable(sqlite);
    sqlite.pragma("foreign_keys = OFF");
    const channelId = String(seeded.contact_channels.id);
    // A first row, then the orphan, then the first row deleted: the orphan keeps rowid 2, and the
    // rebuild's INSERT ... SELECT gives it rowid 1.
    sqlite.exec(copyChannelSql(sqlite, channelId, "orphan", "gone"));
    sqlite.prepare("DELETE FROM contact_channels WHERE id = ?").run(channelId);
    const rowidBefore = (sqlite.prepare("SELECT rowid AS r FROM contact_channels WHERE id = 'orphan'").get() as { r: number }).r;
    expect(foreignKeyViolations(sqlite).map(({ table, rowid, parent }) => ({ table, rowid, parent }))).toEqual([
      { table: "contact_channels", rowid: rowidBefore, parent: "contacts" },
    ]);
    const before = channelRows(sqlite);
    const rebuild = rebuildMigration(sqlite, "contact_channels");
    sqlite.close();

    const folder = migrationsFolderWithExtras(work, lastIdx, "rebuild-orphan", [{ tag: "9001_rebuild_channels", sql: rebuild }]);
    runMigrationsFrom(dir, folder);

    const after = open(dir);
    const rowidAfter = (after.prepare("SELECT rowid AS r FROM contact_channels WHERE id = 'orphan'").get() as { r: number }).r;
    expect(rowidAfter, "the rebuild moved the orphan to a new rowid").not.toBe(rowidBefore);
    expect(channelRows(after), "the orphan is kept as it was").toEqual(before);
    expect(foreignKeyViolations(after).map((violation) => violation.table)).toEqual(["contact_channels"]);
    after.close();
    expect(appliedMigrations(dir)).toBe(entries.length + 1);
  });

  /** A latest database with one dangling `contact_channels` row (the seeded one, pointing at 'gone'). */
  function latestWithOrphanChannel(): { dir: string; channelId: string; sqlite: Database.Database } {
    const dir = copyOfLatest();
    const sqlite = open(dir);
    const seeded = seedEveryTable(sqlite);
    sqlite.pragma("foreign_keys = OFF");
    const channelId = String(seeded.contact_channels.id);
    sqlite.prepare("UPDATE contact_channels SET contact_id = 'gone' WHERE id = ?").run(channelId);
    expect(foreignKeyViolations(sqlite).map((violation) => violation.table)).toEqual(["contact_channels"]);
    return { dir, channelId, sqlite };
  }

  it("upgrades a database whose existing dangling reference has its foreign-key column renamed", () => {
    const { dir, channelId, sqlite } = latestWithOrphanChannel();
    sqlite.close();

    const folder = migrationsFolderWithExtras(work, lastIdx, "rename-fk-column", [
      { tag: "9001_rename_fk_column", sql: "ALTER TABLE `contact_channels` RENAME COLUMN `contact_id` TO `contact_ref`;" },
    ]);
    runMigrationsFrom(dir, folder);

    const after = open(dir);
    const row = after.prepare("SELECT contact_ref FROM contact_channels WHERE id = ?").get(channelId) as { contact_ref: string };
    expect(row.contact_ref, "the orphan is kept as it was").toBe("gone");
    expect(foreignKeyViolations(after).map((violation) => violation.table)).toEqual(["contact_channels"]);
    after.close();
    expect(appliedMigrations(dir)).toBe(entries.length + 1);
  });

  it("upgrades a database whose existing dangling reference has its table renamed", () => {
    const { dir, channelId, sqlite } = latestWithOrphanChannel();
    sqlite.close();

    const folder = migrationsFolderWithExtras(work, lastIdx, "rename-child-table", [
      { tag: "9001_rename_child_table", sql: "ALTER TABLE `contact_channels` RENAME TO `contact_channels_v2`;" },
    ]);
    runMigrationsFrom(dir, folder);

    const after = open(dir);
    const row = after.prepare("SELECT contact_id FROM contact_channels_v2 WHERE id = ?").get(channelId) as { contact_id: string };
    expect(row.contact_id, "the orphan is kept as it was").toBe("gone");
    expect(foreignKeyViolations(after).map((violation) => violation.table)).toEqual(["contact_channels_v2"]);
    after.close();
    expect(appliedMigrations(dir)).toBe(entries.length + 1);
  });

  it("still fails a migration that renames a foreign-key column and adds a new dangling reference", () => {
    const { dir, channelId, sqlite } = latestWithOrphanChannel();
    const sql = [
      copyChannelSql(sqlite, channelId, "added-orphan", "also-gone"),
      "ALTER TABLE `contact_channels` RENAME COLUMN `contact_id` TO `contact_ref`;",
    ].join("--> statement-breakpoint\n");
    const before = channelRows(sqlite);
    sqlite.close();

    const folder = migrationsFolderWithExtras(work, lastIdx, "rename-and-add", [{ tag: "9001_rename_and_add", sql }]);
    expect(() => runMigrationsFrom(dir, folder)).toThrow(
      /Migration 9001_rename_and_add left foreign keys pointing at missing rows: contact_channels -> contacts \(\+1\)/,
    );

    const after = open(dir);
    expect(channelRows(after), "the migration was rolled back").toEqual(before);
    after.close();
    expect(appliedMigrations(dir)).toBe(entries.length);
  });

  it("checks a database that has no __drizzle_migrations table yet", () => {
    const dir = join(work, "new-with-orphan");
    const folder = migrationsFolderWithExtras(work, lastIdx, "new-orphan", [
      {
        tag: "9001_seed_orphan",
        sql: [
          "CREATE TABLE `t9001_parent` (`id` text PRIMARY KEY NOT NULL);",
          "CREATE TABLE `t9001_child` (`id` text PRIMARY KEY NOT NULL, `parent_id` text REFERENCES `t9001_parent`(`id`));",
          "INSERT INTO `t9001_child` (`id`, `parent_id`) VALUES ('child', 'nobody');",
        ].join("--> statement-breakpoint\n"),
      },
    ]);
    expect(() => runMigrationsFrom(dir, folder)).toThrow(/Migration 9001_seed_orphan left .*t9001_child -> t9001_parent \(\+1\)/);
    const after = new Database(join(dir, "data.db"));
    const tables = after.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'contacts'").get() as { n: number };
    after.close();
    expect(tables.n, "every migration of that upgrade was rolled back").toBe(0);
  });

  it("records each migration in __drizzle_migrations as drizzle's own migrator does", () => {
    const ours = join(work, "bookkeeping-ours");
    runMigrationsThrough(ours, work, lastIdx);
    const theirs = new Database(":memory:");
    migrate(drizzle(theirs), { migrationsFolder: migrationsFolderThrough(work, lastIdx) });
    const bookkeeping = (sqlite: Database.Database) => ({
      rows: sqlite.prepare("SELECT id, hash, created_at FROM __drizzle_migrations ORDER BY rowid").all(),
      schema: sqlite
        .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
        .all(),
    });
    const ourDb = open(ours);
    try {
      expect(bookkeeping(ourDb)).toEqual(bookkeeping(theirs));
    } finally {
      ourDb.close();
      theirs.close();
    }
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
