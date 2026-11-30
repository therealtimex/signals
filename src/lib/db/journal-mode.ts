/**
 * Switch a connection to WAL, retrying while another connection holds the lock the switch needs.
 *
 * `PRAGMA journal_mode = WAL` on a database still in rollback mode (as `db:migrate` leaves a fresh
 * one) needs an exclusive lock. When several connections open that file at once, e.g. the page-data
 * workers of a `next build`, SQLite answers the losers `SQLITE_BUSY` at once, without calling the
 * busy handler, so `busy_timeout` does not help (W2: 6 of 270 concurrent opens failed with it set
 * first). Retrying is safe: once one connection has switched the file, the others find it in WAL
 * and the pragma no longer needs the lock.
 *
 * Self-contained (no imports) so that scripts can load it directly with Node's type stripping.
 */

type PragmaConnection = { pragma(source: string): unknown };

const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

export function enableWalJournalMode(
  connection: PragmaConnection,
  options: { timeoutMs?: number; sleep?: (ms: number) => void; now?: () => number } = {},
): void {
  const { timeoutMs = 10_000, sleep = sleepSync, now = Date.now } = options;
  const deadline = now() + timeoutMs;
  for (let attempt = 0; ; attempt++) {
    try {
      connection.pragma("journal_mode = WAL");
      return;
    } catch (error) {
      const busy = (error as { code?: unknown } | null)?.code === "SQLITE_BUSY";
      if (!busy || now() >= deadline) throw error;
      sleep(Math.min(5 * 2 ** attempt, 100));
    }
  }
}
