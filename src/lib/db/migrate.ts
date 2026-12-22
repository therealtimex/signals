import Database from "better-sqlite3";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { resolveHomePrefixedPath, resolveSignalsDataDir } from "@/lib/signals-data-dir";
import { mkdirSync, existsSync } from "fs";
import { ensureEmploymentBackfillBeforeCompanyDrop } from "@/lib/db/migrate-employment-pre-drop";
import { ensureChannelBackfillBeforeDrop } from "@/lib/db/migrate-channel-pre-drop";
import { ensureMediaAttachmentBackfillBeforeDrop } from "@/lib/db/migrate-media-pre-drop";
import { ensureAvatarBackfillBeforeDrop } from "@/lib/db/migrate-avatar-pre-drop";
import { migrateWithForeignKeysOff } from "@/lib/db/migrate-foreign-keys-off";
import { withMigrationBackup } from "@/lib/db/migration-backup";

const __dirname = dirname(fileURLToPath(import.meta.url));

export function runMigrations(dataDir?: string) {
  const dir = dataDir ?? resolveSignalsDataDir();

  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  const dbPath = join(dir, "data.db");
  const sqlite = new Database(dbPath);
  try {
    sqlite.pragma("journal_mode = WAL");
    sqlite.pragma("foreign_keys = ON");

    const migrationsDir =
      resolveHomePrefixedPath(process.env.SIGNALS_MIGRATIONS_DIR) ??
      join(__dirname, "migrations");
    if (existsSync(migrationsDir)) {
      // Foreign keys off while migrating, so a table rebuild can't cascade-delete child rows.
      withMigrationBackup(sqlite, migrationsDir, () => {
        ensureEmploymentBackfillBeforeCompanyDrop(dbPath);
        ensureChannelBackfillBeforeDrop(dbPath);
        ensureMediaAttachmentBackfillBeforeDrop(dbPath);
        ensureAvatarBackfillBeforeDrop(dbPath);
        migrateWithForeignKeysOff(sqlite, migrationsDir);
      });
    }
  } finally {
    sqlite.close();
  }
  return dbPath;
}
