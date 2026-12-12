import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";

function syncPath(path: string, mode: "r" | "r+"): void {
  const fd = openSync(path, mode);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

const snapshotPattern = /^pre-migration-\d+-\d+-[0-9a-f-]{36}\.db$/;

/** SQLite releases the independent migration lock if a boot process exits unexpectedly. */
export function withMigrationBackup(db: Database.Database, folder: string, migrate: () => void): void {
  const dir = dirname(db.name);
  const journal: { entries: { when: number }[] } = JSON.parse(readFileSync(join(folder, "meta", "_journal.json"), "utf8"));
  const target = Math.max(...journal.entries.map(entry => entry.when));
  function needsSnapshot(): boolean {
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").pluck().all();
    if (!tables.length) return false;
    const marker = tables.includes("__drizzle_migrations")
      ? db.prepare("SELECT MAX(created_at) FROM __drizzle_migrations").pluck().get()
      : null;
    return target > Number(marker ?? -1);
  }

  if (!needsSnapshot()) {
    migrate();
    return;
  }
  const lock = new Database(join(dir, ".migration-lock.sqlite"), { timeout: 30_000 });
  try {
    lock.transaction(() => {
      if (!needsSnapshot()) {
        migrate();
        return;
      }
      const backups = join(dir, "backups");
      mkdirSync(backups, { recursive: true, mode: 0o700 });
      for (const file of readdirSync(backups)) {
        if (file.endsWith(".partial") && snapshotPattern.test(file.slice(0, -".partial".length))) {
          rmSync(join(backups, file));
        }
      }
      const name = `pre-migration-${Date.now()}-${target}-${randomUUID()}.db`;
      const dest = join(backups, name);
      const partial = dest + ".partial";
      closeSync(openSync(partial, "wx", 0o600));
      try {
        db.prepare("VACUUM INTO ?").run(partial);
        const copy = new Database(partial, { readonly: true });
        try {
          if (copy.pragma("integrity_check", { simple: true }) !== "ok") throw new Error("SQLite backup integrity check failed");
        } finally {
          copy.close();
        }
        syncPath(partial, "r+");
        renameSync(partial, dest);
        if (process.platform !== "win32") syncPath(backups, "r");
      } finally {
        rmSync(partial, { force: true });
      }
      for (const old of readdirSync(backups).filter(file => snapshotPattern.test(file)).sort().slice(0, -3)) {
        rmSync(join(backups, old));
      }
      migrate();
    }).immediate();
  } finally {
    lock.close();
  }
}
