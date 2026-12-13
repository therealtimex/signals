#!/usr/bin/env node
// #706: synthetic databases only; prove restore cannot overwrite plugin-owned rows.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const scriptDir = dirname(fileURLToPath(import.meta.url));
const root = mkdtempSync(join(tmpdir(), "signals-managed-protection-"));
try {
  const db = join(root, "realtimex.db");
  execFileSync("sqlite3", [db, `CREATE TABLE local_apps (
    id TEXT PRIMARY KEY, display_name TEXT, name TEXT, description TEXT, app_type TEXT,
    config TEXT, metadata TEXT, enabled INTEGER, status TEXT, is_configured INTEGER,
    createdAt TEXT, updatedAt TEXT);
    INSERT INTO local_apps (id, display_name, metadata) VALUES
    ('b74ecb1d-f174-5832-b8bb-d0fecd88302a', 'Signals', '{"managed_by":"plugin"}');`]);
  const before = execFileSync("sqlite3", [db, "select * from local_apps;"], { encoding: "utf8" });
  const result = spawnSync(process.execPath,
    [join(scriptDir, "provision-signals-local-app.mjs"), "--restore-canonical", "--db", db],
    { encoding: "utf8", env: { ...process.env, REALTIMEX_RUNTIME: "dev" } });
  assert.notEqual(result.status, 0, "restore must refuse the managed Signals row");
  assert.match(result.stderr, /Error: Refusing legacy restore in a database containing the managed Signals row or a plugin-managed target\./);
  assert.equal(execFileSync("sqlite3", [db, "select * from local_apps;"], { encoding: "utf8" }), before);
  console.log("managed Signals restore protection: 1 passed");
} finally {
  rmSync(root, { recursive: true, force: true });
}
