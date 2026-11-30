#!/usr/bin/env node
/**
 * Unit test for scripts/lib/signals-pp-cli-binary.mjs (#580): the Windows binary carries `.exe`,
 * and a missing binary skips locally but fails in CI. The real Windows proof is the win32 runs of
 * native-runtime-smoke.yml; this pins the logic those runs depend on, on any host.
 */
import assert from "node:assert/strict";
import path from "node:path";
import {
  isCi,
  missingBinaryOutcome,
  signalsPpCliBinaryName,
  signalsPpCliBinaryPath,
} from "./lib/signals-pp-cli-binary.mjs";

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

console.log("ok: signals-pp-cli binary path (.exe on win32) and CI fails on a missing binary");
