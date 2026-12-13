import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, expect, it, vi } from "vitest";

// Stop immediately AFTER the real client import; no jobs or host calls run in this test.
vi.mock("@/lib/rtx/calendar-connection", () => ({
  connectCalendarTasks: () => { throw new Error("test boundary after database open"); },
}));

let root = "";
let holder: ChildProcess | undefined;

beforeAll(async () => {
  // These tests use their own directories. Release the unit setup's unused DB
  // so its normal directory cleanup can run on Windows, which forbids open-file deletion.
  const { sqlite } = await import("@/lib/db/client");
  sqlite.close();
});

afterEach(async () => {
  if (holder && holder.exitCode === null && holder.signalCode === null) {
    const exited = once(holder, "exit");
    holder.kill("SIGKILL");
    await exited;
  }
  holder = undefined;
  // Test-only disposal of successful in-process owners after the reload test.
  const owners = (globalThis as typeof globalThis & {
    __signalsServerLocks?: Map<string, { close(): void }>;
  }).__signalsServerLocks;
  for (const connection of owners?.values() ?? []) connection.close();
  owners?.clear();
  // The fail-before deliberately opens the real client. Close it before cleanup on Windows.
  if (root && existsSync(join(root, "data.db"))) {
    const { sqlite } = await import("@/lib/db/client");
    sqlite.close();
  }
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
  if (root) rmSync(root, { recursive: true, force: true });
});

it("retains ownership when the helper module is re-evaluated, as in dev HMR", async () => {
  root = mkdtempSync(join(process.env.SIGNALS_DATA_DIR!, "server-reload-"));
  vi.stubEnv("SIGNALS_DATA_DIR", root);
  vi.resetModules();
  const first = await import("./server-lock");
  first.acquireServerDataDirLock();
  vi.resetModules();
  const reloaded = await import("./server-lock");
  expect(reloaded.acquireServerDataDirLock).not.toBe(first.acquireServerDataDirLock);
  expect(() => reloaded.acquireServerDataDirLock()).not.toThrow();
  expect(existsSync(join(root, "data.db"))).toBe(false);
});

it("refuses an occupied server directory in real instrumentation before opening data.db", async () => {
  root = mkdtempSync(join(process.env.SIGNALS_DATA_DIR!, "server-boot-"));
  // Independent process, real SQLite OS lock; it intentionally never opens data.db.
  holder = spawn(process.execPath, ["-e", `
    const Database = require('better-sqlite3');
    const { join } = require('node:path');
    const { writeFileSync } = require('node:fs');
    const db = new Database(join(process.env.SIGNALS_DATA_DIR, '.server-lock.sqlite'));
    db.exec('BEGIN IMMEDIATE');
    writeFileSync(join(process.env.SIGNALS_DATA_DIR, '.server-lock.pid'), String(process.pid));
    process.send('locked');
    setInterval(() => {}, 1000);
  `], { env: { ...process.env, SIGNALS_DATA_DIR: root }, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  await once(holder, "message");
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("SIGNALS_DATA_DIR", root);
  vi.resetModules();
  const interceptedExit = new Error("test intercepted fatal startup exit");
  const exit = vi.spyOn(process, "exit").mockImplementation(() => { throw interceptedExit; });
  const { register } = await import("@/instrumentation");
  const outcome = await register().then(() => null, (error: unknown) => error);
  // Check the observable first: on main this is true, even though a live owner holds the lock.
  expect(existsSync(join(root, "data.db"))).toBe(false);
  expect(exit).toHaveBeenCalledOnce();
  expect(exit).toHaveBeenCalledWith(1);
  expect(outcome).toBe(interceptedExit);
});
