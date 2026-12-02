/**
 * `npm run db:migrate`: migrate the database in `SIGNALS_DATA_DIR` (default `~/.signals`) the way
 * the app does at boot, through `runMigrations`: the legacy pre-drop backfills, then the
 * migrations with foreign keys off and the dangling-reference check (migrate-foreign-keys-off.ts).
 *
 * This replaced `drizzle-kit migrate`, which opens SQLite with foreign keys on, so a migration's
 * table rebuild cascade-deleted child rows (0021 deletes media_attachments that way on a database
 * that has them).
 *
 * Run through vite-node so `@/` resolves.
 */

async function main(): Promise<void> {
  // migrate.ts's pre-drop backfills import the db client, which migrates on import through a CJS
  // require that vite-node can't resolve. This flag skips only that step; runMigrations below
  // does the migrating, as it does at app boot.
  process.env.SIGNALS_SKIP_CLIENT_MIGRATIONS = "1";
  const { runMigrations } = await import("@/lib/db/migrate");
  const dbPath = runMigrations();
  // Close the client's connection too: as the last one, it checkpoints the WAL into data.db.
  const { sqlite } = await import("@/lib/db/client");
  sqlite.close();
  process.stdout.write(`Signals database migrated: ${dbPath}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`db:migrate failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
