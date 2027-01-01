import { createRequire } from "node:module";
import { dirname, join } from "path";
import { resolveHomePrefixedPath, resolveSignalsDataDir } from "@/lib/signals-data-dir";
import { assertInstanceDataDir } from "@/lib/instance/data-dir";
import { mkdirSync, existsSync } from "fs";
import { fileURLToPath } from "url";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import Database from "better-sqlite3";
import * as schema from "./schema";
import { enableWalJournalMode } from "./journal-mode";
import { foldForSearch } from "@/lib/search-text";
import { SEARCH_FOLD_SQL_FUNCTION } from "./search-fold";

// A Dev instance (SIGNALS_INSTANCE=dev) must never open the canonical ~/.signals database
// (ADR-541-5): refuse before the data directory is created or SQLite is opened.
assertInstanceDataDir();

const require = createRequire(import.meta.url);

const isStandaloneBuild = process.env.SIGNALS_BOOT_MIGRATIONS_DONE === "1";
const migrationsManagedByRunningApp = process.env.SIGNALS_SKIP_CLIENT_MIGRATIONS === "1";
const dataDir = resolveSignalsDataDir();

if (!isStandaloneBuild && !existsSync(dataDir)) {
  mkdirSync(dataDir, { recursive: true });
}

const dbPath = isStandaloneBuild ? ":memory:" : join(dataDir, "data.db");
const sqlite = new Database(dbPath);

// busy_timeout first, so every statement after it waits for a lock instead of failing at once.
// The WAL switch needs its own retry: SQLite answers it SQLITE_BUSY without the busy handler when
// several connections open a fresh file at once (next build's page-data workers).
sqlite.pragma("busy_timeout = 10000");
enableWalJournalMode(sqlite);
sqlite.pragma("foreign_keys = ON");
// The searches of the lists compare without case and accents, which SQLite can't do beyond ASCII.
sqlite.function(SEARCH_FOLD_SQL_FUNCTION, { deterministic: true }, (value: unknown) =>
  typeof value === "string" ? foldForSearch(value) : value,
);

let migrationsApplied = false;
function applyMigrationsOnce(): void {
  if (migrationsApplied) return;
  migrationsApplied = true;
  if (process.env.VITEST === "true") return;
  // Experience fixtures run only after the target app's health check succeeds,
  // so that app already owns migration of its disposable data directory. The
  // fixture subprocess must not try to load the deferred CommonJS migration
  // bridge through vite-node (or race the running app's database connection).
  if (migrationsManagedByRunningApp) return;

  if (isStandaloneBuild) {
    const migrationsDir =
      resolveHomePrefixedPath(process.env.SIGNALS_MIGRATIONS_DIR) ??
      join(dirname(fileURLToPath(import.meta.url)), "migrations");
    if (existsSync(migrationsDir)) {
      migrate(drizzle(sqlite, { schema }), { migrationsFolder: migrationsDir });
    }
    return;
  }

  require("./migrate").runMigrations(dataDir);
}

applyMigrationsOnce();

export const db = drizzle(sqlite, { schema });
export { sqlite };
export type DbRunner = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];
export { schema };
export { dataDir, dbPath };
