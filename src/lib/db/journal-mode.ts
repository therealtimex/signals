/**
 * Switch a connection to WAL, retrying while another connection holds the lock the switch needs.
 *
 * `PRAGMA journal_mode = WAL` on a database still in rollback mode (a new file, or one another tool
 * wrote) needs an exclusive lock. `runMigrations`, and so `db:migrate`, leave the file in WAL, where
 * the pragma needs none. When several connections open a rollback-mode file at once, e.g. the
 * page-data workers of a `next build`, SQLite answers the losers `SQLITE_BUSY` at once, without
 * calling the busy handler, so `busy_timeout` does not help (W2: 6 of 270 concurrent opens failed
 * with it set first). Retrying is safe: once one connection has switched the file, the others find
 * it in WAL and the pragma no longer needs the lock.
 *
 * The deadline covers the whole call. A held lock can also make SQLite run the busy handler, which
 * then blocks one attempt for the full `busy_timeout`; each attempt's busy wait and each backoff
 * sleep are therefore cut to the time left, and the connection's own `busy_timeout` is restored.
 *
 * Self-contained (no imports) so that scripts can load it directly with Node's type stripping.
 */

type PragmaConnection = { pragma(source: string, options?: { simple?: boolean }): unknown };

const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

function readBusyTimeoutMs(connection: PragmaConnection): number {
  const value = connection.pragma("busy_timeout", { simple: true });
  return typeof value === "number" && value > 0 ? value : 0;
}

export function enableWalJournalMode(
  connection: PragmaConnection,
  options: { timeoutMs?: number; sleep?: (ms: number) => void; now?: () => number } = {},
): void {
  const { timeoutMs = 10_000, sleep = sleepSync, now = Date.now } = options;
  const deadline = now() + timeoutMs;
  const configuredBusyMs = readBusyTimeoutMs(connection);
  try {
    for (let attempt = 0; ; attempt++) {
      const attemptBusyMs = Math.max(0, Math.min(configuredBusyMs, Math.ceil(deadline - now())));
      connection.pragma(`busy_timeout = ${attemptBusyMs}`);
      try {
        connection.pragma("journal_mode = WAL");
        return;
      } catch (error) {
        const busy = (error as { code?: unknown } | null)?.code === "SQLITE_BUSY";
        const remainingMs = deadline - now();
        if (!busy || remainingMs <= 0) throw error;
        sleep(Math.min(5 * 2 ** attempt, remainingMs));
      }
    }
  } finally {
    connection.pragma(`busy_timeout = ${configuredBusyMs}`);
  }
}
