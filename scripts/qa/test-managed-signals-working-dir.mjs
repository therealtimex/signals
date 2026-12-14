#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { CANONICAL_SIGNALS_APP_ID, isCanonicalWorkingDir } from "./signals-qa-local-app.mjs";

function checkManagedLayout(tempRoot) {
  const storage = join(tempRoot, "storage");
  const deployRoot = join(storage, "marketplace-deploy");
  const managedRoot = join(storage, "local-apps", CANONICAL_SIGNALS_APP_ID);
  const version = join(managedRoot, "v1.2.3");
  const current = join(managedRoot, "current");
  const outside = join(tempRoot, "worktrees", "qa");
  const canonicalRepo = join(tempRoot, "repo");
  mkdirSync(version, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const check = (path) => isCanonicalWorkingDir(path, canonicalRepo, deployRoot);
  const link = (target, path) => symlinkSync(
    process.platform === "win32" ? target : target === version ? basename(version) : target,
    path,
    process.platform === "win32" ? "junction" : "dir",
  );

  assert.equal(check(current), true, "missing current retains lexical behaviour");
  assert.equal(check(join(managedRoot, "v9.8.7")), true, "missing version retains lexical behaviour");
  assert.equal(check(version), true, "real direct version directory");
  link(version, current);
  assert.equal(check(current), true, "current links to its owned real version");
  const physicalCurrent = join(realpathSync(managedRoot), "current");
  assert.equal(check(physicalCurrent), true, "realpath spelling of the managed root");
  unlinkSync(current);
  link(outside, current);
  assert.equal(check(current), false, "current must not resolve to a QA worktree");
  unlinkSync(current);
  const otherApp = join(storage, "local-apps", "another-app", "v1.2.3");
  mkdirSync(otherApp, { recursive: true });
  link(otherApp, current);
  assert.equal(check(current), false, "current must not resolve to another app");
  unlinkSync(current);
  const escapedVersion = join(managedRoot, "v2.3.4");
  link(outside, escapedVersion);
  assert.equal(check(escapedVersion), false, "version link must not escape");
  unlinkSync(escapedVersion);
  mkdirSync(current);
  assert.equal(check(current), false, "the host activates a link, not a current directory");
  rmSync(current, { recursive: true });
  const versionFile = join(managedRoot, "v3.4.5");
  writeFileSync(versionFile, "not a runtime directory");
  assert.equal(check(versionFile), false, "version entry must be a directory");
  if (process.platform !== "win32") {
    symlinkSync(join(tempRoot, "missing-target"), current, "dir");
    assert.equal(check(current), false, "dangling current is not an absent entry");
  }
}

const roots = [mkdtempSync(join(tmpdir(), "signals-managed-path-"))];
try {
  if (process.platform === "darwin") {
    // Exercise macOS /tmp -> /private/tmp explicitly; no database or live data here.
    roots.push(mkdtempSync("/tmp/signals-managed-path-alias-"));
  }
  for (const root of roots) checkManagedLayout(root);
  console.log("managed Signals working-directory layout: PASS");
} finally {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
}
