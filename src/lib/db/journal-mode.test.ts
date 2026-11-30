import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { enableWalJournalMode } from "./journal-mode";

const busy = () => Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });

/**
 * A connection whose WAL switch fails with each queued error in turn. `onWalAttempt` sees the busy
 * timeout in force for that attempt, as SQLite's busy handler would.
 */
function fakeConnection(
  failures: Array<Error | null>,
  { busyTimeoutMs = 10_000, onWalAttempt = (_busyMs: number) => undefined } = {},
) {
  const walCalls: string[] = [];
  const busyTimeouts: number[] = [];
  let busyTimeout = busyTimeoutMs;
  return {
    walCalls,
    busyTimeouts,
    get busyTimeout() {
      return busyTimeout;
    },
    pragma(source: string) {
      if (source === "busy_timeout") return busyTimeout;
      const set = /^busy_timeout = (\d+)$/.exec(source);
      if (set) {
        busyTimeout = Number(set[1]);
        busyTimeouts.push(busyTimeout);
        return busyTimeout;
      }
      walCalls.push(source);
      onWalAttempt(busyTimeout);
      const failure = failures.shift();
      if (failure) throw failure;
      return "wal";
    },
  };
}

describe("enableWalJournalMode", () => {
  it("retries the WAL switch while SQLite answers SQLITE_BUSY, with growing waits", () => {
    const connection = fakeConnection([busy(), busy(), busy(), null]);
    const waits: number[] = [];

    enableWalJournalMode(connection, { sleep: (ms) => waits.push(ms) });

    expect(connection.walCalls).toEqual(Array(4).fill("journal_mode = WAL"));
    expect(waits).toEqual([5, 10, 20]);
    expect(connection.busyTimeout).toBe(10_000);
  });

  it("rethrows any other error at once, and restores the busy timeout", () => {
    const readonly = Object.assign(new Error("attempt to write a readonly database"), {
      code: "SQLITE_READONLY",
    });
    const connection = fakeConnection([readonly], { busyTimeoutMs: 4_000 });

    expect(() => enableWalJournalMode(connection, { sleep: () => undefined })).toThrow(readonly);
    expect(connection.walCalls).toHaveLength(1);
    expect(connection.busyTimeout).toBe(4_000);
  });

  it("stays within its deadline when every attempt spends its whole busy wait", () => {
    let clock = 0;
    const connection = fakeConnection(Array(1_000).fill(null).map(busy), {
      busyTimeoutMs: 10_000,
      // A held lock: SQLite's busy handler blocks for the busy timeout, then gives up.
      onWalAttempt: (busyMs) => {
        clock += busyMs;
      },
    });

    expect(() =>
      enableWalJournalMode(connection, {
        timeoutMs: 250,
        now: () => clock,
        sleep: (ms) => {
          clock += ms;
        },
      }),
    ).toThrow(/database is locked/);
    expect(clock).toBe(250);
    expect(connection.busyTimeouts.slice(0, -1).every((ms) => ms <= 250)).toBe(true);
    expect(connection.busyTimeout).toBe(10_000);
  });

  it("caps the last backoff sleep at the time left", () => {
    let clock = 0;
    const waits: number[] = [];
    const connection = fakeConnection(Array(1_000).fill(null).map(busy));

    expect(() =>
      enableWalJournalMode(connection, {
        timeoutMs: 30,
        now: () => clock,
        sleep: (ms) => {
          waits.push(ms);
          clock += ms;
        },
      }),
    ).toThrow(/database is locked/);
    // 5 + 10 = 15 ms, then 15 ms left, not the 20 ms backoff.
    expect(waits).toEqual([5, 10, 15]);
    expect(clock).toBe(30);
  });

  it("gives up near its deadline against a real held lock, not after busy_timeout", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "signals-wal-deadline-"));
    const holder = new Database(path.join(dir, "data.db"));
    const waiter = new Database(path.join(dir, "data.db"));
    try {
      holder.exec("CREATE TABLE t (x)");
      holder.exec("BEGIN EXCLUSIVE");
      holder.exec("INSERT INTO t VALUES (1)");
      waiter.pragma("busy_timeout = 3000");

      const started = Date.now();
      expect(() => enableWalJournalMode(waiter, { timeoutMs: 200 })).toThrow(
        expect.objectContaining({ code: "SQLITE_BUSY" }),
      );
      const elapsed = Date.now() - started;

      expect(elapsed).toBeGreaterThanOrEqual(190);
      expect(elapsed).toBeLessThan(200 + 400);
      expect(waiter.pragma("busy_timeout", { simple: true })).toBe(3000);
    } finally {
      holder.close();
      waiter.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is what client.ts runs, after busy_timeout", () => {
    const client = readFileSync("src/lib/db/client.ts", "utf8");
    const busyTimeout = client.indexOf('sqlite.pragma("busy_timeout = 10000")');
    const wal = client.indexOf("enableWalJournalMode(sqlite)");

    expect(busyTimeout).toBeGreaterThan(-1);
    expect(wal).toBeGreaterThan(busyTimeout);
    expect(client).not.toContain('sqlite.pragma("journal_mode = WAL")');
  });
});
