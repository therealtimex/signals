import type Database from "better-sqlite3";

// Upgrade tests run migrations through runMigrations (src/test/migration-chain.ts), not
// statement by statement: outside drizzle's transaction, PRAGMA foreign_keys=OFF takes effect
// and hides what a real upgrade does.

export function tableExists(sqlite: Database.Database, tableName: string): boolean {
  const row = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { name: string } | undefined;
  return row !== undefined;
}

export function columnExists(
  sqlite: Database.Database,
  tableName: string,
  columnName: string,
): boolean {
  const rows = sqlite.prepare(`PRAGMA table_info(${tableName})`).all() as { name: string }[];
  return rows.some((row) => row.name === columnName);
}

export function listAppliedMigrationTags(sqlite: Database.Database): Set<string> {
  if (!tableExists(sqlite, "__drizzle_migrations")) {
    return new Set();
  }
  const rows = sqlite
    .prepare("SELECT hash FROM __drizzle_migrations")
    .all() as { hash: string }[];
  return new Set(rows.map((row) => row.hash));
}
