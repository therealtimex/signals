#!/usr/bin/env node
// Checks the Native runtime smoke matrix plan: release PRs smoke two targets, every other PR
// all six, the six stay in parity with release.yml, and the workflow consumes the plan.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ALL_TARGETS, smokeMatrix } from "./native-smoke-matrix.mjs";
import { execFileSync } from "../lib/child-with-limit.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const script = path.join(here, "native-smoke-matrix.mjs");
const targetsOf = (matrix) => matrix.include.map((entry) => entry.target);

// Release PRs: exactly macOS arm64 and Linux x64, on the same runners as the six-target case.
assert.deepEqual(smokeMatrix("release/v0.2.35"), {
  include: [
    { target: "darwin-arm64", runner: "macos-15" },
    { target: "linux-x64", runner: "ubuntu-24.04" },
  ],
});

// Every other head branch keeps all six targets.
const six = ["darwin-x64", "darwin-arm64", "linux-x64", "linux-arm64", "win32-x64", "win32-arm64"];
for (const ref of ["task/foo", "", "main", "release-v0.2.35", "release/0.2.35", "fix/release/v0.2.35", "Release/v0.2.35"]) {
  assert.deepEqual(targetsOf(smokeMatrix(ref)), six, `head ref ${JSON.stringify(ref)}`);
}
assert.deepEqual(targetsOf(smokeMatrix(undefined)), six);

// The six-target matrix is release.yml `standalone-artifacts`, entry for entry.
const releaseYml = readFileSync(path.join(root, ".github/workflows/release.yml"), "utf8");
const block = releaseYml.split(/\n  standalone-artifacts:\n/)[1]?.split(/\n    runs-on:/)[0];
assert.ok(block, "release.yml has a standalone-artifacts job with a matrix");
const releaseTargets = [...block.matchAll(/- target: (\S+)\n\s+runner: (\S+)/g)].map(([, target, runner]) => ({ target, runner }));
assert.equal(releaseTargets.length, 6);
assert.deepEqual(ALL_TARGETS, releaseTargets);

// CLI: writes `matrix=<json>` to $GITHUB_OUTPUT.
const dir = mkdtempSync(path.join(tmpdir(), "signals-smoke-matrix-"));
try {
  for (const [ref, expected] of [["release/v0.2.35", ["darwin-arm64", "linux-x64"]], ["task/foo", six]]) {
    const output = path.join(dir, `out-${expected.length}`);
    execFileSync(process.execPath, [script], { env: { ...process.env, HEAD_REF: ref, GITHUB_OUTPUT: output }, stdio: "pipe" });
    const lines = readFileSync(output, "utf8").trim().split("\n");
    assert.equal(lines.length, 1);
    assert.ok(lines[0].startsWith("matrix="));
    assert.deepEqual(targetsOf(JSON.parse(lines[0].slice("matrix=".length))), expected);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// The workflow plans the matrix from the head branch and keeps the job names.
const smokeYml = readFileSync(path.join(root, ".github/workflows/native-runtime-smoke.yml"), "utf8");
assert.match(smokeYml, /HEAD_REF: \$\{\{ github\.head_ref \}\}/);
assert.match(smokeYml, /run: node scripts\/ci\/native-smoke-matrix\.mjs/);
assert.match(smokeYml, /needs: plan\n/);
assert.match(smokeYml, /matrix: \$\{\{ fromJSON\(needs\.plan\.outputs\.matrix\) \}\}/);
assert.match(smokeYml, /name: Runtime smoke \(\$\{\{ matrix\.target \}\}\)/);
assert.doesNotMatch(smokeYml, /- target: /, "no hand-written matrix left in the smoke workflow");
assert.match(smokeYml, /- "scripts\/ci\/native-smoke-matrix\.mjs"/, "paths: lists the plan script");

console.log("native smoke matrix: ok");
