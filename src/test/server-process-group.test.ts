import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "../../scripts/lib/child-with-limit.mjs";
import { signalGroup, spawnInGroup, stopGroup } from "../../scripts/lib/server-process-group.mjs";

const helperUrl = new URL("../../scripts/lib/server-process-group.mjs", import.meta.url).href;

/** Whether `pid` runs; a zombie (exited, not yet reaped) counts as gone. */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
    } catch {
      return false;
    }
  }
  return true;
}

async function eventually(check: () => boolean, ms: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return check();
}

// Process groups do not exist on Windows; the helper falls back to the child there.
describe.skipIf(process.platform === "win32")("server process group", () => {
  let dir = "";
  const started: number[] = [];
  const groups: number[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "signals-process-group-"));
    started.length = 0;
    groups.length = 0;
  });

  function stopStarted(kill: typeof process.kill = process.kill) {
    for (const pid of groups) signalGroup({ pid }, "SIGKILL");
    killFixtureGroup();
    for (const pid of started) {
      if (!running(pid)) continue;
      try {
        kill(pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
  }

  afterEach(() => {
    stopStarted();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A wrapper that starts a server child which records its pid and, if asked, ignores SIGTERM. */
  function writeTree(ignoreTerm: boolean): { wrapper: string; pidFile: string } {
    const pidFile = join(dir, "server.pid");
    const server = join(dir, "server.mjs");
    const wrapper = join(dir, "wrapper.mjs");
    writeFileSync(
      server,
      'import { writeFileSync } from "node:fs";\n' +
        (ignoreTerm ? 'process.on("SIGTERM", () => undefined);\n' : "") +
        "writeFileSync(process.argv[2], String(process.pid));\n" +
        "setInterval(() => undefined, 1000);\n",
    );
    writeFileSync(
      wrapper,
      'import { spawn } from "node:child_process";\n' +
        `spawn(process.execPath, [${JSON.stringify(server)}, ${JSON.stringify(pidFile)}], { stdio: "ignore" });\n` +
        "setInterval(() => undefined, 1000);\n",
    );
    return { wrapper, pidFile };
  }

  async function serverPid(pidFile: string): Promise<number> {
    expect(await eventually(() => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "", 10_000)).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8"));
    started.push(pid);
    return pid;
  }

  function fixtureGroupPid(): number | null {
    const file = join(dir, "group.pid");
    if (!existsSync(file)) return null;
    const pid = Number(readFileSync(file, "utf8"));
    return Number.isInteger(pid) && pid > 1 ? pid : null;
  }

  function killFixtureGroup() {
    const pid = fixtureGroupPid();
    if (pid !== null) signalGroup({ pid }, "SIGKILL");
  }

  function startParent(wrapper: string, pidFile: string, exitWhenReady: boolean) {
    const parent = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const { spawnInGroup, killGroupOnExit } = await import(${JSON.stringify(helperUrl)});\n` +
          `const fs = await import("node:fs");\n` +
          `const child = spawnInGroup(process.execPath, [${JSON.stringify(wrapper)}], { stdio: "ignore" });\n` +
          `fs.writeFileSync(${JSON.stringify(join(dir, "group.pid"))}, String(child.pid));\n` +
          "killGroupOnExit(child);\n" +
          (exitWhenReady
            ? `const wait = setInterval(() => { if (fs.existsSync(${JSON.stringify(pidFile)}) && fs.readFileSync(${JSON.stringify(pidFile)}, "utf8")) { clearInterval(wait); process.exit(0); } }, 50);\n`
            : "setInterval(() => undefined, 1000);\n"),
      ],
      { stdio: ["ignore", "ignore", "ignore", "ipc"] },
    );
    started.push(parent.pid!);
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) =>
      parent.once("exit", (code, signal) => done({ code, signal })),
    );
    return { parent, exited };
  }

  it("treats a process that exits before cleanup as already stopped", () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000)"], { stdio: "ignore" });
    started.push(child.pid!);
    const esrch = new Error("kill ESRCH") as NodeJS.ErrnoException;
    esrch.code = "ESRCH";
    const kill: typeof process.kill = () => {
      throw esrch;
    };

    expect(() => stopStarted(kill)).not.toThrow();
  });

  it("rethrows cleanup kill errors other than ESRCH", () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000)"], { stdio: "ignore" });
    started.push(child.pid!);
    const eperm = new Error("kill EPERM") as NodeJS.ErrnoException;
    eperm.code = "EPERM";
    const kill: typeof process.kill = () => {
      throw eperm;
    };

    let thrown: unknown;
    try {
      stopStarted(kill);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(eperm);
  });

  it("sends SIGKILL to the group when a member ignores SIGTERM past the timeout", async () => {
    const { wrapper, pidFile } = writeTree(true);
    const child = spawnInGroup(process.execPath, [wrapper], { stdio: "ignore" });
    started.push(child.pid!);
    groups.push(child.pid!);
    const pid = await serverPid(pidFile);

    const begun = Date.now();
    await stopGroup(child, 600);
    expect(Date.now() - begun).toBeGreaterThanOrEqual(500);
    expect(await eventually(() => !running(pid), 3_000)).toBe(true);
  }, 20_000);

  it("reports a group that is already gone instead of throwing ESRCH", async () => {
    const { wrapper, pidFile } = writeTree(false);
    const child = spawnInGroup(process.execPath, [wrapper], { stdio: "ignore" });
    started.push(child.pid!);
    groups.push(child.pid!);
    const pid = await serverPid(pidFile);

    await stopGroup(child);
    expect(await eventually(() => !running(pid), 3_000)).toBe(true);
    expect(await eventually(() => !signalGroup(child, 0), 3_000)).toBe(true);
    expect(signalGroup(child, "SIGTERM")).toBe(false);
    await expect(stopGroup(child)).resolves.toBeUndefined();
  }, 20_000);

  it("finds nothing left in a group whose processes are dead but not collected yet", () => {
    const child = spawnInGroup(process.execPath, ["-e", ""], { stdio: "ignore" });
    // Without a turn of the event loop, Node doesn't collect the child: it stays a zombie.
    const state = () => spawnSync("ps", ["-o", "stat=", "-p", String(child.pid)], { encoding: "utf8" }).stdout.trim();
    for (let look = 0; look < 200 && !state().startsWith("Z"); look += 1) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
    expect(state()).toMatch(/^Z/);

    expect(() => signalGroup(child, "SIGKILL")).not.toThrow();
    if (process.platform === "darwin") expect(signalGroup(child, "SIGKILL")).toBe(false);
  });

  it.runIf(process.platform === "linux")("tells EPERM on Linux, where it means a group of somebody else", () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    });
    try {
      expect(() => signalGroup({ pid: 12345 } as ReturnType<typeof spawnInGroup>, "SIGTERM")).toThrow("kill EPERM");
    } finally {
      kill.mockRestore();
    }
  });

  it("stops the group when the process that started it exits without a signal", async () => {
    const { wrapper, pidFile } = writeTree(true);
    // A parent like start-e2e-server.mjs: starts the group, hooks its exit, then simply ends.
    const { exited } = startParent(wrapper, pidFile, true);
    const pid = await serverPid(pidFile);

    expect((await exited).code).toBe(0);
    expect(await eventually(() => !running(pid), 3_000)).toBe(true);
  }, 20_000);

  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const)("stops the group when the process that started it receives %s", async (signal, code) => {
    const { wrapper, pidFile } = writeTree(true);
    const { parent, exited } = startParent(wrapper, pidFile, false);
    try {
      const pid = await serverPid(pidFile);
      parent.kill(signal);
      const result = await exited;

      expect(await eventually(() => !running(pid), 3_000)).toBe(true);
      expect(result).toEqual({ code, signal: null });
    } finally {
      // Also clean a fail-before run, where the exit hook never ran.
      killFixtureGroup();
    }
  }, 20_000);

  it("stops the server when the runner disconnects from a still-running fork", async () => {
    const { wrapper, pidFile } = writeTree(true);
    const { parent: worker } = startParent(wrapper, pidFile, false);
    const pid = await serverPid(pidFile);

    // Only the runner was signalled. The fork sees its IPC channel close, not a signal.
    worker.disconnect();
    expect(await eventually(() => !running(pid), 3_000)).toBe(true);
    expect(running(worker.pid!)).toBe(true);
  }, 20_000);

  it("cleans the wrapper group when a fixture parent is killed before its exit hook", async () => {
    const { wrapper, pidFile } = writeTree(true);
    const { parent, exited } = startParent(wrapper, pidFile, false);
    try {
      await serverPid(pidFile);
      const groupPid = fixtureGroupPid()!;
      expect(running(groupPid)).toBe(true);
      parent.kill("SIGKILL");
      await exited;

      stopStarted();
      expect(await eventually(() => !running(groupPid), 3_000)).toBe(true);
    } finally {
      // Keep the fail-before assertion from leaking its fixture.
      killFixtureGroup();
    }
  }, 20_000);
});
