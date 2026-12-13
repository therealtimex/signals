#!/usr/bin/env node
import assert from "node:assert/strict";
import * as qa from "./signals-qa-local-app.mjs";

// Without an explicit policy, the previous importer ran the POSIX-only helper everywhere.
const skipReason = qa.managedProtectionSkipReason ?? (() => null);
assert.equal(skipReason("win32"), "POSIX-only SQLite wrapper; managed restore protection is covered on macOS");
assert.equal(skipReason("darwin"), null);
assert.equal(skipReason("linux"), null);
console.log("managed Signals protection win32 skip contract: PASS");
