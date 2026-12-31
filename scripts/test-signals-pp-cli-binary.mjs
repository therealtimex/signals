#!/usr/bin/env node
/**
 * Unit test for scripts/lib/signals-pp-cli-binary.mjs (#580): the Windows binary carries `.exe`,
 * and a missing binary skips locally but fails in CI. The real Windows proof is the win32 runs of
 * native-runtime-smoke.yml; this pins the logic those runs depend on, on any host.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  isCi,
  missingBinaryOutcome,
  signalsPpCliBinaryName,
  signalsPpCliBinaryPath,
} from "./lib/signals-pp-cli-binary.mjs";
import { spawnSync } from "./lib/child-with-limit.mjs";

const root = path.join(path.sep, "repo");
const bin = (...parts) => path.join(root, "tools", "signals-pp-cli", "bin", ...parts);

// The names build-signals-pp-cli.mjs writes, for all six release targets.
assert.equal(signalsPpCliBinaryName("win32"), "signals-pp-cli.exe");
assert.equal(signalsPpCliBinaryName("darwin"), "signals-pp-cli");
assert.equal(signalsPpCliBinaryName("linux"), "signals-pp-cli");
for (const [platform, arch, expected] of [
  ["win32", "x64", bin("win32-x64", "signals-pp-cli.exe")],
  ["win32", "arm64", bin("win32-arm64", "signals-pp-cli.exe")],
  ["darwin", "x64", bin("darwin-x64", "signals-pp-cli")],
  ["darwin", "arm64", bin("darwin-arm64", "signals-pp-cli")],
  ["linux", "x64", bin("linux-x64", "signals-pp-cli")],
  ["linux", "arm64", bin("linux-arm64", "signals-pp-cli")],
]) {
  assert.equal(signalsPpCliBinaryPath(root, { platform, arch }), expected, `${platform}-${arch}`);
}

// CI as GitHub Actions sets it, and the spellings that mean "off".
assert.equal(isCi({ CI: "true" }), true);
assert.equal(isCi({ CI: "1" }), true);
for (const off of [undefined, "", "0", "false", "FALSE", " "]) {
  assert.equal(isCi(off === undefined ? {} : { CI: off }), false, `CI=${JSON.stringify(off)}`);
}

// A present binary runs; a missing one skips locally and fails in CI.
const winBinary = bin("win32-x64", "signals-pp-cli.exe");
const present = (file) => file === winBinary;
assert.equal(missingBinaryOutcome(winBinary, { env: { CI: "true" }, exists: present }), null);
assert.deepEqual(
  missingBinaryOutcome(bin("win32-x64", "signals-pp-cli"), { env: {}, exists: present }).action,
  "skip",
);
const ciMissing = missingBinaryOutcome(bin("win32-x64", "signals-pp-cli"), {
  env: { CI: "true" },
  exists: present,
});
assert.equal(ciMissing.action, "fail");
assert.match(ciMissing.message, /must not skip/);

// exitIfBinaryMissing itself, which is what the import, launcher and targets tests call: run it in
// a child process against a path that does not exist and check the exit code it really produces.
const helperUrl = pathToFileURL(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "lib", "signals-pp-cli-binary.mjs"),
).href;
const absent = path.join(root, "no-such-dir", signalsPpCliBinaryName());
function runExitIfBinaryMissing(ci) {
  const env = { ...process.env };
  delete env.CI; // this test itself runs under CI=true in CI; each case sets its own
  if (ci !== undefined) env.CI = ci;
  return spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { exitIfBinaryMissing } from ${JSON.stringify(helperUrl)};
       exitIfBinaryMissing(${JSON.stringify(absent)});
       console.log("reached: did not exit");`,
    ],
    { encoding: "utf8", env },
  );
}
const ciRun = runExitIfBinaryMissing("true");
assert.equal(ciRun.status, 1, `CI=true must exit 1: ${ciRun.stdout}${ciRun.stderr}`);
assert.match(ciRun.stderr, /binary missing at .* with CI set/);
assert.doesNotMatch(ciRun.stdout, /skip:|reached:/);
const localRun = runExitIfBinaryMissing(undefined);
assert.equal(localRun.status, 0, `without CI must exit 0: ${localRun.stdout}${localRun.stderr}`);
assert.match(localRun.stdout, /^skip: signals-pp-cli binary missing at /m);
assert.doesNotMatch(localRun.stdout, /reached:/);
const offRun = runExitIfBinaryMissing("false");
assert.equal(offRun.status, 0, "CI=false is off: exit 0");
assert.match(offRun.stdout, /^skip: /m);

console.log(
  "ok: signals-pp-cli binary path (.exe on win32); exitIfBinaryMissing exits 1 in CI, 0 with skip: otherwise",
);
