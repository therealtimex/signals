#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

// Pin the explicit unsupported-platform branch without invoking any SQLite command.
const helper = new URL("./test-managed-signals-protection.mjs", import.meta.url).href;
const probe = spawnSync(process.execPath, ["--input-type=module", "-e", `
  await Promise.all([import("node:fs"), import("node:path"), import("node:os")]);
  Object.defineProperty(process, "platform", { value: "win32" });
  await import(process.argv[1]);
`, helper], { encoding: "utf8" });
assert.equal(probe.status, 0, probe.stderr);
assert.match(probe.stdout, /managed Signals restore protection: SKIP on win32 \(POSIX SQLite interception; covered on macOS\)/);
console.log("managed Signals protection win32 skip contract: PASS");
