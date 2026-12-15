import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CanonicalTestDataDirError } from "@/test/test-isolation";
// A namespace import, so the setup() tests below also run against a version of the file without
// the helpers (the fail-before on the commit before them).
import * as integrationSetup from "../../scripts/integration-global-setup.mjs";

const { default: setup, integrationDataDir, pickFreePort, portInUse } = integrationSetup;

// The global setup's children are recorded, never started: a migrate that "succeeds" and a server
// that has already exited, so a setup that gets past its checks fails without running anything.
// A test that sets `realTree.current` gets a real process tree instead, started with the setup's own
// spawn options: `node <wrapper> <server> <pidFile> <mode>`, a wrapper that starts the server as its
// own child and never forwards a signal, the way `npx` starts `next-server`.
const children = vi.hoisted(() => ({ spawn: [] as string[][], spawnSync: [] as string[][] }));
const realTree = vi.hoisted(() => ({
  current: null as null | { wrapper: string; server: string; pidFile: string; mode: "own" | "foreign" | "delayed" | "failed" },
}));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawnSync: (cmd: string, args: string[]) => {
      children.spawnSync.push([cmd, ...args]);
      return { status: 0 };
    },
    spawn: (cmd: string, args: string[], options: import("node:child_process").SpawnOptions) => {
      children.spawn.push([cmd, ...args]);
      if (realTree.current) {
        const { wrapper, server, pidFile, mode } = realTree.current;
        return actual.spawn(process.execPath, [wrapper, server, pidFile, mode], options);
      }
      return { exitCode: 1, signalCode: null, stdout: null, stderr: null, kill: () => true, on: () => undefined };
    },
  };
});

// The canonical dir here is <fake HOME>/.signals in a temp dir; the real ~/.signals is never named.
const HOME_KEYS = ["HOME", "USERPROFILE"] as const;
let fakeHome = "";
const ENV_KEYS = [
  ...HOME_KEYS,
  "SIGNALS_INTEGRATION",
  "SIGNALS_DATA_DIR",
  "E2E_FRESH_DB",
  "E2E_PORT",
  "INTEGRATION_KEEP_DATA",
] as const;
let saved: Partial<Record<string, string>> = {};

beforeEach(() => {
  children.spawn.length = 0;
  children.spawnSync.length = 0;
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  fakeHome = mkdtempSync(join(tmpdir(), "signals-fake-home-"));
  for (const key of HOME_KEYS) process.env[key] = fakeHome;
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(fakeHome, { recursive: true, force: true });
});

it("retains the last maintenance state and step when a later health poll fails", async () => {
  const dataDir = join(fakeHome, "data");
  const health = { instance: { dataDir }, bootMaintenance: { state: "running", currentStep: "template seeds" } };
  vi.useFakeTimers();
  const poll = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("temporarily unavailable"));
  try {
    const result = integrationSetup.waitForBootMaintenance(
      { exitCode: null, signalCode: null }, "http://127.0.0.1:31000", dataDir, health, 600,
    );
    const assertion = expect(result).rejects.toThrow(/last state: running, last step: template seeds/);
    await vi.advanceTimersByTimeAsync(600);
    await assertion;
    expect(poll).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ["own", /last state: running, last step: backfill/],
  ["foreign", /Refusing to test against a server this run did not start/],
] as const)("inspects a late health response from the %s server", async (owner, expected) => {
  const dataDir = join(fakeHome, "data");
  const initialHealth = { instance: { dataDir }, bootMaintenance: { state: "running", currentStep: "template seeds" } };
  vi.useFakeTimers();
  const poll = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
    return Response.json({
      instance: { dataDir: owner === "own" ? dataDir : join(fakeHome, "other") },
      bootMaintenance: { state: "running", currentStep: "backfill" },
    });
  });
  try {
    const result = integrationSetup.waitForBootMaintenance(
      { exitCode: null, signalCode: null }, "http://127.0.0.1:31000", dataDir, initialHealth, 600,
    );
    const assertion = expect(result).rejects.toThrow(expected);
    await vi.advanceTimersByTimeAsync(650);
    await assertion;
    expect(poll).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

describe("integrationDataDir", () => {
  it("refuses the .ci/signals-e2e fallback when the checkout is inside ~/.signals", () => {
    const checkout = join(fakeHome, ".signals", "checkout");
    mkdirSync(checkout, { recursive: true });
    expect(() => integrationDataDir({}, checkout)).toThrow(CanonicalTestDataDirError);
  });

  it("refuses the fallback when the checkout reaches ~/.signals through a link", () => {
    const canonical = join(fakeHome, ".signals");
    mkdirSync(canonical, { recursive: true });
    const linked = join(fakeHome, "linked-checkout");
    symlinkSync(canonical, linked, "dir");
    expect(() => integrationDataDir({}, linked)).toThrow(CanonicalTestDataDirError);
  });

  it("refuses a SIGNALS_DATA_DIR that is ~/.signals or inside it", () => {
    for (const value of ["~/.signals", join(fakeHome, ".signals", "e2e")]) {
      expect(() => integrationDataDir({ SIGNALS_DATA_DIR: value }, fakeHome), value).toThrow(CanonicalTestDataDirError);
    }
  });

  it("returns the preset, or the checkout's .ci/signals-e2e", () => {
    const preset = join(fakeHome, "e2e-data");
    expect(integrationDataDir({ SIGNALS_DATA_DIR: preset }, fakeHome)).toBe(preset);
    expect(integrationDataDir({}, join(fakeHome, "checkout"))).toBe(join(fakeHome, "checkout", ".ci", "signals-e2e"));
  });
});

/**
 * Listens on ::1 only, the way a server started on "localhost" does on macOS, and returns the port;
 * null when this host has no IPv6 loopback.
 */
async function listenOnIpv6LoopbackOnly(server: Server): Promise<number | null> {
  return await new Promise((resolvePort, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) =>
      error.code === "EADDRNOTAVAIL" || error.code === "EAFNOSUPPORT" ? resolvePort(null) : reject(error),
    );
    server.listen(0, "::1", () => {
      const address = server.address();
      resolvePort(typeof address === "object" && address ? address.port : null);
    });
  });
}

describe("portInUse", () => {
  let server: Server | null = null;

  afterEach(async () => {
    await new Promise((resolveClosed) => (server ? server.close(() => resolveClosed(undefined)) : resolveClosed(undefined)));
    server = null;
  });

  it("sees a listener that is not a healthy Signals: a bare TCP socket that never answers HTTP", async () => {
    server = createServer(() => undefined);
    await new Promise<void>((resolveListening) => server!.listen(0, "127.0.0.1", resolveListening));
    const address = server.address();
    const port = String(typeof address === "object" && address ? address.port : 0);
    expect(await portInUse(port)).toBe(true);
  });

  it("sees a listener on ::1 only, which a wildcard bind does not see on macOS", async (context) => {
    server = createServer(() => undefined);
    const port = await listenOnIpv6LoopbackOnly(server);
    if (port === null) {
      server = null;
      context.skip("this host has no IPv6 loopback");
    }
    expect(await portInUse(String(port))).toBe(true);
  });

  it("reports a free port as free", async () => {
    expect(await portInUse(await pickFreePort())).toBe(false);
  });
});

describe("the integration global setup deletes and migrates nothing it must not", () => {
  function seededDataDir(dir: string): string {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "sentinel.txt"), "keep me\n");
    return join(dir, "sentinel.txt");
  }

  it("refuses the .ci/signals-e2e fallback inside ~/.signals before E2E_FRESH_DB deletes it", async () => {
    const checkout = join(fakeHome, ".signals", "checkout");
    const sentinel = seededDataDir(join(checkout, ".ci", "signals-e2e"));
    vi.spyOn(process, "cwd").mockReturnValue(checkout);
    process.env.SIGNALS_INTEGRATION = "1";
    process.env.E2E_FRESH_DB = "1";
    delete process.env.SIGNALS_DATA_DIR;
    delete process.env.E2E_PORT;

    await expect(setup()).rejects.toThrow(CanonicalTestDataDirError);
    expect(readFileSync(sentinel, "utf8")).toBe("keep me\n");
    expect(children).toEqual({ spawn: [], spawnSync: [] });
  });

  it("refuses a port whose listener is not a healthy Signals before E2E_FRESH_DB deletes anything", async () => {
    const sentinel = seededDataDir(join(fakeHome, "e2e-data"));
    // Accepts and drops every connection, so /api/health never answers.
    const occupant = createServer((socket) => socket.destroy());
    await new Promise<void>((resolveListening) => occupant.listen(0, "127.0.0.1", resolveListening));
    const address = occupant.address();
    try {
      process.env.SIGNALS_INTEGRATION = "1";
      process.env.E2E_FRESH_DB = "1";
      process.env.SIGNALS_DATA_DIR = join(fakeHome, "e2e-data");
      process.env.E2E_PORT = String(typeof address === "object" && address ? address.port : 0);

      await expect(setup()).rejects.toThrow(/already listens on port \d+, and it is not a healthy Signals/);
      expect(existsSync(sentinel)).toBe(true);
      expect(children).toEqual({ spawn: [], spawnSync: [] });
    } finally {
      await new Promise((resolveClosed) => occupant.close(resolveClosed));
    }
  });

  it("refuses a port whose listener is on ::1 only before E2E_FRESH_DB deletes anything", async (context) => {
    const sentinel = seededDataDir(join(fakeHome, "e2e-data"));
    const occupant = createServer((socket) => socket.destroy());
    const port = await listenOnIpv6LoopbackOnly(occupant);
    if (port === null) context.skip("this host has no IPv6 loopback");
    try {
      process.env.SIGNALS_INTEGRATION = "1";
      process.env.E2E_FRESH_DB = "1";
      process.env.SIGNALS_DATA_DIR = join(fakeHome, "e2e-data");
      process.env.E2E_PORT = String(port);

      await expect(setup()).rejects.toThrow(/already listens on port \d+, and it is not a healthy Signals/);
      expect(readFileSync(sentinel, "utf8")).toBe("keep me\n");
      expect(children).toEqual({ spawn: [], spawnSync: [] });
    } finally {
      await new Promise((resolveClosed) => occupant.close(resolveClosed));
    }
  });

  it("removes the data dir it created when the server never becomes healthy", async () => {
    const dataDir = join(fakeHome, "fresh-e2e-data");
    process.env.SIGNALS_INTEGRATION = "1";
    delete process.env.E2E_FRESH_DB;
    delete process.env.INTEGRATION_KEEP_DATA;
    process.env.SIGNALS_DATA_DIR = dataDir;
    process.env.E2E_PORT = await pickFreePort();

    // The recorded server has already exited, so setup fails after creating the dir.
    await expect(setup()).rejects.toThrow(/Integration server exited \(1\)/);
    expect(children.spawn).toHaveLength(1);
    expect(existsSync(dataDir)).toBe(false);
  });

  it("keeps a data dir it reused without a reset when setup fails", async () => {
    const sentinel = seededDataDir(join(fakeHome, "reused-e2e-data"));
    process.env.SIGNALS_INTEGRATION = "1";
    delete process.env.E2E_FRESH_DB;
    process.env.SIGNALS_DATA_DIR = join(fakeHome, "reused-e2e-data");
    process.env.E2E_PORT = await pickFreePort();

    await expect(setup()).rejects.toThrow(/Integration server exited \(1\)/);
    expect(readFileSync(sentinel, "utf8")).toBe("keep me\n");
  });
});

/**
 * Whether `pid` is a running process. A zombie (exited, not yet reaped by its parent) counts as
 * gone: it holds no port and no memory.
 */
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

describe.skipIf(process.platform === "win32")("the integration global setup stops the whole server process tree", () => {
  let fixtureDir = "";
  let serverPid: number | null = null;

  beforeEach(() => {
    fixtureDir = mkdtempSync(join(tmpdir(), "signals-server-tree-"));
    const pidFile = join(fixtureDir, "server.pid");
    const wrapper = join(fixtureDir, "wrapper.mjs");
    const server = join(fixtureDir, "server.mjs");
    // Like `npx`: starts the server as its own child and ignores nothing, forwards nothing.
    writeFileSync(
      wrapper,
      'import { spawn } from "node:child_process";\n' +
        'spawn(process.execPath, process.argv.slice(2), { stdio: "ignore" });\n' +
        "setInterval(() => undefined, 1000);\n",
    );
    // Like `next-server`: answers /api/health with this run's data dir ("own") or another one
    // ("foreign", so the setup's health check fails), and records its pid.
    writeFileSync(
      server,
      'import { createServer } from "node:http";\n' +
        'import { writeFileSync } from "node:fs";\n' +
        "const [pidFile, mode] = process.argv.slice(2);\n" +
        'const dataDir = mode === "foreign" ? "/not/this/run" : process.env.SIGNALS_DATA_DIR;\n' +
        'const started = Date.now();\n' +
        "createServer((_req, res) => {\n" +
        '  res.setHeader("content-type", "application/json");\n' +
        '  const state = mode === "failed" ? "failed" : mode === "delayed" && Date.now() - started < 1500 ? "running" : "done";\n' +
        "  res.end(JSON.stringify({ instance: { dataDir }, bootMaintenance: { state, currentStep: state === \"running\" ? \"seed-templates\" : null, failedStep: state === \"failed\" ? \"seed-templates\" : null } }));\n" +
        '}).listen(Number(process.env.PORT), "127.0.0.1", () => writeFileSync(pidFile, String(process.pid)));\n',
    );
    realTree.current = { wrapper, server, pidFile, mode: "own" };
    serverPid = null;
  });

  afterEach(() => {
    // Whatever the outcome, nothing this test started outlives it.
    if (serverPid !== null && running(serverPid)) process.kill(serverPid, "SIGKILL");
    realTree.current = null;
    rmSync(fixtureDir, { recursive: true, force: true });
  });

  async function startedServerPid(): Promise<number> {
    const pidFile = realTree.current!.pidFile;
    expect(await eventually(() => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "", 10_000)).toBe(true);
    serverPid = Number(readFileSync(pidFile, "utf8"));
    return serverPid;
  }

  it("stops the server the wrapper started, not only the wrapper, at teardown", async () => {
    process.env.SIGNALS_INTEGRATION = "1";
    delete process.env.E2E_FRESH_DB;
    delete process.env.INTEGRATION_KEEP_DATA;
    process.env.SIGNALS_DATA_DIR = join(fakeHome, "tree-e2e-data");
    process.env.E2E_PORT = await pickFreePort();

    const teardown = await setup();
    const pid = await startedServerPid();
    expect(running(pid)).toBe(true);

    await teardown!();
    expect(await eventually(() => !running(pid), 3_000)).toBe(true);
    expect(existsSync(join(fakeHome, "tree-e2e-data"))).toBe(false);
  }, 30_000);

  it("waits for boot maintenance before handing the server to integration tests", async () => {
    realTree.current!.mode = "delayed";
    process.env.SIGNALS_INTEGRATION = "1";
    delete process.env.E2E_FRESH_DB;
    delete process.env.INTEGRATION_KEEP_DATA;
    process.env.SIGNALS_DATA_DIR = join(fakeHome, "tree-e2e-data");
    process.env.E2E_PORT = await pickFreePort();

    const teardown = await setup();
    try {
      const health = await (await fetch(`http://127.0.0.1:${process.env.E2E_PORT}/api/health`)).json();
      expect(health.bootMaintenance.state).toBe("done");
    } finally {
      await teardown!();
    }
  }, 30_000);

  it("names a failed boot maintenance step and cleans up the server", async () => {
    realTree.current!.mode = "failed";
    process.env.SIGNALS_INTEGRATION = "1";
    delete process.env.E2E_FRESH_DB;
    delete process.env.INTEGRATION_KEEP_DATA;
    process.env.SIGNALS_DATA_DIR = join(fakeHome, "tree-e2e-data");
    process.env.E2E_PORT = await pickFreePort();

    await expect(setup()).rejects.toThrow(/Integration boot maintenance failed at seed-templates/);
    const pid = await startedServerPid();
    expect(await eventually(() => !running(pid), 7_000)).toBe(true);
  }, 30_000);

  it("stops the server the wrapper started when the health check fails", async () => {
    realTree.current!.mode = "foreign";
    process.env.SIGNALS_INTEGRATION = "1";
    delete process.env.E2E_FRESH_DB;
    delete process.env.INTEGRATION_KEEP_DATA;
    process.env.SIGNALS_DATA_DIR = join(fakeHome, "tree-e2e-data");
    process.env.E2E_PORT = await pickFreePort();

    await expect(setup()).rejects.toThrow(/Refusing to test against a server this run did not start/);
    const pid = await startedServerPid();
    expect(await eventually(() => !running(pid), 7_000)).toBe(true);
    expect(existsSync(join(fakeHome, "tree-e2e-data"))).toBe(false);
  }, 30_000);
});
