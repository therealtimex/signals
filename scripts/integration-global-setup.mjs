/**
 * Vitest globalSetup: migrate hermetic data dir, start production server, wait for health.
 * Writes `.ci/integration-server.json` for integration test workers.
 *
 * Test isolation:
 * - it does nothing unless SIGNALS_INTEGRATION=1 (`npm run test:integration`), so a bare
 *   `vitest run` never migrates, deletes or serves anything;
 * - a SIGNALS_DATA_DIR that is ~/.signals, or inside it, is refused before any migrate, write
 *   or delete;
 * - the port is E2E_PORT, else a free one, never a fixed default;
 * - the server answering /api/health must be the one this run started: nothing may answer on the
 *   port beforehand, our process must still be running, and the health `instance.dataDir` must be
 *   this run's data dir;
 * - the migrate and server child processes get this shell's environment without the host
 *   variables (`RTX_*`, `REALTIMEX_*`, `SIGNALS_BASE_URL`, `PORT`, ...): this file runs in Vitest's
 *   main process, which setup-env never clears, and a server started from a Local App's shell
 *   would otherwise register with that RealTimeX as the Local App.
 *
 * Loaded through Vitest (vite-node), so it can import the app's TypeScript and `@/` aliases.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { assertNotCanonicalDataDir, clearHostEnv } from "../src/test/test-isolation";
import { resolveSignalsDataDir } from "../src/lib/signals-data-dir";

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

/** The parsed /api/health body, or null when nothing healthy answers. */
export async function readHealth(baseURL) {
  try {
    const res = await fetch(`${baseURL}/api/health`);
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
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Integration server did not become healthy at ${baseURL}`);
}

export default async function setup() {
  if (process.env.SIGNALS_INTEGRATION !== "1") return;

  const configured = process.env.SIGNALS_DATA_DIR;
  assertNotCanonicalDataDir(configured);
  const dataDir = configured?.trim()
    ? resolve(resolveSignalsDataDir(configured))
    : join(process.cwd(), ".ci", "signals-e2e");

  const port = process.env.E2E_PORT?.trim() || (await pickFreePort());
  const baseURL = `http://127.0.0.1:${port}`;
  const leftover = await readHealth(baseURL);
  if (leftover) {
    throw new Error(
      `A server already answers ${baseURL}/api/health (data dir ${JSON.stringify(leftover?.instance?.dataDir ?? null)}). ` +
        "Stop it or choose another E2E_PORT; integration tests only run against a server they start.",
    );
  }

  if (process.env.E2E_FRESH_DB === "1" && existsSync(dataDir)) {
    rmSync(dataDir, { recursive: true, force: true });
  }
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(process.cwd(), ".ci"), { recursive: true });

  const childEnv = { ...process.env };
  clearHostEnv(childEnv);

  const migrate = spawnSync("npm", ["run", "db:migrate"], {
    stdio: "inherit",
    env: { ...childEnv, SIGNALS_DATA_DIR: dataDir },
  });
  if (migrate.status !== 0) {
    process.exit(migrate.status ?? 1);
  }

  const server = spawn("npx", ["next", "start", "-p", port], {
    stdio: "pipe",
    env: { ...childEnv, SIGNALS_DATA_DIR: dataDir, PORT: port },
  });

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
    await waitForOwnHealth(server, baseURL, dataDir);
  } catch (err) {
    server.kill("SIGTERM");
    throw err;
  }

  writeFileSync(
    metaPath,
    JSON.stringify({ baseURL, dataDir, port }, null, 2) + "\n",
    "utf8"
  );

  return async () => {
    server.kill("SIGTERM");
    await new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        server.kill("SIGKILL");
        resolve(undefined);
      }, 5000);
      server.on("exit", () => {
        clearTimeout(killTimer);
        resolve(undefined);
      });
      if (server.exitCode !== null) {
        clearTimeout(killTimer);
        resolve(undefined);
      }
    });
  };
}
