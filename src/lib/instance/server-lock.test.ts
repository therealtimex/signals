import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, expect, it } from "vitest";

const roots: string[] = [];
const children: { child: ChildProcess; exited: Promise<unknown> }[] = [];

beforeAll(async () => {
  // This suite uses independent directories; release the unused unit setup DB
  // before its cleanup runs (Windows cannot delete a database held open).
  const { sqlite } = await import("@/lib/db/client");
  sqlite.close();
});

function fixture() {
  const root = mkdtempSync(join(process.env.SIGNALS_DATA_DIR!, "server-lock-"));
  roots.push(root);
  return root;
}

function start(dataDir: string, hold = false, alias?: string) {
  const child = spawn(process.execPath, [
    resolve("node_modules/vite-node/vite-node.mjs"), "--config", "vitest.config.ts",
    resolve("src/test/server-lock-child.ts"), hold ? "hold" : "once",
  ], { env: { ...process.env, SIGNALS_DATA_DIR: dataDir, SERVER_LOCK_ALIAS: alias ?? "" }, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", chunk => { stdout += String(chunk); });
  child.stderr.on("data", chunk => { stderr += String(chunk); });
  child.stdin.on("error", () => undefined);
  const exited = new Promise<number | null>((done, reject) => {
    child.once("close", done);
    child.once("error", reject);
  });
  children.push({ child, exited });
  return {
    child, exited,
    get stderr() { return stderr; },
    async ready() {
      while (!stdout.includes("LOCKED\n")) {
        await Promise.race([
          once(child.stdout, "data"),
          exited.then(code => { throw new Error(`lock child exited ${code}: ${stderr}`); }),
        ]);
      }
    },
  };
}

afterEach(async () => {
  for (const { child } of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  await Promise.all(children.splice(0).map(({ exited }) => exited));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("keeps one owner across reloads/aliases and refuses a concurrent process", async () => {
  const root = fixture();
  const alias = root + "-alias";
  // Windows junctions do not require symlink privileges.
  symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir");
  roots.push(alias);
  const owner = start(root, true, alias);
  await owner.ready();
  const lockPath = join(root, ".server-lock.sqlite");
  const inode = statSync(lockPath).ino;
  const contender = start(alias);
  expect(await contender.exited, contender.stderr).toBe(1);
  expect(contender.stderr).toContain("SIGNALS_DATA_DIR_LOCKED");
  expect(contender.stderr).toContain(String(owner.child.pid));
  expect(existsSync(join(root, "data.db"))).toBe(false);
  expect(statSync(lockPath).ino).toBe(inode);
  // A different data directory remains usable while the first owner is alive.
  const other = start(fixture());
  expect(await other.exited, other.stderr).toBe(0);
}, 120_000);

it("releases on graceful exit and forced kill, retaining the same lock file", async () => {
  const root = fixture();
  let owner = start(root, true);
  await owner.ready();
  const path = join(root, ".server-lock.sqlite");
  const inode = statSync(path).ino;
  owner.child.stdin.end("stop\n");
  expect(await owner.exited, owner.stderr).toBe(0);
  expect(existsSync(path)).toBe(true);
  owner = start(root, true);
  await owner.ready();
  owner.child.kill("SIGKILL");
  await owner.exited;
  expect(existsSync(path)).toBe(true);
  const restarted = start(root);
  expect(await restarted.exited, restarted.stderr).toBe(0);
  expect(statSync(path).ino).toBe(inode);
  expect(readFileSync(join(root, ".server-lock.pid"), "utf8")).toBe(String(restarted.child.pid));
}, 120_000);

it("does not trust missing, malformed or stale PID hints to take over", async () => {
  const root = fixture();
  const owner = start(root, true);
  await owner.ready();
  const pidPath = join(root, ".server-lock.pid");
  for (const hint of [null, "invalid", "999999999"]) {
    if (hint === null) rmSync(pidPath); // diagnostic only, never the SQLite lock file
    else writeFileSync(pidPath, hint);
    const contender = start(root);
    expect(await contender.exited, contender.stderr).toBe(1);
    expect(contender.stderr).toContain("SIGNALS_DATA_DIR_LOCKED");
    expect(contender.stderr).toContain(hint === "999999999" ? "PID 999999999" : "PID unavailable");
  }
  expect(owner.child.exitCode).toBe(null);
  expect(existsSync(join(root, "data.db"))).toBe(false);
}, 120_000);

it("fails closed on lock I/O/corruption and diagnostic write failure, without opening data.db", async () => {
  for (const failure of ["corrupt-lock", "lock-io", "pid-io"] as const) {
    const root = fixture();
    if (failure === "corrupt-lock") writeFileSync(join(root, ".server-lock.sqlite"), Buffer.alloc(8192, 1));
    else mkdirSync(join(root, failure === "lock-io" ? ".server-lock.sqlite" : ".server-lock.pid"));
    const contender = start(root);
    expect(await contender.exited, contender.stderr).toBe(1);
    expect(contender.stderr).not.toContain("SIGNALS_DATA_DIR_LOCKED");
    expect(existsSync(join(root, "data.db"))).toBe(false);
    if (failure === "pid-io") {
      rmSync(join(root, ".server-lock.pid"), { recursive: true });
      const retry = start(root);
      expect(await retry.exited, retry.stderr).toBe(0);
    }
  }
}, 120_000);

it("arbitrates simultaneous acquire without replacing the lock file", async () => {
  const root = fixture();
  const contenders = [start(root, true), start(root, true)];
  const outcomes = await Promise.all(contenders.map(async contender => {
    try { await contender.ready(); return "owner"; }
    catch { return "refused"; }
  }));
  expect(outcomes.sort()).toEqual(["owner", "refused"]);
  const loser = contenders.find(contender => contender.child.exitCode !== null)!;
  expect(await loser.exited, loser.stderr).toBe(1);
  expect(loser.stderr).toContain("SIGNALS_DATA_DIR_LOCKED");
  expect(existsSync(join(root, "data.db"))).toBe(false);
}, 120_000);

it.skipIf(process.platform !== "darwin" && process.platform !== "win32")("refuses a different-case spelling on a case-insensitive filesystem", async () => {
  const root = fixture();
  const alias = join(root, "CaseDirectory");
  mkdirSync(alias);
  const lower = join(root, "casedirectory");
  // These farm targets are case-insensitive; fail rather than silently skipping coverage.
  expect(existsSync(lower)).toBe(true);
  const owner = start(alias, true, lower);
  await owner.ready();
  const contender = start(lower);
  expect(await contender.exited, contender.stderr).toBe(1);
  expect(contender.stderr).toContain("SIGNALS_DATA_DIR_LOCKED");
}, 120_000);
