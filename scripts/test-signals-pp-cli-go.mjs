#!/usr/bin/env node
// Run signals-pp-cli's Go unit tests: the hand-written tests in tools/signals-pp-cli/transcendence/
// and the generated module's own. Nothing ran them before: build:signals-pp-cli vets and builds,
// and test:signals-pp-cli drives the binary from Node, so a broken Go test could merge green.
//
// The transcendence files only compile inside the generated module, so this tests the module
// build:signals-pp-cli generated (tools/signals-pp-cli/source), after copying the current
// transcendence files over the ones the build copied in. It does not regenerate.
//
//   npm run build:signals-pp-cli && npm run test:signals-pp-cli-go
//
// Prints the number of tests that ran and passed, and fails when none did, or when a Test
// function declared in transcendence/ did not run. Without Go or the generated module it skips
// locally and fails under CI=true, like the binary check (missingBinaryOutcome). The exit code
// is go test's: its JSON stream is read from a captured pipe, never a shell pipeline.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { composeGoProxy, GOPROXY_FALLBACK_DIR, readConfiguredGoProxy } from "./lib/goproxy-fallback.mjs";
import { isCi } from "./lib/signals-pp-cli-binary.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TOOLS_ROOT = path.join(ROOT, "tools", "signals-pp-cli");
const SOURCE_DIR = path.join(TOOLS_ROOT, "source");
const OVERLAY_DIR = path.join(SOURCE_DIR, "internal", "cli");
const TRANSCENDENCE_DIR = path.join(TOOLS_ROOT, "transcendence");
const BUILD_SCRIPT = path.join(ROOT, "scripts", "build-signals-pp-cli.mjs");

/** Skip locally, fail under CI=true: a CI job that reaches this step has built the module. */
export function missingPrerequisiteOutcome(what, { env = process.env } = {}) {
  return isCi(env)
    ? { action: "fail", message: `${what} with CI set: a CI run must not skip the Go unit tests` }
    : { action: "skip", message: `skip: ${what}` };
}

function exitMissing(what) {
  const outcome = missingPrerequisiteOutcome(what);
  if (outcome.action === "fail") {
    console.error(outcome.message);
    process.exit(1);
  }
  console.log(outcome.message);
  process.exit(0);
}

/** The toolchain build:signals-pp-cli pins, read from the build script so the two never differ. */
export function pinnedGoToolchain(buildScript = fs.readFileSync(BUILD_SCRIPT, "utf8")) {
  const match = /const MIN_GO_TOOLCHAIN = "(go\d+\.\d+(?:\.\d+)?)";/.exec(buildScript);
  if (!match) throw new Error(`MIN_GO_TOOLCHAIN not found in ${path.relative(ROOT, BUILD_SCRIPT)}`);
  return match[1];
}

/** `func TestX(t *testing.T)` names declared in the given Go test sources. */
export function declaredTests(sources) {
  const names = new Set();
  for (const source of sources) {
    for (const match of source.matchAll(/^func (Test\w*)\(\s*\w+\s+\*testing\.T\s*\)/gm)) {
      names.add(match[1]);
    }
  }
  return names;
}

/**
 * Counts from a `go test -json` stream: top-level tests (subtests are folded into their parent)
 * that passed, failed or were skipped, and the packages that failed to build.
 */
export function summarize(stream) {
  const passed = new Set();
  const failed = new Set();
  const skipped = new Set();
  const failedPackages = new Set();
  for (const line of stream.split("\n")) {
    if (!line.startsWith("{")) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!event.Test) {
      if (event.Action === "fail" && event.Package) failedPackages.add(event.Package);
      continue;
    }
    if (event.Test.includes("/")) continue;
    const key = `${event.Package} ${event.Test}`;
    if (event.Action === "pass") passed.add(key);
    else if (event.Action === "fail") failed.add(key);
    else if (event.Action === "skip") skipped.add(key);
  }
  const ranNames = new Set([...passed, ...failed].map((key) => key.split(" ")[1]));
  return { passed, failed, skipped, failedPackages, ranNames };
}

function main() {
  const goVersion = spawnSync("go", ["version"], { encoding: "utf8", env: { ...process.env, GOTOOLCHAIN: "local" } });
  if (goVersion.error || goVersion.status !== 0) exitMissing("go is not installed (signals-pp-cli Go tests need Go 1.23 or later)");
  if (!fs.existsSync(path.join(SOURCE_DIR, "go.mod"))) {
    exitMissing(`no generated module at ${path.relative(ROOT, SOURCE_DIR)}: run npm run build:signals-pp-cli first`);
  }

  // The current overlay, so an edited transcendence test runs without regenerating the module.
  const transcendenceSources = [];
  for (const entry of fs.readdirSync(TRANSCENDENCE_DIR)) {
    if (!entry.endsWith(".go")) continue;
    const from = path.join(TRANSCENDENCE_DIR, entry);
    fs.copyFileSync(from, path.join(OVERLAY_DIR, entry));
    if (entry.endsWith("_test.go")) transcendenceSources.push(fs.readFileSync(from, "utf8"));
  }
  const expected = declaredTests(transcendenceSources);

  const env = { ...process.env };
  env.GOTOOLCHAIN ||= `${pinnedGoToolchain()}+auto`;
  env.GOPROXY = composeGoProxy({ existing: readConfiguredGoProxy(), fallbackDir: GOPROXY_FALLBACK_DIR });
  env.GOCACHE ||= path.join(os.tmpdir(), "signals-pp-cli-go-build-cache");

  console.log(`$ go test -count=1 -json ./...   (in ${path.relative(ROOT, SOURCE_DIR)}, GOTOOLCHAIN=${env.GOTOOLCHAIN})`);
  const result = spawnSync("go", ["test", "-count=1", "-json", "./..."], {
    cwd: SOURCE_DIR,
    env,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  // With -json, go test (Go 1.24+) reports compiler errors as "build-output" events and test output
  // as "output" events, both in the JSON stream; show both. Anything left on stderr is shown below.
  for (const line of result.stdout.split("\n")) {
    if (!line.startsWith("{")) {
      if (line.trim()) console.log(line);
      continue;
    }
    try {
      const event = JSON.parse(line);
      if ((event.Action === "output" || event.Action === "build-output") && event.Output) {
        process.stdout.write(event.Output);
      }
    } catch {
      console.log(line);
    }
  }
  if (result.stderr) process.stderr.write(result.stderr);

  const { passed, failed, skipped, failedPackages, ranNames } = summarize(result.stdout);
  const missing = [...expected].filter((name) => !ranNames.has(name)).sort();
  console.log(
    `signals-pp-cli Go tests: ${passed.size} passed, ${failed.size} failed, ${skipped.size} skipped ` +
      `(transcendence: ${expected.size - missing.length} of ${expected.size} declared tests ran)`,
  );
  if (failedPackages.size) console.error(`failed packages: ${[...failedPackages].sort().join(", ")}`);
  if (result.status !== 0) process.exit(result.status ?? 1);
  if (passed.size === 0) {
    console.error("signals-pp-cli Go tests: no test ran, so nothing was tested");
    process.exit(1);
  }
  if (missing.length) {
    console.error(`signals-pp-cli Go tests: declared in transcendence/ but never ran: ${missing.join(", ")}`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
