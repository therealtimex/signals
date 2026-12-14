import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { assertInstanceDataDir, resolveInstanceDataDir } from "./data-dir";

/**
 * Serving processes only: instrumentation calls this before importing the DB client.
 * Exempt: db:migrate, demo seed, reseed (including its documented concurrent use),
 * next build/page workers, test DB setup/race fixtures, Go HTTP CLI clients,
 * readonly QA snapshots/smoke readers, and offline release-prep backups/checkpoints.
 * This is an advisory lock on local filesystems. Older servers do not participate.
 * Never unlink/truncate the SQLite lock file: SQLite's OS locks, not file existence
 * or PID liveness, arbitrate ownership and release it even after a hard kill.
 */

// Instrumentation can be loaded more than once (dev HMR or separate server bundles).
// Use filesystem identity, including case/symlink aliases, and keep the connection
// alive until process exit. Do not release on SIGTERM before Next drains requests.
const state = globalThis as typeof globalThis & {
  __signalsServerLocks?: Map<string, Database.Database>;
};

export class SignalsDataDirLockedError extends Error {
  readonly code = "SIGNALS_DATA_DIR_LOCKED";

  constructor(readonly dataDir: string, readonly pidHint: string) {
    super(
      `SIGNALS_DATA_DIR_LOCKED: Signals is already running for data directory "${dataDir}" ` +
      `(PID ${pidHint}). Stop that Signals server before starting another.`,
    );
    this.name = "SignalsDataDirLockedError";
  }
}

function ownerHint(path: string): string {
  try {
    const hint = readFileSync(path, "utf8").trim();
    // Diagnostic only: even a valid hint may be stale. Never use it to steal a lock.
    if (/^[1-9]\d*$/.test(hint) && Number.isSafeInteger(Number(hint))) return hint;
  } catch { /* A missing/unreadable diagnostic must not hide actual lock contention. */ }
  return "unavailable";
}

export function acquireServerDataDirLock(): void {
  assertInstanceDataDir();
  const requestedDir = resolveInstanceDataDir();
  mkdirSync(requestedDir, { recursive: true });
  const dataDir = realpathSync.native(requestedDir);
  const identity = statSync(dataDir, { bigint: true });
  const key = `${identity.dev}:${identity.ino}`;
  if (state.__signalsServerLocks?.has(key)) return;

  const pidPath = join(dataDir, ".server-lock.pid");
  const lock = new Database(join(dataDir, ".server-lock.sqlite"), { timeout: 0 });
  try {
    try {
      lock.exec("BEGIN IMMEDIATE");
    } catch (error) {
      if ((error as { code?: string }).code === "SQLITE_BUSY") {
        throw new SignalsDataDirLockedError(dataDir, ownerHint(pidPath));
      }
      // Permission, corruption and other I/O errors fail closed as their real error.
      throw error;
    }
    // Only the OS-lock owner writes this hint. It persists and may be stale after exit.
    writeFileSync(pidPath, String(process.pid), { mode: 0o600 });
    if (!state.__signalsServerLocks) {
      state.__signalsServerLocks = new Map();
      process.once("exit", () => {
        for (const connection of state.__signalsServerLocks!.values()) connection.close();
      });
    }
    state.__signalsServerLocks.set(key, lock);
  } catch (error) {
    lock.close();
    throw error;
  }
}
