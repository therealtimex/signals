#!/usr/bin/env node
// Picks the Native runtime smoke matrix for a pull request from its head branch.
//
// A release PR (head branch `release/v*`) carries only the version bump and the release-note
// rename: its code already passed the six-target smoke on its own PR, and release.yml builds
// and boots all six targets again before it publishes. So a release PR smokes two targets,
// one per OS family the farm and CI already cover (macOS arm64 and Linux x64). Every other
// PR keeps all six, so a runtime change still meets every release target before the release (#580).
//
// Usage (the workflow's plan job): HEAD_REF=<branch> node scripts/ci/native-smoke-matrix.mjs
// Prints `matrix=<json>` to $GITHUB_OUTPUT when set, and the JSON to stdout.

import { appendFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Keep in 1:1 parity with release.yml `standalone-artifacts` (test-native-smoke-matrix.mjs checks it).
export const ALL_TARGETS = [
  { target: "darwin-x64", runner: "macos-15-intel" },
  { target: "darwin-arm64", runner: "macos-15" },
  { target: "linux-x64", runner: "ubuntu-24.04" },
  { target: "linux-arm64", runner: "ubuntu-24.04-arm" },
  { target: "win32-x64", runner: "windows-2025" },
  { target: "win32-arm64", runner: "windows-11-arm" },
];

export const RELEASE_PR_TARGETS = ["darwin-arm64", "linux-x64"];

export function isReleaseBranch(headRef) {
  return typeof headRef === "string" && headRef.startsWith("release/v");
}

export function smokeMatrix(headRef) {
  const include = isReleaseBranch(headRef)
    ? ALL_TARGETS.filter((entry) => RELEASE_PR_TARGETS.includes(entry.target))
    : ALL_TARGETS;
  return { include: include.map((entry) => ({ ...entry })) };
}

function main() {
  const headRef = process.env.HEAD_REF ?? "";
  const matrix = smokeMatrix(headRef);
  const json = JSON.stringify(matrix);
  const targets = matrix.include.map((entry) => entry.target).join(", ");
  console.log(`head ref ${JSON.stringify(headRef)}: ${matrix.include.length} targets (${targets})`);
  console.log(json);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `matrix=${json}\n`);
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) main();
