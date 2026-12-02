/**
 * Upgrade tests through the production path: `runMigrations` (every pending migration in one
 * transaction, foreign keys off, on a connection that `migrate.ts` set up) against a migrations
 * folder cut off at a given journal entry. `applyMigrationFiles` runs each statement outside a
 * transaction, where `PRAGMA foreign_keys=OFF` takes effect, so it can't show what an upgrade does.
 */
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import { runMigrations } from "@/lib/db/migrate";

export const MIGRATIONS_DIR = fileURLToPath(new URL("../lib/db/migrations", import.meta.url));

export type JournalEntry = { idx: number; version: string; when: number; tag: string; breakpoints: boolean };
type Journal = { version: string; dialect: string; entries: JournalEntry[] };

export function readJournal(dir = MIGRATIONS_DIR): Journal {
  return JSON.parse(readFileSync(join(dir, "meta", "_journal.json"), "utf8")) as Journal;
}

/** The real migrations folder as it was at journal entry `lastIdx`, written once under `workDir`. */
export function migrationsFolderThrough(workDir: string, lastIdx: number): string {
  const dir = join(workDir, `migrations-through-${String(lastIdx).padStart(4, "0")}`);
  if (existsSync(dir)) return dir;
  const journal = readJournal();
  if (!journal.entries.some((entry) => entry.idx === lastIdx)) {
    throw new Error(`No migration with journal idx ${lastIdx}`);
  }
  mkdirSync(join(dir, "meta"), { recursive: true });
  const entries = journal.entries.filter((entry) => entry.idx <= lastIdx);
  for (const entry of entries) copyFileSync(join(MIGRATIONS_DIR, `${entry.tag}.sql`), join(dir, `${entry.tag}.sql`));
  writeFileSync(join(dir, "meta", "_journal.json"), JSON.stringify({ ...journal, entries }, null, 2));
  return dir;
}

/**
 * The real migrations through `lastIdx`, plus extra test-only migrations after them, each given as
 * `{ tag, sql }` with drizzle's `--> statement-breakpoint` separators.
 */
export function migrationsFolderWithExtras(
  workDir: string,
  lastIdx: number,
  name: string,
  extras: { tag: string; sql: string }[],
): string {
  const dir = join(workDir, `migrations-${name}`);
  cpSync(migrationsFolderThrough(workDir, lastIdx), dir, { recursive: true });
  const journalPath = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as Journal;
  let when = journal.entries[journal.entries.length - 1].when;
  let idx = journal.entries[journal.entries.length - 1].idx;
  for (const extra of extras) {
    when += 1000;
    idx += 1;
    writeFileSync(join(dir, `${extra.tag}.sql`), extra.sql);
    journal.entries.push({ idx, version: "6", when, tag: extra.tag, breakpoints: true });
  }
  writeFileSync(journalPath, JSON.stringify(journal, null, 2));
  return dir;
}

/** `runMigrations(dataDir)`, the production entry point, with `SIGNALS_MIGRATIONS_DIR` set to `folder`. */
export function runMigrationsFrom(dataDir: string, folder: string): string {
  const previous = process.env.SIGNALS_MIGRATIONS_DIR;
  process.env.SIGNALS_MIGRATIONS_DIR = folder;
  try {
    return runMigrations(dataDir);
  } finally {
    if (previous === undefined) delete process.env.SIGNALS_MIGRATIONS_DIR;
    else process.env.SIGNALS_MIGRATIONS_DIR = previous;
  }
}

/** `runMigrations(dataDir)` through journal entry `lastIdx` of the real migrations. */
export function runMigrationsThrough(dataDir: string, workDir: string, lastIdx: number): string {
  return runMigrationsFrom(dataDir, migrationsFolderThrough(workDir, lastIdx));
}

export function journalIdxOf(tagPrefix: string): number {
  const entry = readJournal().entries.find((candidate) => candidate.tag.startsWith(tagPrefix));
  if (!entry) throw new Error(`No migration tagged ${tagPrefix}*`);
  return entry.idx;
}

export function userTables(sqlite: Database.Database): string[] {
  return (
    sqlite
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> '__drizzle_migrations' ORDER BY name`,
      )
      .all() as { name: string }[]
  ).map((row) => row.name);
}

export function rowCounts(sqlite: Database.Database): Record<string, number> {
  return Object.fromEntries(
    userTables(sqlite).map((name) => [name, (sqlite.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n: number }).n]),
  );
}

export type ForeignKeyViolation = { table: string; rowid: number | null; parent: string; fkid: number };

export function foreignKeyViolations(sqlite: Database.Database): ForeignKeyViolation[] {
  return sqlite.pragma("foreign_key_check") as ForeignKeyViolation[];
}

type ColumnInfo = { cid: number; name: string; type: string; notnull: number; dflt_value: string | null; pk: number };
type ForeignKeyInfo = { id: number; seq: number; table: string; from: string; to: string | null };

/** A value for a NOT NULL column with no default, by the declared type's affinity. */
function placeholderFor(table: string, column: ColumnInfo): unknown {
  const type = column.type.toUpperCase();
  if (type.includes("INT")) return 1;
  if (type.includes("REAL") || type.includes("FLOA") || type.includes("DOUB")) return 1.5;
  if (type.includes("BLOB")) return Buffer.from([0]);
  if (type.includes("CHAR") || type.includes("CLOB") || type.includes("TEXT") || type === "") {
    return `seed-${table}-${column.name}`;
  }
  return 1; // NUMERIC affinity
}

/**
 * Insert one row into every user table, parents before children, with every foreign-key column
 * pointing at its parent's seeded row, so every FK edge in the schema carries data. A NOT NULL
 * column without a default gets a placeholder by type; other columns keep their default or NULL.
 * A self-reference points at the row itself. Throws, naming the table, when a row can't be
 * inserted or the order can't be resolved: no table is ever skipped.
 */
export function seedEveryTable(sqlite: Database.Database): Record<string, Record<string, unknown>> {
  const tables = userTables(sqlite);
  const info = new Map(
    tables.map((table) => [
      table,
      {
        columns: sqlite.prepare(`PRAGMA table_info("${table}")`).all() as ColumnInfo[],
        foreignKeys: sqlite.prepare(`PRAGMA foreign_key_list("${table}")`).all() as ForeignKeyInfo[],
      },
    ]),
  );
  for (const [table, { foreignKeys }] of info) {
    const composite = foreignKeys.filter((fk) => foreignKeys.some((other) => other.id === fk.id && other.seq > 0));
    if (composite.length > 0) throw new Error(`seedEveryTable: ${table} has a composite foreign key; teach the seeder`);
    for (const fk of foreignKeys) {
      if (!info.has(fk.table)) throw new Error(`seedEveryTable: ${table}.${fk.from} references missing table ${fk.table}`);
    }
  }

  const seeded: Record<string, Record<string, unknown>> = {};
  const remaining = new Set(tables);
  while (remaining.size > 0) {
    const ready = [...remaining].filter((table) =>
      info.get(table)!.foreignKeys.every((fk) => fk.table === table || !remaining.has(fk.table)),
    );
    if (ready.length === 0) {
      throw new Error(`seedEveryTable: foreign keys form a cycle among ${[...remaining].join(", ")}; teach the seeder`);
    }
    for (const table of ready) {
      seeded[table] = insertSeedRow(sqlite, table, info.get(table)!, seeded);
      remaining.delete(table);
    }
  }
  return seeded;
}

function insertSeedRow(
  sqlite: Database.Database,
  table: string,
  { columns, foreignKeys }: { columns: ColumnInfo[]; foreignKeys: ForeignKeyInfo[] },
  seeded: Record<string, Record<string, unknown>>,
): Record<string, unknown> {
  const pkColumns = columns.filter((column) => column.pk > 0);
  const integerRowidPk = pkColumns.length === 1 && pkColumns[0].type.toUpperCase() === "INTEGER";
  const values: Record<string, unknown> = {};
  const selfRefs: { from: string; to: string | null }[] = [];

  for (const column of columns) {
    const fk = foreignKeys.find((candidate) => candidate.from === column.name);
    if (fk && fk.table === table) {
      selfRefs.push({ from: fk.from, to: fk.to });
      continue;
    }
    if (fk) {
      const parentRow = seeded[fk.table];
      const parentColumn = fk.to ?? primaryKeyOf(sqlite, fk.table);
      values[column.name] = parentRow[parentColumn];
      continue;
    }
    if (column.pk > 0 && integerRowidPk) continue; // rowid alias: SQLite assigns it
    if (column.pk > 0) {
      values[column.name] = column.type.toUpperCase().includes("INT") ? 1 : `seed-${table}`;
      continue;
    }
    if (column.notnull && column.dflt_value === null) values[column.name] = placeholderFor(table, column);
  }
  // A NOT NULL self-reference must point at this row in the same statement.
  for (const ref of selfRefs) {
    const column = columns.find((candidate) => candidate.name === ref.from)!;
    if (!column.notnull) continue;
    const to = ref.to ?? primaryKeyOf(sqlite, table);
    if (values[to] === undefined && integerRowidPk && to === pkColumns[0].name) {
      // SQLite gives a rowid alias its value only on insert, too late for this column: pick it now.
      values[to] = (sqlite.prepare(`SELECT COALESCE(MAX(rowid), 0) + 1 AS next FROM "${table}"`).get() as { next: number }).next;
    }
    values[ref.from] = values[to];
  }

  const names = Object.keys(values);
  const sql = names.length
    ? `INSERT INTO "${table}" (${names.map((name) => `"${name}"`).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`
    : `INSERT INTO "${table}" DEFAULT VALUES`;
  let rowid: number | bigint;
  try {
    rowid = sqlite.prepare(sql).run(...names.map((name) => values[name])).lastInsertRowid;
  } catch (error) {
    throw new Error(`seedEveryTable: can't seed ${table} (${sql}): ${error instanceof Error ? error.message : String(error)}`);
  }
  // A nullable self-reference points at the row once it exists.
  for (const ref of selfRefs) {
    if (values[ref.from] !== undefined) continue;
    const to = ref.to ?? primaryKeyOf(sqlite, table);
    sqlite.prepare(`UPDATE "${table}" SET "${ref.from}" = "${to}" WHERE rowid = ?`).run(rowid);
  }
  const row = sqlite.prepare(`SELECT * FROM "${table}" WHERE rowid = ?`).get(rowid) as Record<string, unknown> | undefined;
  if (!row) throw new Error(`seedEveryTable: ${table} has no row after its insert`);
  return row;
}

function primaryKeyOf(sqlite: Database.Database, table: string): string {
  const pk = (sqlite.prepare(`PRAGMA table_info("${table}")`).all() as ColumnInfo[]).filter((column) => column.pk > 0);
  if (pk.length !== 1) throw new Error(`seedEveryTable: ${table} needs a single-column primary key to be referenced`);
  return pk[0].name;
}
