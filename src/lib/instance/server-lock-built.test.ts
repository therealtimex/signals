import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { clearHostEnv } from "@/test/test-isolation";

// Opt in AFTER building. Normal unit/coverage runs need no .next artifact.
// Run explicitly on Linux, macOS and Windows, in addition to the full gate.
type RunningServer = {
  child: ChildProcess; exited: Promise<number | null>; port: number;
  readonly output: string; readonly stderr: string;
};
const children: RunningServer[] = [];
const roots: string[] = [];

beforeAll(async () => {
  // This suite uses independent directories; release the unused unit setup DB
  // before its cleanup runs (Windows cannot delete a database held open).
  const { sqlite } = await import("@/lib/db/client");
  sqlite.close();
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", done); });
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()));
  return port;
}

function start(
  dataDir: string, port: number, log: string,
  options: { failMigration?: boolean; calendarPort?: number; slowMaintenance?: boolean } = {},
): RunningServer {
  const env = { ...process.env };
  clearHostEnv(env);
  delete env.VITEST;
  delete env.SIGNALS_BOOT_MIGRATIONS_DONE;
  delete env.SIGNALS_SKIP_CLIENT_MIGRATIONS;
  delete env.NEXT_PHASE;
  const child = spawn(process.execPath, [
    "--require", resolve("src/test/server-lock-open-probe.cjs"),
    resolve("node_modules/next/dist/bin/next"), "start", "-H", "127.0.0.1", "-p", String(port),
  ], { env: {
    ...env, SIGNALS_DATA_DIR: dataDir, SIGNALS_INSTANCE: "dev",
    SIGNALS_SCHEDULER_ENABLED: "0", SERVER_LOCK_OPEN_LOG: log, NEXT_TELEMETRY_DISABLED: "1",
    SERVER_LOCK_TEST_FAIL_MIGRATION: options.failMigration ? "1" : "0",
    SERVER_LOCK_TEST_SLOW_MAINTENANCE: options.slowMaintenance ? "1" : "0",
    ...(options.calendarPort === undefined ? {} : {
      REALTIMEX_CALENDAR_SUBMISSION_TOKEN: "synthetic-unreachable-calendar",
      REALTIMEX_CALENDAR_SUBMISSION_BASE_URL: `http://127.0.0.1:${options.calendarPort}`,
    }),
  }, stdio: ["ignore", "pipe", "pipe", "ipc"] });
  let output = "";
  let stderr = "";
  child.stdout!.on("data", chunk => { output += String(chunk); });
  child.stderr!.on("data", chunk => { stderr += String(chunk); output += String(chunk); });
  const exited = new Promise<number | null>((done, reject) => {
    child.once("close", done);
    child.once("error", reject);
  });
  const running = { child, exited, port, get output() { return output; }, get stderr() { return stderr; } };
  children.push(running);
  return running;
}

async function healthy(server: RunningServer) {
  for (let attempt = 0; attempt < 240; attempt++) {
    if (server.child.exitCode !== null || server.child.signalCode !== null) {
      throw new Error(`server exited before health: ${server.output}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return;
    } catch { /* Await this server's boot; never contact a fixed/live port. */ }
    await new Promise(done => setTimeout(done, 250));
  }
  throw new Error(`server health timed out: ${server.output}`);
}

async function exitedWithin(server: RunningServer): Promise<number | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      server.exited,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`server did not exit: ${server.output}`)), 15_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

afterEach(async () => {
  for (const { child } of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  await Promise.all(children.splice(0).map(({ exited }) => exited));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.env.SIGNALS_LOCK_BUILT_TEST !== "1")("real built server data directory lock", () => {
  it("builds while the same directory is locked, without acquiring or replacing the server lock", async () => {
    const root = mkdtempSync(join(process.env.SIGNALS_DATA_DIR!, "build-lock-"));
    roots.push(root);
    const data = join(root, "data");
    mkdirSync(data);
    const lockPath = join(data, ".server-lock.sqlite");
    const owner = new Database(lockPath);
    owner.exec("BEGIN IMMEDIATE");
    const inode = statSync(lockPath).ino;
    // A real serving process would also use .next while this command replaces it.
    // Hold the identical OS lock instead; no serving process shares build artifacts.
    const env = { ...process.env };
    clearHostEnv(env);
    delete env.VITEST;
    const builder = spawn(process.execPath, [resolve("node_modules/next/dist/bin/next"), "build"], {
      env: { ...env, SIGNALS_DATA_DIR: data, SIGNALS_BOOT_MIGRATIONS_DONE: "1", NEXT_TELEMETRY_DISABLED: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let stderr = "";
    builder.stdout.on("data", chunk => { output += String(chunk); });
    builder.stderr.on("data", chunk => { stderr += String(chunk); output += String(chunk); });
    const exited = new Promise<number | null>((done, reject) => {
      builder.once("close", done);
      builder.once("error", reject);
    });
    children.push({ child: builder, exited, port: 0, get output() { return output; }, get stderr() { return stderr; } });
    try {
      expect(await exited, output).toBe(0);
      expect(existsSync(join(data, ".server-lock.pid"))).toBe(false);
      expect(statSync(lockPath).ino).toBe(inode);
    } finally {
      if (builder.exitCode === null && builder.signalCode === null) builder.kill("SIGKILL");
      await exited;
      owner.close();
    }
    // The next test boots the resulting artifact without the build flag, proving
    // that the in-memory build mode did not ship as a runtime lock bypass.
  }, 240_000);

  it("rejects another port before native data.db open, keeps owner healthy, and restarts after graceful/forced exit", async () => {
    expect(existsSync(resolve(".next/BUILD_ID"))).toBe(true);
    const root = mkdtempSync(join(process.env.SIGNALS_DATA_DIR!, "built-lock-"));
    roots.push(root);
    const data = join(root, "data");
    let owner = start(data, await freePort(), join(root, "owner-opens.log"));
    await healthy(owner);
    expect(existsSync(join(data, "data.db")), owner.output).toBe(true);
    // Positive control: the same native-open observer records the successful owner.
    expect(readFileSync(join(root, "owner-opens.log"), "utf8")).toContain("data.db opened");
    const dbPath = join(data, "data.db");
    const lockPath = join(data, ".server-lock.sqlite");
    const inode = statSync(lockPath).ino;
    const sentinel = new Database(dbPath);
    sentinel.exec("CREATE TABLE server_lock_sentinel (value TEXT); INSERT INTO server_lock_sentinel VALUES ('preserved')");
    const migrationCount = sentinel.prepare("SELECT COUNT(*) FROM __drizzle_migrations").pluck().get();
    const duplicateLog = join(root, "duplicate-opens.log");
    const duplicate = start(data, await freePort(), duplicateLog);
    expect(duplicate.port).not.toBe(owner.port);
    try {
      expect(await exitedWithin(duplicate), duplicate.output).toBe(1);
      const duplicateHealth = await fetch(`http://127.0.0.1:${duplicate.port}/api/health`, {
        signal: AbortSignal.timeout(1_000),
      }).catch(() => null);
      expect(duplicateHealth?.ok ?? false).toBe(false);
      expect(duplicate.output).toContain("SIGNALS_DATA_DIR_LOCKED");
      expect(duplicate.output).toContain(realpathSync.native(data));
      expect(duplicate.output).toContain(`PID ${owner.child.pid}`);
      expect(existsSync(duplicateLog)).toBe(false);
      expect(sentinel.prepare("SELECT value FROM server_lock_sentinel").pluck().get()).toBe("preserved");
      expect(sentinel.prepare("SELECT COUNT(*) FROM __drizzle_migrations").pluck().get()).toBe(migrationCount);
      await healthy(owner);
    } finally {
      sentinel.close();
    }

    // Deliver the signal event via the test preload on Windows (native kill is
    // forceful there). Both routes run Next's own request-drain/exit handler.
    if (process.platform === "win32") owner.child.send("graceful-stop");
    else owner.child.kill("SIGTERM");
    expect(await exitedWithin(owner), owner.output).toBe(143);
    expect(existsSync(lockPath)).toBe(true);
    owner = start(data, await freePort(), join(root, "restart-opens.log"));
    await healthy(owner);
    owner.child.kill("SIGKILL");
    await exitedWithin(owner);
    expect(existsSync(lockPath)).toBe(true);
    owner = start(data, await freePort(), join(root, "after-kill-opens.log"));
    await healthy(owner);
    expect(statSync(lockPath).ino).toBe(inode);
    const preserved = new Database(dbPath, { readonly: true });
    try {
      expect(preserved.prepare("SELECT value FROM server_lock_sentinel").pluck().get()).toBe("preserved");
    } finally {
      preserved.close();
    }
  }, 240_000);

  it("fails closed before DB construction on lock I/O failure, without misreporting contention", async () => {
    const root = mkdtempSync(join(process.env.SIGNALS_DATA_DIR!, "built-lock-io-"));
    roots.push(root);
    const data = join(root, "data");
    mkdirSync(join(data, ".server-lock.sqlite"), { recursive: true });
    const opens = join(root, "io-opens.log");
    const server = start(data, await freePort(), opens);
    // Non-contention errors deliberately keep Next's existing rejection path.
    for (let attempt = 0; attempt < 150 && !server.output.includes("Failed to prepare server"); attempt++) {
      await new Promise(done => setTimeout(done, 100));
    }
    expect(server.output).toContain("Failed to prepare server");
    expect(server.output).not.toContain("SIGNALS_DATA_DIR_LOCKED");
    const response = await fetch(`http://127.0.0.1:${server.port}/api/health`, {
      signal: AbortSignal.timeout(1000),
    }).catch(() => null);
    expect(response?.ok ?? false).toBe(false);
    expect(existsSync(opens)).toBe(false);
    expect(existsSync(join(data, "data.db"))).toBe(false);
  }, 30_000);

  it("exits after a migration boot failure and releases the lock for the next healthy start", async () => {
    const root = mkdtempSync(join(process.env.SIGNALS_DATA_DIR!, "built-lock-failed-boot-"));
    roots.push(root);
    const data = join(root, "data");
    const opens = join(root, "failed-boot-opens.log");
    const failed = start(data, await freePort(), opens, { failMigration: true });
    expect(await exitedWithin(failed), failed.output).toBe(1);
    const failedHealth = await fetch(`http://127.0.0.1:${failed.port}/api/health`, {
      signal: AbortSignal.timeout(1_000),
    }).catch(() => null);
    expect(failedHealth?.ok ?? false).toBe(false);
    expect(failed.stderr).toContain("Error: injected migration startup failure");
    expect(failed.stderr).toMatch(/\n\s+at /);
    expect(readFileSync(opens, "utf8")).toContain("migration fault injected");
    expect(readFileSync(join(data, ".server-lock.pid"), "utf8")).toBe(String(failed.child.pid));
    const lockPath = join(data, ".server-lock.sqlite");
    const inode = statSync(lockPath).ino;
    const restarted = start(data, await freePort(), join(root, "recovered-opens.log"));
    await healthy(restarted);
    expect(statSync(lockPath).ino).toBe(inode);
    expect(readFileSync(join(data, ".server-lock.pid"), "utf8")).toBe(String(restarted.child.pid));
  }, 60_000);

  it("still serves when the Calendar connection cannot reach RealTimeX", async () => {
    const root = mkdtempSync(join(process.env.SIGNALS_DATA_DIR!, "built-lock-calendar-down-"));
    roots.push(root);
    const calendarPort = await freePort(); // Closed loopback endpoint, never the real host.
    let port = await freePort();
    while (port === calendarPort) port = await freePort();
    const server = start(join(root, "data"), port, join(root, "calendar-down-opens.log"), { calendarPort });
    await healthy(server);
    expect(server.child.exitCode).toBe(null);
    expect(readFileSync(join(root, "calendar-down-opens.log"), "utf8")).toContain("data.db opened");
    const probe = createServer();
    await new Promise<void>((done, reject) => {
      probe.once("error", reject);
      probe.listen(calendarPort, "127.0.0.1", done);
    });
    await new Promise<void>((done, reject) => probe.close(error => error ? reject(error) : done()));
  }, 60_000);

  it("answers health before a 20-second synchronous maintenance step, then completes", async () => {
    const root = mkdtempSync(join(process.env.SIGNALS_DATA_DIR!, "built-boot-health-"));
    roots.push(root);
    const opens = join(root, "opens.log");
    const port = await freePort();
    const server = start(join(root, "data"), port, opens, { slowMaintenance: true });
    const startTime = performance.now();
      let first: Response | undefined;
      while (!first && performance.now() - startTime < 5_000) {
        first = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(500) }).catch(() => undefined);
        if (!first) await new Promise(done => setTimeout(done, 40));
      }
      if (!first) throw new Error(`no health response; opens=${existsSync(opens) ? readFileSync(opens, "utf8") : "none"}; server=${server.output}`);
      const body = await first.json();
      expect(first.status).toBe(200);
      expect(performance.now() - startTime).toBeLessThan(5_000);
      expect(body.bootMaintenance.state).toBe("running");
      for (let attempt = 0; attempt < 100 && !existsSync(opens); attempt++) {
        await new Promise(done => setTimeout(done, 50));
      }
      await vi.waitFor(() => expect(readFileSync(opens, "utf8")).toContain("maintenance delay began: 20000 ms"), { timeout: 10_000 });
      let state = "";
      for (let attempt = 0; attempt < 120; attempt++) {
        const next = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2_000) }).catch(() => null);
        if (next) state = (await next.json()).bootMaintenance.state;
        if (state === "done") break;
        await new Promise(done => setTimeout(done, 250));
      }
      expect(state, server.output).toBe("done");
      expect(server.child.exitCode).toBe(null);
  }, 90_000);

  it("keeps maintenance parked when the first health request arrives after five seconds", async () => {
    const root = mkdtempSync(join(process.env.SIGNALS_DATA_DIR!, "built-delayed-health-"));
    roots.push(root);
    const opens = join(root, "opens.log");
    const port = await freePort();
    const server = start(join(root, "data"), port, opens, { slowMaintenance: true });

    let otherRoute: Response | undefined;
    for (let attempt = 0; attempt < 100 && !otherRoute; attempt++) {
      otherRoute = await fetch(`http://127.0.0.1:${port}/api/rtx/status`, { signal: AbortSignal.timeout(500) }).catch(() => undefined);
      if (!otherRoute) await new Promise(done => setTimeout(done, 40));
    }
    expect(otherRoute?.status, server.output).toBe(200);
    // Instrumentation is ready, but only a non-health route has been requested.
    await new Promise(done => setTimeout(done, 6_000));
    expect(server.child.exitCode, server.output).toBeNull();
    expect(existsSync(opens), server.output).toBe(true);
    expect(readFileSync(opens, "utf8")).not.toContain("maintenance delay began");

    const requested = performance.now();
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(3_000) });
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(performance.now() - requested).toBeLessThan(3_000);
    expect(body.bootMaintenance.state).toBe("running");
    expect(readFileSync(opens, "utf8")).not.toContain("maintenance delay began");

    await vi.waitFor(() => expect(readFileSync(opens, "utf8")).toContain("maintenance delay began: 20000 ms"), { timeout: 10_000 });
    let state = "";
    for (let attempt = 0; attempt < 120; attempt++) {
      const next = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2_000) }).catch(() => null);
      if (next) state = (await next.json()).bootMaintenance.state;
      if (state === "done") break;
      await new Promise(done => setTimeout(done, 250));
    }
    expect(state, server.output).toBe("done");
  }, 90_000);
});
