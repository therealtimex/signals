#!/usr/bin/env node
/**
 * Pin the resume rule for `publish:signals-pp-cli-npm`.
 *
 * v0.2.8 published every npm package and then lost the artifact upload to an
 * ECONNRESET, so the GitHub Release never happened — and the re-run died on npm's
 * 403 for republishing the same version. The only escape was another version
 * bump. These assertions exist so that stays fixed: an exact version already on
 * the registry is skipped, and nothing else is.
 */
import assert from "node:assert/strict";
import { assertPinnedVersionAvailable, publishedVersionExists } from "./publish-signals-pp-cli-npm.mjs";

function runner(stdout, status = 0) {
  return () => ({ status, stdout });
}

/** A registry that holds these packages; the launcher names two platform packages. */
function registry(...names) {
  return async (url) => {
    const name = names.find((entry) => url === `https://registry.npmjs.org/${entry}/0.2.8`);
    if (!name) return { ok: false, status: 404 };
    const optionalDependencies = name.endsWith("-cli") ? { "@x/cli-a": "0.2.8", "@x/cli-b": "0.2.8" } : undefined;
    return { ok: true, status: 200, json: async () => ({ optionalDependencies }) };
  };
}

async function main() {
  assert.equal(
    publishedVersionExists("@realtimex/signals-pp-cli", "0.2.8", runner("0.2.8\n")),
    true,
    "an exact version echoed back is already published",
  );

  assert.equal(
    publishedVersionExists("@realtimex/signals-pp-cli", "0.2.9", runner("0.2.8\n")),
    false,
    "a different version on the registry must not suppress the publish",
  );

  // `npm view` exits non-zero for both an unknown package and an unknown
  // version. Neither may be read as "already there".
  assert.equal(
    publishedVersionExists("@realtimex/signals-pp-cli-win32-x64", "0.2.8", runner("", 1)),
    false,
    "a package missing from the registry is not published",
  );

  // A registry outage looks like a non-zero exit too, and must fail loudly at
  // the publish step rather than silently skipping a real release.
  assert.equal(
    publishedVersionExists("@realtimex/signals-pp-cli", "0.2.8", runner("network error", 1)),
    false,
    "a failed lookup never counts as published",
  );

  assert.equal(
    publishedVersionExists("@realtimex/signals-pp-cli", "0.2.8", runner("  0.2.8  ")),
    true,
    "surrounding whitespace from npm view is tolerated",
  );

  const launcher = "@realtimex/signals-pp-cli";
  assert.deepEqual(
    await assertPinnedVersionAvailable("0.2.8", registry(launcher, "@x/cli-a", "@x/cli-b")),
    ["@x/cli-a", "@x/cli-b"],
    "a pinned version is usable when the launcher and every platform package are on npm",
  );
  await assert.rejects(
    assertPinnedVersionAvailable("0.2.8", registry(launcher, "@x/cli-a")),
    /@x\/cli-b@0\.2\.8 is not available/,
    "a pinned version missing one platform package stops the release",
  );
  await assert.rejects(assertPinnedVersionAvailable("0.2.8", registry()), /signals-pp-cli@0\.2\.8 is not available/);
  await assert.rejects(
    assertPinnedVersionAvailable("0.2.8", async () => ({ ok: true, status: 200, json: async () => ({}) })),
    /names no platform packages/,
    "a pinned launcher that installs no binary stops the release",
  );

  console.log("ok: signals-pp-cli npm publish skips only exact already-published versions");
  console.log("ok: a pinned version must be fully available on npm");
}

await main();
