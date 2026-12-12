import type Database from "better-sqlite3";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { readFileSync } from "fs";
import { join } from "path";

const MIGRATIONS_TABLE = "__drizzle_migrations";

/**
 * Apply the pending migrations in `migrationsFolder`, foreign keys OFF, in one transaction.
 *
 * drizzle's migrator runs every pending migration in one transaction, where a migration's own
 * `PRAGMA foreign_keys=OFF` does nothing. With foreign keys ON, drizzle-kit's table rebuild
 * (`__new_<table>`, copy, DROP TABLE, rename) then deletes every ON DELETE CASCADE child row:
 * 0021 deletes media_attachments that way on a database that has them. The pragma only works
 * outside a transaction, so it is set here, before BEGIN, and back ON afterwards.
 *
 * In place of the checks that turns off, each migration must leave no dangling reference that the
 * database didn't have before the upgrade (see danglingReferences). One that does rolls back every
 * pending migration, and this throws, naming the migration and the child -> parent tables.
 */
export function migrateWithForeignKeysOff(sqlite: Database.Database, migrationsFolder: string): void {
  if (sqlite.inTransaction) throw new Error("migrateWithForeignKeysOff: the connection is inside a transaction");
  sqlite.pragma("foreign_keys = OFF");
  if (sqlite.pragma("foreign_keys", { simple: true }) !== 0) {
    throw new Error("migrateWithForeignKeysOff: could not turn foreign keys off before migrating");
  }
  try {
    const migrations = readMigrationFiles({ migrationsFolder });
    const hasJournal = sqlite.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(MIGRATIONS_TABLE);
    if (hasJournal && pendingMigrations(sqlite, migrations).length === 0) return;
    // Another connection may finish the upgrade before this one gets the writer lock.
    sqlite.transaction(() => applyPendingMigrations(sqlite, migrationsFolder, migrations)).immediate();
  } finally {
    sqlite.pragma("foreign_keys = ON");
  }
}

type Migrations = ReturnType<typeof readMigrationFiles>;

function pendingMigrations(sqlite: Database.Database, migrations: Migrations) {
  const last = sqlite
    .prepare(`SELECT id, hash, created_at FROM "${MIGRATIONS_TABLE}" ORDER BY created_at DESC LIMIT 1`)
    .get() as { created_at: number | string } | undefined;
  return migrations.filter((migration) => !last || Number(last.created_at) < migration.folderMillis);
}

/**
 * drizzle's migrator for better-sqlite3 (`SQLiteSyncDialect.migrate`, drizzle-orm 0.45.1) with a
 * check between each migration's statements and its `__drizzle_migrations` row. The caller loads the
 * migrations with drizzle's `readMigrationFiles`. This function keeps the same bookkeeping: the same
 * table, the same "newer than the last created_at" rule, the same row per migration
 * (migrate-foreign-keys-off.test.ts compares the two). The check needs queries between
 * migrations, inside the transaction, which drizzle's migrator gives no hook for.
 */
function applyPendingMigrations(sqlite: Database.Database, migrationsFolder: string, migrations: Migrations): void {
  // Byte for byte drizzle's statement: SQLite keeps a table's CREATE text in sqlite_master.
  sqlite.exec(
    `\n\t\t\tCREATE TABLE IF NOT EXISTS "${MIGRATIONS_TABLE}" (\n\t\t\t\tid SERIAL PRIMARY KEY,\n\t\t\t\thash text NOT NULL,\n\t\t\t\tcreated_at numeric\n\t\t\t)\n\t\t`,
  );
  const pending = pendingMigrations(sqlite, migrations);
  if (pending.length === 0) return;

  const journal = JSON.parse(readFileSync(join(migrationsFolder, "meta", "_journal.json"), "utf8")) as {
    entries: { when: number; tag: string }[];
  };
  const tagOf = new Map(journal.entries.map((entry) => [entry.when, entry.tag]));
  const record = sqlite.prepare(`INSERT INTO "${MIGRATIONS_TABLE}" ("hash", "created_at") VALUES (?, ?)`);

  const before = danglingReferences(sqlite);
  for (const migration of pending) {
    for (const statement of migration.sql) sqlite.prepare(statement).run();
    const added = addedReferences(before, danglingReferences(sqlite));
    if (added) {
      const tag = tagOf.get(migration.folderMillis) ?? `created_at ${migration.folderMillis}`;
      throw new Error(
        `Migration ${tag} left foreign keys pointing at missing rows: ${added}. Every pending migration was rolled back.`,
      );
    }
    record.run(migration.hash, migration.folderMillis);
  }
}

type Violation = { table: string; rowid: number | null; parent: string; fkid: number };
type Reference = { child: string; parent: string };

/**
 * Every row `PRAGMA foreign_key_check` reports, keyed by what identifies a broken reference across
 * a migration: the child row's primary key and the values its foreign key holds. Not by table or
 * column names, which a migration may rename (`ALTER TABLE ... RENAME`, `RENAME COLUMN`), and not
 * by rowid or foreign-key id, which drizzle-kit's rebuild (INSERT ... SELECT into a new table) can
 * change. So a reference that was broken before the upgrade keeps its key through a rebuild or a
 * rename, and any other is new. Two rows with the same key are counted. A table without a declared
 * primary key (none in Signals' schema) is keyed by the foreign-key values alone.
 */
function danglingReferences(sqlite: Database.Database): Map<string, Reference & { count: number }> {
  const references = new Map<string, Reference & { count: number }>();
  const lookups = new Map<string, RowLookup>();
  for (const violation of sqlite.pragma("foreign_key_check") as Violation[]) {
    const lookupKey = JSON.stringify([violation.table, violation.fkid]);
    let lookup = lookups.get(lookupKey);
    if (lookup === undefined) {
      lookup = rowLookup(sqlite, violation.table, violation.fkid);
      lookups.set(lookupKey, lookup);
    }
    const row = violation.rowid === null ? undefined : (lookup.statement.get(violation.rowid) as unknown[] | undefined);
    const key = JSON.stringify(row ? [row.slice(0, lookup.foreignKeyColumns), row.slice(lookup.foreignKeyColumns)] : null);
    const existing = references.get(key);
    if (existing) existing.count += 1;
    else references.set(key, { child: violation.table, parent: violation.parent, count: 1 });
  }
  return references;
}

type RowLookup = { statement: Database.Statement; foreignKeyColumns: number };

/** A statement reading a row of `table` by rowid: foreign key `fkid`'s values, then the primary key's. */
function rowLookup(sqlite: Database.Database, table: string, fkid: number): RowLookup {
  const from: string[] = [];
  for (const fk of sqlite.prepare(`PRAGMA foreign_key_list(${quote(table)})`).all() as { id: number; seq: number; from: string }[]) {
    if (fk.id === fkid) from[fk.seq] = fk.from;
  }
  const primaryKey = (sqlite.prepare(`PRAGMA table_info(${quote(table)})`).all() as { name: string; pk: number }[])
    .filter((column) => column.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((column) => column.name);
  const columns = [...from, ...primaryKey].map(quote).join(", ") || "NULL";
  return {
    statement: sqlite.prepare(`SELECT ${columns} FROM ${quote(table)} WHERE rowid = ?`).raw(),
    foreignKeyColumns: from.length,
  };
}

/** `child -> parent (+n)` for each table pair with references in `now` that `before` didn't have. */
function addedReferences(
  before: Map<string, { count: number }>,
  now: Map<string, Reference & { count: number }>,
): string | null {
  const added = new Map<string, number>();
  for (const [key, reference] of now) {
    const extra = reference.count - (before.get(key)?.count ?? 0);
    if (extra <= 0) continue;
    const pair = `${reference.child} -> ${reference.parent}`;
    added.set(pair, (added.get(pair) ?? 0) + extra);
  }
  return added.size === 0 ? null : [...added].map(([pair, n]) => `${pair} (+${n})`).join(", ");
}

function quote(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}
