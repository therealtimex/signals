import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { enableWalJournalMode } from "./journal-mode";

const busy = () => Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });

function fakeConnection(failures: Array<Error | null>) {
  const calls: string[] = [];
  return {
    calls,
    pragma(source: string) {
      calls.push(source);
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

    expect(connection.calls).toEqual(Array(4).fill("journal_mode = WAL"));
    expect(waits).toEqual([5, 10, 20]);
  });

  it("rethrows any other error at once", () => {
    const readonly = Object.assign(new Error("attempt to write a readonly database"), {
      code: "SQLITE_READONLY",
    });
    const connection = fakeConnection([readonly]);

    expect(() => enableWalJournalMode(connection, { sleep: () => undefined })).toThrow(readonly);
    expect(connection.calls).toHaveLength(1);
  });

  it("gives up with the SQLITE_BUSY error once the deadline passes", () => {
    let clock = 0;
    const connection = fakeConnection(Array(1_000).fill(null).map(busy));

    expect(() =>
      enableWalJournalMode(connection, {
        timeoutMs: 250,
        now: () => clock,
        sleep: (ms) => {
          clock += ms;
        },
      }),
    ).toThrow(/database is locked/);
    expect(clock).toBeGreaterThanOrEqual(250);
    expect(connection.calls.length).toBeLessThan(10);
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
