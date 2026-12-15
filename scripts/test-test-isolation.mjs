#!/usr/bin/env node
/**
 * End-to-end check of test isolation: runs Vitest itself, the way a developer or a CI job
 * does, from a poisoned shell, and asserts what reaches disk and network.
 *
 * Every run gets a fake HOME in a temp dir, so "~/.signals" names <fake>/.signals: the real one is
 * never read, written or named. Each canonical case seeds a sentinel there and checks afterwards
 * that the directory still holds exactly that file.
 *
 *   npm run test:test-isolation
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..");
const vitest = join(root, "node_modules", "vitest", "vitest.mjs");
const PROBE = "src/test/isolation-probe.test.ts";
const scratch = mkdtempSync(join(tmpdir(), "signals-test-isolation-"));
let failures = 0;

process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));

/** Runs vitest with exactly `env` on top of PATH and the Node it runs on; resolves its result. */
function runVitest(args, env, { timeoutMs = 180_000 } = {}) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [vitest, ...args], {
      cwd: root,
      env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR ?? tmpdir(), ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    // "close", not "exit": it comes after stdout and stderr have ended, so `output` is complete.
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolveRun({ code, signal, output });
    });
  });
}

const SENTINEL = "live CRM stand-in\n";

function fakeHomeWithCanonicalSentinel(name) {
  const home = join(scratch, name);
  const canonical = join(home, ".signals");
  mkdirSync(canonical, { recursive: true });
  writeFileSync(join(canonical, "sentinel.txt"), SENTINEL);
  return { home, canonical };
}

/** The canonical dir still holds only the sentinel, and the sentinel still says what it said. */
function assertUntouched(canonical) {
  assert.deepEqual(readdirSync(canonical), ["sentinel.txt"], `${canonical} was written to`);
  assert.equal(readFileSync(join(canonical, "sentinel.txt"), "utf8"), SENTINEL, `${canonical}/sentinel.txt was rewritten`);
}

/** Every directory under `dir`, relative to it, files left out (data.db and friends). */
function listTree(dir, prefix = "") {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      return [rel, ...listTree(join(dir, entry.name), rel)];
    });
}

async function check(name, fn) {
  try {
    await fn();
    console.log(`ok: ${name}`);
  } catch (error) {
    failures++;
    console.error(`FAIL: ${name}\n${error?.stack ?? error}`);
  }
}

await check("comment-separated runtime loaders retain migrated DB setup", async () => {
  const { dbFreeUnitFiles } = await import("../src/test/db-free-unit-files.ts");
  const fixture = join(scratch, "comment-separated-loaders");
  const src = join(fixture, "src");
  mkdirSync(src, { recursive: true });
  const control = join(src, "static.test.ts");
  writeFileSync(control, 'import { join } from "node:path"; export { join };');
  for (const loader of ["import", "require"]) {
    for (const [label, gap] of [["block", "/* load at runtime */"], ["line", "// load at runtime\n"]]) {
      const helper = `${loader}-${label}`;
      writeFileSync(join(src, `${helper}.ts`),
        `export const load = (name: string) => ${loader} ${gap} (name);`);
      writeFileSync(join(src, `${helper}.test.ts`),
        `import { load } from "./${helper}"; void load("better-sqlite3");`);
    }
  }
  assert.deepEqual(dbFreeUnitFiles(fixture), [control]);
});

for (const loader of ["cjs", "esm"]) {
  await check(`DB-free setup rejects SQLite through ${loader}`, async () => {
    const run = await runVitest(["run", "--config", "scripts/fixtures/db-free/vitest.config.ts"], {
      HOME: join(scratch, `guard-home-${loader}`),
      SIGNALS_DATA_DIR: join(scratch, `guard-data-${loader}`),
      PROBE_LOADER: loader,
    });
    assert.equal(run.code, 1, run.output);
    assert.match(run.output, /DB-free unit file imported SQLite:/, run.output);
  });
}

await check("unit tests refuse SIGNALS_DATA_DIR=~/.signals and write nothing there", async () => {
  for (const [label, preset] of [
    ["expanded", (canonical) => canonical],
    ["inside", (canonical) => join(canonical, "worker-1")],
  ]) {
    const { home, canonical } = fakeHomeWithCanonicalSentinel(`unit-canonical-${label}`);
    const run = await runVitest(["run", "--project", "unit", PROBE], {
      HOME: home,
      SIGNALS_DATA_DIR: preset(canonical),
    });
    assert.notEqual(run.code, 0, `vitest passed with a canonical data dir (${label}):\n${run.output}`);
    assert.match(run.output, /Refusing to run tests with SIGNALS_DATA_DIR=/, run.output);
    assertUntouched(canonical);
  }
});

await check("unit tests clear host variables and get a fresh data dir per run", async () => {
  const { home, canonical } = fakeHomeWithCanonicalSentinel("unit-poisoned");
  const preset = join(scratch, "unit-poisoned-preset");
  const env = {
    HOME: home,
    SIGNALS_DATA_DIR: preset,
    ISOLATION_PROBE_PRESET_DIR: preset,
    RTX_APP_ID: "live-app",
    RTX_API_BASE_URL: "http://127.0.0.1:9",
    REALTIMEX_BASE_URL: "http://127.0.0.1:9",
    SIGNALS_BASE_URL: "http://localhost:3010",
    PORT: "3010",
  };
  // Twice with the same preset: the probe writes a marker into its data dir and fails if one is
  // already there, so the second run proves nothing was reused.
  for (const attempt of [1, 2]) {
    const run = await runVitest(["run", "--project", "unit", PROBE], env);
    assert.equal(run.code, 0, `attempt ${attempt}:\n${run.output}`);
    assert.match(run.output, /2 passed/, run.output);
  }
  assert.deepEqual(readdirSync(preset), [], "a test data dir was left behind under the preset");
  assertUntouched(canonical);
});

await check("SIGNALS_TEST_KEEP_HOST_ENV=1 in the shell does not keep host variables in a unit run", async () => {
  // Only the contract project keeps them, through the Vitest config. A shell variable used to.
  const run = await runVitest(["run", "--project", "unit", PROBE], {
    HOME: join(scratch, "keep-host-env-home"),
    SIGNALS_TEST_KEEP_HOST_ENV: "1",
    RTX_APP_ID: "live-app",
    RTX_API_BASE_URL: "http://127.0.0.1:9",
    SIGNALS_BASE_URL: "http://127.0.0.1:9",
  });
  assert.equal(run.code, 0, run.output);
  assert.match(run.output, /2 passed/, run.output);
});

await check("the contract probe refuses RTX_API_BASE_URL on the live CRM's port before any request", async () => {
  // A preload in every Vitest process replaces fetch with a recorder that never touches the
  // network, so a probe that would reach :3010 is caught without anything being sent there.
  const log = join(scratch, "contract-fetch.jsonl");
  const preload = join(scratch, "record-fetch.mjs");
  writeFileSync(
    preload,
    `const fs = process.getBuiltinModule("node:fs");
globalThis.fetch = async (input) => {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(String(input?.url ?? input)) + "\\n");
  throw new Error("fetch is recorded, never sent, in this check");
};\n`,
  );
  const run = await runVitest(["run", "--project", "contract", "src/lib/rtx/terminal-session-list.contract.test.ts"], {
    HOME: join(scratch, "contract-3010-home"),
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    SIGNALS_CONTRACT_PROBES: "1",
    RTX_APP_ID: "probe-app",
    RTX_API_BASE_URL: "http://127.0.0.1:3010",
  });
  const requests = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];
  assert.deepEqual(requests, [], `the probe sent requests:\n${requests.join("\n")}\n${run.output}`);
  assert.notEqual(run.code, 0, run.output);
  assert.match(run.output, /RTX_API_BASE_URL=http:\/\/127\.0\.0\.1:3010 is on the live Signals CRM's port/, run.output);
});

await check("a bare vitest run includes no integration or contract test", async () => {
  const run = await runVitest(["list", "--filesOnly"], { HOME: join(scratch, "list-home") });
  assert.equal(run.code, 0, run.output);
  assert.match(run.output, /isolation-probe\.test\.ts/, run.output);
  assert.doesNotMatch(run.output, /\.integration\.test\.ts/, run.output);
  assert.doesNotMatch(run.output, /\.contract\.test\.ts/, run.output);
  assert.doesNotMatch(run.output, /\.isolation\.test\.ts/, run.output);
});

await check("files sharing one process, one fully skipped, leave no test data dir behind", async () => {
  // The `isolation` project runs three files in one fork: two each assert their data dir sits
  // directly in the run root (not inside the previous file's), and one is skipped entirely, so
  // Vitest runs no afterAll for it. Afterwards the preset must be empty.
  const preset = join(scratch, "isolation-single-fork-preset");
  const run = await runVitest(["run", "--project", "isolation"], {
    HOME: join(scratch, "isolation-home"),
    SIGNALS_ISOLATION_CHECK: "1",
    SIGNALS_DATA_DIR: preset,
  });
  // What is left is checked first, so a failure names the leaked dirs.
  const left = existsSync(preset) ? listTree(preset) : [];
  assert.deepEqual(left, [], `left under the preset:\n${left.join("\n")}`);
  assert.equal(run.code, 0, run.output);
  assert.match(run.output, /2 passed \| 1 skipped/, run.output);
});

await check("integration refuses SIGNALS_DATA_DIR=~/.signals before deleting or migrating", async () => {
  const { home, canonical } = fakeHomeWithCanonicalSentinel("integration-canonical");
  const run = await runVitest(["run", "--project", "integration"], {
    HOME: home,
    SIGNALS_INTEGRATION: "1",
    SIGNALS_DATA_DIR: canonical,
    E2E_FRESH_DB: "1",
  });
  assert.notEqual(run.code, 0, run.output);
  assert.match(run.output, /Refusing to run tests with SIGNALS_DATA_DIR=/, run.output);
  assertUntouched(canonical);
});

await check("integration refuses a server it did not start", async () => {
  // E2E_FRESH_DB would delete this dir and migrate a new database into it; neither may happen
  // before the check, so a sentinel must survive and no database may appear.
  const dataDir = join(scratch, "integration-leftover-data");
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "sentinel.txt"), "not the server's\n");
  const leftover = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ status: "ok", instance: { dataDir: "/some/other/data" } }));
  });
  await new Promise((r) => leftover.listen(0, "127.0.0.1", r));
  try {
    const run = await runVitest(["run", "--project", "integration"], {
      HOME: join(scratch, "integration-leftover-home"),
      SIGNALS_INTEGRATION: "1",
      SIGNALS_DATA_DIR: dataDir,
      E2E_PORT: String(leftover.address().port),
      E2E_FRESH_DB: "1",
    });
    assert.notEqual(run.code, 0, run.output);
    assert.match(run.output, /Something already listens on port \d+: a server answering/, run.output);
    assert.equal(existsSync(join(dataDir, "sentinel.txt")), true, "the data dir was deleted before the server check");
    assert.equal(existsSync(join(dataDir, "data.db")), false, "a database was migrated before the server check");
  } finally {
    leftover.close();
  }
});

await check("integration refuses a port something listens on without answering health", async () => {
  // A listener that accepts and drops every connection: /api/health fails, so a health-only check
  // saw a free port and went on to delete and migrate the data dir.
  const dataDir = join(scratch, "integration-occupied-data");
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "sentinel.txt"), "not the server's\n");
  const occupant = createNetServer((socket) => socket.destroy());
  await new Promise((r) => occupant.listen(0, "127.0.0.1", r));
  try {
    const run = await runVitest(["run", "--project", "integration"], {
      HOME: join(scratch, "integration-occupied-home"),
      SIGNALS_INTEGRATION: "1",
      SIGNALS_DATA_DIR: dataDir,
      E2E_PORT: String(occupant.address().port),
      E2E_FRESH_DB: "1",
    });
    assert.notEqual(run.code, 0, run.output);
    assert.match(run.output, /Something already listens on port \d+, and it is not a healthy Signals/, run.output);
    assert.equal(existsSync(join(dataDir, "sentinel.txt")), true, "the data dir was deleted before the port check");
    assert.equal(existsSync(join(dataDir, "data.db")), false, "a database was migrated before the port check");
  } finally {
    occupant.close();
  }
});

await check("integration's migrate and server processes get no host variable", async () => {
  // integration-global-setup.mjs runs in Vitest's main process, which setup-env never clears.
  // Fake `npm` and `npx` first on PATH record the environment the two children receive; the fake
  // `npx` then answers /api/health as this run's own server. A filter that matches no test skips
  // every integration test, so neither a build nor a real RealTimeX is needed. The shims use
  // process.getBuiltinModule, not require: under a scratch dir inside the repo, the repo's
  // "type": "module" makes Node load them as ES modules.
  if (process.platform === "win32") {
    console.log("skip: the fake npm/npx shims need a POSIX shell");
    return;
  }
  const bin = join(scratch, "spawn-env-bin");
  const log = join(scratch, "spawn-env.jsonl");
  mkdirSync(bin, { recursive: true });
  const record = `const fs = process.getBuiltinModule("node:fs");
const hostKeys = Object.keys(process.env).filter((k) => /^(RTX_|REALTIMEX_)/.test(k) || ["SIGNALS_BASE_URL", "SERVER_URL", "STORAGE_DIR"].includes(k)).sort();
fs.appendFileSync(process.env.ISOLATION_SPAWN_LOG, JSON.stringify({ cmd: process.argv[1].split("/").pop(), args: process.argv.slice(2), hostKeys, port: process.env.PORT ?? null }) + "\\n");`;
  writeFileSync(join(bin, "npm"), `#!/usr/bin/env node\n${record}\n`, { mode: 0o755 });
  writeFileSync(
    join(bin, "npx"),
    `#!/usr/bin/env node\n${record}
process.getBuiltinModule("node:http").createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ status: "ok", instance: { dataDir: process.env.SIGNALS_DATA_DIR }, bootMaintenance: { state: "done", currentStep: null, failedStep: null } }));
}).listen(Number(process.env.PORT), "127.0.0.1");
process.on("SIGTERM", () => process.exit(0));\n`,
    { mode: 0o755 },
  );
  const run = await runVitest(["run", "--project", "integration", "-t", "__isolation_selects_no_test__"], {
    HOME: join(scratch, "spawn-env-home"),
    PATH: `${bin}:${process.env.PATH}`,
    ISOLATION_SPAWN_LOG: log,
    SIGNALS_INTEGRATION: "1",
    SIGNALS_DATA_DIR: join(scratch, "spawn-env-data"),
    // A Local App's shell, pointing at nothing that answers.
    RTX_APP_ID: "live-local-app",
    RTX_API_BASE_URL: "http://127.0.0.1:9",
    REALTIMEX_BASE_URL: "http://127.0.0.1:9",
    SERVER_URL: "http://127.0.0.1:9",
    SIGNALS_BASE_URL: "http://localhost:3010",
    PORT: "3010",
  });
  const spawned = existsSync(log)
    ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : [];
  assert.deepEqual(
    spawned.map((entry) => entry.cmd),
    ["npm", "npx"],
    `expected the global setup to spawn npm (migrate) then npx (server):\n${run.output}`,
  );
  for (const entry of spawned) {
    assert.deepEqual(entry.hostKeys, [], `${entry.cmd} ${entry.args.join(" ")} inherited ${entry.hostKeys.join(", ")}`);
  }
  assert.equal(spawned[0].port, null, "db:migrate inherited the shell's PORT");
  assert.notEqual(spawned[1].port, "3010", "the server got the shell's PORT instead of its own");
});

if (failures) {
  console.error(`test isolation: ${failures} check(s) failed`);
  process.exit(1);
}
console.log("test isolation: all checks passed");
