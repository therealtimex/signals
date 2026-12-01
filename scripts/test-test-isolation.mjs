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
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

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
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolveRun({ code, signal, output });
    });
  });
}

function fakeHomeWithCanonicalSentinel(name) {
  const home = join(scratch, name);
  const canonical = join(home, ".signals");
  mkdirSync(canonical, { recursive: true });
  writeFileSync(join(canonical, "sentinel.txt"), "live CRM stand-in\n");
  return { home, canonical };
}

function assertUntouched(canonical) {
  assert.deepEqual(readdirSync(canonical), ["sentinel.txt"], `${canonical} was written to`);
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
    assert.match(run.output, /A server already answers/, run.output);
    assert.equal(existsSync(join(dataDir, "sentinel.txt")), true, "the data dir was deleted before the server check");
    assert.equal(existsSync(join(dataDir, "data.db")), false, "a database was migrated before the server check");
  } finally {
    leftover.close();
  }
});

if (failures) {
  console.error(`test isolation: ${failures} check(s) failed`);
  process.exit(1);
}
console.log("test isolation: all checks passed");
