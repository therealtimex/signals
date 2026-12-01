import type Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { readFileSync } from "fs";
import { join } from "path";

const MIGRATION_FK_GUARD_FUNCTION = "signals_migration_fk_guard";
const GUARD_TRIGGER = "signals_migration_fk_guard";
const BASELINE_TABLE = "signals_migration_fk_baseline";

/**
 * Apply the pending migrations in `migrationsFolder` with drizzle's migrator, foreign keys OFF.
 *
 * drizzle runs every pending migration in one transaction, where a migration's own
 * `PRAGMA foreign_keys=OFF` does nothing. With foreign keys ON, drizzle-kit's table rebuild
 * (`__new_<table>`, copy, DROP TABLE, rename) then deletes every ON DELETE CASCADE child row:
 * 0021 deletes media_attachments that way on a database that has them. The pragma only works outside a transaction, so it is
 * set here, before the migrator's BEGIN, and back ON afterwards.
 *
 * In place of the checks that turns off, each pending migration must leave no new foreign key
 * pointing at a missing row (see guardForeignKeys); one that does rolls back every pending migration
 * and this throws, naming the migration and the child -> parent tables.
 */
export function migrateWithForeignKeysOff(sqlite: Database.Database, migrationsFolder: string): void {
  if (sqlite.inTransaction) throw new Error("migrateWithForeignKeysOff: the connection is inside a transaction");
  sqlite.pragma("foreign_keys = OFF");
  if (sqlite.pragma("foreign_keys", { simple: true }) !== 0) {
    throw new Error("migrateWithForeignKeysOff: could not turn foreign keys off before migrating");
  }
  try {
    const guard = guardForeignKeys(sqlite, migrationsFolder);
    try {
      migrate(drizzle(sqlite), { migrationsFolder });
    } catch (error) {
      throw guard.failure ?? error;
    } finally {
      sqlite.exec(`DROP TRIGGER IF EXISTS temp.${GUARD_TRIGGER}; DROP TABLE IF EXISTS temp.${BASELINE_TABLE};`);
    }
  } finally {
    sqlite.pragma("foreign_keys = ON");
  }
}

/**
 * When an existing database has pending migrations, check after each one, inside drizzle's
 * transaction, that it added no foreign-key violation. drizzle records each migration with an
 * INSERT into `__drizzle_migrations` right after its statements. A TEMP trigger on that INSERT
 * compares `pragma_foreign_key_check`, per child and parent table, with the counts taken before
 * migrating, and passes any increase to a function that throws; the INSERT fails, and drizzle
 * rolls every pending migration back. (The comparison is SQL because better-sqlite3 lets no
 * function run a query on its own connection.) Violations the database already had are allowed:
 * only new ones fail. A new database (no `__drizzle_migrations` yet) has no rows to lose, so it
 * gets no guard.
 * The comparison is per child -> parent count, so a migration that removes an existing orphan
 * and adds a new one in the same pair nets to zero and isn't caught.
 */
function guardForeignKeys(sqlite: Database.Database, migrationsFolder: string): { failure?: Error } {
  const state: { failure?: Error } = {};
  const hasMigrationsTable = sqlite
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'")
    .get();
  if (!hasMigrationsTable) return state;

  const journal = JSON.parse(readFileSync(join(migrationsFolder, "meta", "_journal.json"), "utf8")) as {
    entries: { when: number; tag: string }[];
  };
  const last = sqlite
    .prepare("SELECT created_at AS createdAt FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1")
    .get() as { createdAt: number | string } | undefined;
  const lastApplied = last ? Number(last.createdAt) : -Infinity;
  if (!journal.entries.some((entry) => entry.when > lastApplied)) return state;

  const tagOf = new Map(journal.entries.map((entry) => [entry.when, entry.tag]));
  sqlite.function(MIGRATION_FK_GUARD_FUNCTION, (createdAt: unknown, added: unknown) => {
    if (added === null || added === undefined) return null;
    const tag = tagOf.get(Number(createdAt)) ?? `created_at ${String(createdAt)}`;
    state.failure = new Error(
      `Migration ${tag} left foreign keys pointing at missing rows: ${String(added)}. ` +
        "Every pending migration was rolled back.",
    );
    throw state.failure;
  });
  sqlite.exec(`
    DROP TABLE IF EXISTS temp.${BASELINE_TABLE};
    CREATE TEMP TABLE ${BASELINE_TABLE} AS
      SELECT "table" AS child, "parent" AS parent, COUNT(*) AS n FROM pragma_foreign_key_check GROUP BY 1, 2;
    CREATE TEMP TRIGGER ${GUARD_TRIGGER} AFTER INSERT ON main.__drizzle_migrations BEGIN
      SELECT ${MIGRATION_FK_GUARD_FUNCTION}(NEW.created_at, (
        SELECT group_concat(now.child || ' -> ' || now.parent || ' (+' || (now.n - COALESCE(base.n, 0)) || ')', ', ')
        FROM (SELECT "table" AS child, "parent" AS parent, COUNT(*) AS n FROM pragma_foreign_key_check GROUP BY 1, 2) AS now
        LEFT JOIN temp.${BASELINE_TABLE} AS base ON base.child = now.child AND base.parent = now.parent
        WHERE now.n > COALESCE(base.n, 0)
      ));
    END;
  `);
  return state;
}
