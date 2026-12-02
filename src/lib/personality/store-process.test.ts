import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const roots: string[] = [];
const children: ChildProcess[] = [];

afterEach(() => {
  // A holder still running here means the test failed or timed out before releasing it: it would
  // wait on stdin forever and keep the worker alive.
  while (children.length) {
    const child = children.pop()!;
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

// Three vite-node processes start in turn, each transforming the store's module graph. That takes
// seconds on a loaded host, so the test waits on events, not deadlines: the holder's "locked"
// line, the contender's exit, then an explicit release written to the holder's stdin. This limit
// is only a backstop for a hung child.
const HANG_BACKSTOP_MS = 180_000;

describe("Personality cross-process store lock", () => {
  it("permits one generation commit while a competing process fails busy", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "signals-378-process-"));
    roots.push(dataDir);
    const runner = resolve(process.cwd(), "node_modules/.bin/vite-node");
    const child = resolve(process.cwd(), "src/test/personality-projection-child.ts");
    const env = { ...process.env, SIGNALS_DATA_DIR: dataDir };
    const holder = spawn(runner, ["--config", "vitest.config.ts", child, "hold"], {
      cwd: process.cwd(),
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.push(holder);
    // Writing the release to a holder that already died must fail the test, not the process.
    holder.stdin.on("error", () => undefined);
    let holderStdout = "";
    let holderStderr = "";
    holder.stderr.on("data", (chunk) => {
      holderStderr += String(chunk);
    });
    // "close", not "exit": close comes after the child's stdout and stderr have ended, so the
    // output asserted below is complete.
    const holderExitPromise = new Promise<number | null>((resolveExit, reject) => {
      holder.once("close", resolveExit);
      holder.once("error", reject);
    });
    try {
      await new Promise<void>((resolveLocked, reject) => {
        holder.stdout.on("data", (chunk) => {
          holderStdout += String(chunk);
          if (holderStdout.includes("locked")) resolveLocked();
        });
        holder.once("error", reject);
        holder.once("exit", (code) => {
          reject(new Error(`holder exited before locking (${code}): ${holderStderr}`));
        });
      });

      // The holder keeps the lock until we release it below, however long this takes to start.
      const contender = await execFileAsync(runner, ["--config", "vitest.config.ts", child, "contend"], {
        cwd: process.cwd(),
        env,
      });
      expect(contender.stdout.trim()).toBe("STORE_BUSY");
    } finally {
      holder.stdin.end("release\n");
    }
    const holderExit = await holderExitPromise;
    expect(holderExit, holderStderr).toBe(0);
    expect(holderStdout).toContain("committed");
    const inspected = await execFileAsync(runner, ["--config", "vitest.config.ts", child, "inspect"], {
      cwd: process.cwd(),
      env,
    });
    expect(inspected.stdout.trim()).toBe("1");
  }, HANG_BACKSTOP_MS);
});
