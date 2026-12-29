/**
 * Vitest globalSetup: migrate hermetic data dir, start production server, wait for health.
 * Writes `.ci/integration-server.json` for integration test workers.
 *
 * Test isolation:
 * - it does nothing unless SIGNALS_INTEGRATION=1 (`npm run test:integration`), so a bare
 *   `vitest run` never migrates, deletes or serves anything;
 * - the data dir it selects (SIGNALS_DATA_DIR, else `.ci/signals-e2e` in the checkout) is refused
 *   when it is ~/.signals or inside it, before any migrate, write or delete;
 * - the port is E2E_PORT, else a free one, never a fixed default;
 * - nothing may listen on the port beforehand, healthy or not, checked before anything is deleted;
 *   the server answering /api/health must be the one this run started: our process must still be
 *   running, and the health `instance.dataDir` must be this run's data dir;
 * - at the end, or when setup fails after creating it, it removes the data dir this run created
 *   (a fresh dir, or one E2E_FRESH_DB=1 reset), and `.ci/integration-server.json`; a data dir that
 *   already existed and was reused is kept, and INTEGRATION_KEEP_DATA=1 keeps it for debugging;
 * - the migrate and server child processes get this shell's environment without the host
 *   variables (`RTX_*`, `REALTIMEX_*`, `SIGNALS_BASE_URL`, `PORT`, ...): this file runs in Vitest's
 *   main process, which setup-env never clears, and a server started from a Local App's shell
 *   would otherwise register with that RealTimeX as the Local App;
 * - the server runs in its own process group, and the health-failure path, the teardown and this
 *   process's exit stop the whole group: `npx` only wraps the `next-server` that holds the port, and
 *   a signal to the wrapper alone left that server running (one Linux host collected 136).
 *
 * Loaded through Vitest (vite-node), so it can import the app's TypeScript and `@/` aliases.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { join, resolve } from "node:path";
import { assertNotCanonicalDataDir, clearHostEnv } from "../src/test/test-isolation";
import { resolveSignalsDataDir } from "../src/lib/signals-data-dir";
import { killGroupOnExit, spawnInGroup, stopGroup } from "./lib/server-process-group.mjs";

const metaPath = join(process.cwd(), ".ci", "integration-server.json");

/** A port nothing listens on right now, chosen by the OS. */
export async function pickFreePort() {
  return await new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => resolvePort(String(address.port)));
    });
  });
}

/** True when something on host:port takes the connection, or nothing answers within 2 s. */
function acceptsOn(host, port) {
  return new Promise((done) => {
    const socket = connect({ port: Number(port), host });
    socket.setTimeout(2000);
    socket.once("connect", () => {
      socket.destroy();
      done(true);
    });
    // No answer either way within 2 s: treat the port as taken rather than risk a delete.
    socket.once("timeout", () => {
      socket.destroy();
      done(true);
    });
    // Refused, or no such address (a host without IPv6): nothing there.
    socket.once("error", () => done(false));
  });
}

/**
 * Whether anything takes TCP connections on `port`, healthy or not: a connect to 127.0.0.1 and to
 * ::1, then a bind on every interface (what `next start` does), so a listener on another address
 * counts too. Both loopbacks are asked because on macOS a wildcard bind succeeds next to a
 * listener on ::1 alone, which is where a server started on "localhost" listens.
 */
export async function portInUse(port) {
  for (const host of ["127.0.0.1", "::1"]) {
    if (await acceptsOn(host, port)) return true;
  }
  return await new Promise((resolveBound) => {
    const probe = createServer();
    probe.once("error", () => resolveBound(true));
    probe.listen(Number(port), () => probe.close(() => resolveBound(false)));
  });
}

/**
 * The data dir integration tests use: SIGNALS_DATA_DIR, else `.ci/signals-e2e` under `cwd`.
 * Whichever it is, it is refused when it is ~/.signals or inside it (links resolved).
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [cwd]
 */
export function integrationDataDir(env = process.env, cwd = process.cwd()) {
  const configured = env.SIGNALS_DATA_DIR;
  const dataDir = configured?.trim()
    ? resolve(resolveSignalsDataDir(configured))
    : join(cwd, ".ci", "signals-e2e");
  assertNotCanonicalDataDir(dataDir, configured?.trim() ? "SIGNALS_DATA_DIR" : "the integration data dir");
  return dataDir;
}

/** The parsed /api/health body, or null when nothing healthy answers. */
export async function readHealth(baseURL) {
  try {
    const res = await fetch(`${baseURL}/api/health`, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/** Throws unless `health` comes from a Signals serving exactly `dataDir`. */
export function assertOwnServer(health, dataDir, baseURL) {
  const served = health?.instance?.dataDir;
  if (typeof served !== "string" || resolve(served) !== resolve(dataDir)) {
    throw new Error(
      `The server at ${baseURL} reports data dir ${JSON.stringify(served ?? null)}, not this run's ` +
        `${dataDir}. Refusing to test against a server this run did not start.`,
    );
  }
}

async function waitForOwnHealth(server, baseURL, dataDir, maxMs = 120_000) {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    if (server.exitCode !== null || server.signalCode !== null) {
      throw new Error(
        `Integration server exited (${server.exitCode ?? server.signalCode}) before it was healthy at ${baseURL}`,
      );
    }
    const health = await readHealth(baseURL);
    if (health) {
      assertOwnServer(health, dataDir, baseURL);
      return health;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Integration server did not become healthy at ${baseURL}`);
}

export async function waitForBootMaintenance(server, baseURL, dataDir, initialHealth, maxMs = 180_000) {
  let lastState = "unknown";
  let lastStep = "unknown";
  const deadline = Date.now() + maxMs;
  let health = initialHealth;
  for (;;) {
    if (server.exitCode !== null || server.signalCode !== null) {
      throw new Error(`Integration server exited during boot maintenance (${server.exitCode ?? server.signalCode})`);
    }
    if (health) {
      assertOwnServer(health, dataDir, baseURL);
      const maintenance = health.bootMaintenance;
      lastState = maintenance?.state ?? lastState;
      lastStep = maintenance?.currentStep ?? lastStep;
      if (maintenance?.state === "done") return;
      if (maintenance?.state === "failed") {
        throw new Error(`Integration boot maintenance failed at ${maintenance.failedStep ?? maintenance.currentStep ?? "unknown step"}`);
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(500, remaining)));
    if (Date.now() >= deadline) break;
    health = await readHealth(baseURL);
  }
  throw new Error(`Integration boot maintenance did not finish within ${maxMs / 1_000} seconds at ${baseURL} (last state: ${lastState}, last step: ${lastStep})`);
}

export default async function setup() {
  if (process.env.SIGNALS_INTEGRATION !== "1") return;

  const dataDir = integrationDataDir();

  const port = process.env.E2E_PORT?.trim() || (await pickFreePort());
  const baseURL = `http://127.0.0.1:${port}`;
  if (await portInUse(port)) {
    const leftover = await readHealth(baseURL);
    throw new Error(
      `Something already listens on port ${port}` +
        (leftover
          ? `: a server answering ${baseURL}/api/health (data dir ${JSON.stringify(leftover?.instance?.dataDir ?? null)})`
          : ", and it is not a healthy Signals") +
        ". Stop it or choose another E2E_PORT; integration tests only run against a server they start, " +
        "and nothing was deleted or migrated.",
    );
  }

  const reset = process.env.E2E_FRESH_DB === "1" && existsSync(dataDir);
  const createdDataDir = reset || !existsSync(dataDir);
  if (reset) {
    rmSync(dataDir, { recursive: true, force: true });
  }
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(process.cwd(), ".ci"), { recursive: true });

  // What this run created is removed when it ends, or when setup fails before tests start.
  // INTEGRATION_KEEP_DATA=1 keeps it for debugging.
  const removeCreatedDataDir = () => {
    if (createdDataDir && process.env.INTEGRATION_KEEP_DATA !== "1") {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
    }
  };

  const childEnv = { ...process.env };
  clearHostEnv(childEnv);

  const migrate = spawnSync("npm", ["run", "db:migrate"], {
    stdio: "inherit",
    env: { ...childEnv, SIGNALS_DATA_DIR: dataDir },
    // Not the helper of the tests: it throws, and then the data dir stays. This ends npm; what npm
    // started can go on for a while.
    timeout: 120_000,
    killSignal: "SIGKILL",
  });
  if (migrate.status !== 0) {
    if (migrate.error) console.error(`npm run db:migrate: ${migrate.error.message}`);
    removeCreatedDataDir();
    process.exit(migrate.status ?? 1);
  }

  const server = spawnInGroup("npx", ["next", "start", "-p", port], {
    stdio: "pipe",
    env: { ...childEnv, SIGNALS_DATA_DIR: dataDir, PORT: port },
  });
  // A backstop for a Vitest that exits without running the teardown.
  const forgetExitHook = killGroupOnExit(server);

  server.stdout?.on("data", (chunk) => {
    if (process.env.INTEGRATION_SERVER_LOG === "1") {
      process.stdout.write(chunk);
    }
  });
  server.stderr?.on("data", (chunk) => {
    if (process.env.INTEGRATION_SERVER_LOG === "1") {
      process.stderr.write(chunk);
    }
  });

  try {
    const firstHealth = await waitForOwnHealth(server, baseURL, dataDir);
    await waitForBootMaintenance(server, baseURL, dataDir, firstHealth);
  } catch (err) {
    await stopGroup(server);
    forgetExitHook();
    removeCreatedDataDir();
    throw err;
  }

  writeFileSync(
    metaPath,
    JSON.stringify({ baseURL, dataDir, port }, null, 2) + "\n",
    "utf8"
  );

  return async () => {
    await stopGroup(server);
    forgetExitHook();
    rmSync(metaPath, { force: true });
    removeCreatedDataDir();
  };
}
